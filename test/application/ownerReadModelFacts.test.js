// test/application/ownerReadModelFacts.test.js
//
// 第 140b 批（决定 0131）：Owner 读模型补的事实——交付、失败、额度、谱系、分支、会审
// 结论，以及诊断模块为此导出的"依据事件"。
//
// 夹具纪律：运行目录、转录、会审组记录、一次性 Git 仓库全部建在 os.tmpdir() 下，绝不读
// 仓库的 runs/；读模型的落盘面一律显式 runDir 注入。Git 只在分支用例里用，且只在临时
// 仓库里建分支（不提交、不建工作树）。
//
// 覆盖面（每条声称对应一个能证伪它的用例）：
//   - 诊断依据事件：diagnoseFailureWithBasis 与 diagnoseFailure 同一次判定，额度结论的
//     依据事件由判定自己记下（两条来路各一例）；diagnoseFailure 的输出不带它
//   - 交付：未请求交付为 null；打包失败、隔离失败、事实矛盾各给闭集码；验证四态；复验
//     通过覆盖原始失败；采纳 / 拒收带裁决时间；settledAt 取终态与结果事件里较晚者
//   - 失败与额度：只给闭集 category / code，证据文本（含秘密形状）不进快照；额度码的
//     observedAt 是依据事件的时间；非失败运行没有这两项
//   - 谱系：父运行被子运行取代；已裁决的不算取代；成员没变不重读、不第二次枚举；刷新
//     失败、成员读不到、从没读得出过时不推导；声明根矛盾如实标明
//   - 分支：共用的枚举函数只认 wao/run_ + 合法 runId、不截断；真实临时仓库里分支在 /
//     不在；仓库不存在、git 失败如实 unknown；30 秒节流
//   - 会审：Q1 一致、分裂、一席缺结论、一席转录读不到；未声明 Q1 不算；坏记录计入
//     unreadable；记录与席位转录不变时不重读，变了重算
//   - 快照无路径：遍历覆盖全部新增字段（项目 key、工作树、会审记录与任务书路径）；
//     嵌套键集是白名单

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { appendFile, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rmrfRetry } from "../_rmrfHelper.mjs";
import { createOwnerDashboardServer } from "../../src/ownerDashboardServer.js";
// 第 241 批：服务要求一个链接口令文件（这些用例只驱动读模型，不发 HTTP）。
const DASH_KEY_DIR = mkdtempSync(join(tmpdir(), "wao-facts-key-"));
const DASH_KEY_FILE = join(DASH_KEY_DIR, "link.key");
writeFileSync(DASH_KEY_FILE, "ab".repeat(32));
process.on("exit", () => { try { rmSync(DASH_KEY_DIR, { recursive: true, force: true }); } catch { /* 已不在 */ } });

import {
  OWNER_BRANCH_REFRESH_MS,
  OWNER_CONSULT_Q1_VALUES,
  createOwnerReadModel,
} from "../../src/application/ownerReadModel.js";
// 第 244 批：关线之后旧轮次不能又冒出"等主控"——从转录事件出发断言事项推导。
import { deriveOwnerAttention } from "../../src/application/ownerAttention.js";
import { diagnoseFailure, diagnoseFailureWithBasis } from "../../src/diagnosis.js";
import { validateDeliveryFacts } from "../../src/transcript.js";
import { execGitReadOnly, listRunBranchRunIds, RUN_BRANCH_GIT_TIMEOUT_MS } from "../../src/application/runBranches.js";
import { listTranscriptsDeep } from "../../src/projectBuckets.js";
import { lastEffectAtMs, lastEffectBaseEvent } from "../../src/application/runQuietAdvisory.js";
// 第 255 批续修：看板的"验证排队中"与 CLI 共用闸自己的"有效持有"判定。
import { readVerificationGateFact, readVerificationWaiterFact } from "../../src/application/verificationGateView.js";

// ===== 夹具 =====

const T0 = Date.parse("2026-11-24T10:00:00.000Z");
const NOW = Date.parse("2026-11-24T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const jsonl = (events) => `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
const BASE = "b".repeat(40);
const DELIVERED = "d".repeat(40);

/** 派发事实里的私有路径（磁盘上不存在）：任何一个出现在快照里都算泄漏。 */
const PRIVATE_ROOT = "D:\\private\\repos\\alpha";
const PRIVATE_PATHS = [PRIVATE_ROOT, "D:\\private\\briefs\\plan.md"];
/** 假令牌带 placeholder 字样（脱敏守卫认可的合法夹具写法；sk- 后 20 位够规则的 16 位下限）。 */
const SECRET = "sk-placeholder0123456789";

const ALPHA = { slug: "alpha-11111111", name: "alpha", key: PRIVATE_ROOT };
const BETA = { slug: "beta-22222222", name: "beta project", key: "D:\\private\\repos\\beta" };
const projectFact = (p) => ({ kind: "project", rulesVersion: "td190-r3", key: p.key, bucket: p.slug });

function makeStore(prefix = "wao-owner-read-model-facts-") {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const runDir = join(base, "runs");
  return {
    base,
    runDir,
    bucket: (slug) => join(runDir, "projects", slug),
    writeProject(p) {
      mkdirSync(join(runDir, "projects", p.slug), { recursive: true });
      writeFileSync(
        join(runDir, "projects", p.slug, ".project.json"),
        JSON.stringify({ key: p.key, slug: p.slug, displayName: p.name, rulesVersion: "td190-r3", createdAt: iso(T0), aliases: [] }),
        "utf8",
      );
    },
    write(dir, runId, events) {
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${runId}.jsonl`);
      writeFileSync(file, jsonl(events), "utf8");
      return file;
    },
    cleanup() {
      rmrfRetry(base);
    },
  };
}

/** 事件构造器：信封字段（seq/ts/type/runId/agentId）权威，载荷不能覆盖。 */
function builder(runId, { agentId = "coder_hq", at = T0 } = {}) {
  const events = [];
  let seq = 0;
  let clock = at;
  const b = {
    events,
    runId,
    /** 设置后续事件的绝对时刻（epoch ms）。 */
    clock(ms) {
      clock = ms;
      return b;
    },
    add(type, payload = {}, envelope = {}) {
      seq += 1;
      events.push({ ...payload, seq, ts: iso(clock), type, runId, agentId, ...envelope });
      return b;
    },
  };
  return b;
}

/** 派发头：background_submitted → pending → run.started → prompt.sent。 */
function head(b, {
  at = T0, deliveryRequested = false, project = ALPHA, prompt = "# 标准运行\n正文", continuation = null,
} = {}) {
  b.clock(at).add("run.background_submitted", {
    background: true,
    cwd: PRIVATE_ROOT,
    deliveryRequested,
    ...(project === null ? {} : { project: projectFact(project) }),
    ...(continuation ? { continuation: true, parentRunId: continuation.parentRunId, rootRunId: continuation.rootRunId } : {}),
  });
  b.add("run.state_change", { from: null, to: "pending", reason: "background_spawned" });
  b.clock(at + 1000).add("run.started", {
    backend: "claude-code",
    cwd: PRIVATE_ROOT,
    // 工作树路径是绝对路径：不得进快照。
    worktreePath: `${PRIVATE_ROOT}\\.wao-worktrees\\${b.runId}`,
    worktreeBranch: `wao/${b.runId}`,
    model: { id: "glm-5.3" },
    providerKey: null,
    laneId: "glm-pro",
    roleId: "coder",
    resolvedFrom: "explicit",
  });
  b.clock(at + 2000).add("prompt.sent", { prompt });
}

/** worker 起跑：session.created → run.submitted → submitted → running。 */
function working(b, { at }) {
  b.clock(at).add("session.created", { backend: "claude-code", backendSessionId: "proc_4242", serveUrl: null });
  b.add("run.submitted", {});
  b.add("run.state_change", { from: "pending", to: "submitted", reason: "spawned" });
  b.clock(at + 10).add("run.state_change", { from: "submitted", to: "running", reason: "first_event" });
}

function effect(b, { at, text = "done work" }) {
  b.clock(at).add("run.event", { kind: "message", role: "assistant", parts: [{ type: "text", text }] });
}

/** 终态转移（run.state_change → 终态）。 */
function transition(b, { at, state }) {
  b.clock(at).add("run.state_change", { from: "running", to: state, reason: state });
}

/** 终态事实 + 终态转移（同一时刻）。failed 时事实是 run.error。 */
function terminal(b, { at, state = "completed", error = "boom", phase = "wait" }) {
  const fact = { completed: "run.completed", failed: "run.error", aborted: "run.aborted" }[state];
  b.clock(at).add(fact, state === "failed" ? { phase, error } : {});
  transition(b, { at, state });
}

/** 一个 completed 的普通运行（项目桶内）。 */
function completedEvents(runId, o = {}) {
  const at = o.at ?? T0;
  const b = builder(runId);
  head(b, { at, ...o });
  working(b, { at: at + 3000 });
  effect(b, { at: at + 4000 });
  terminal(b, { at: at + 5000 });
  return b.events;
}

/** 构造器里事件的 seq：最后一条满足条件的事件（用来写期望，不写魔数）。 */
const seqWhere = (b, predicate) => b.events.filter(predicate).at(-1).seq;
const seqOfTransition = (b, to) => seqWhere(b, (e) => e.type === "run.state_change" && e.to === to);
const seqOfType = (b, type) => seqWhere(b, (e) => e.type === type);

const runOf = (snapshot, runId) => {
  const run = snapshot.runs.find((r) => r.runId === runId);
  assert.ok(run, `快照里应有 ${runId}`);
  return run;
};
const consultOf = (snapshot, consultId) => {
  const consult = snapshot.consults.find((c) => c.consultId === consultId);
  assert.ok(consult, `快照里应有 ${consultId}`);
  return consult;
};
const projectOf = (snapshot, slug) => snapshot.projects.find((p) => p.slug === slug);

/** 计数的读模型 IO：每个缝逐调用记账，其余走真实实现。 */
/** 分支枚举（wao/run_* 那一次）的调用数：30 秒窗口只约束它；第 238b 批的祖先判定在后台另算。 */
const waoEnumerations = (gits) => gits.filter((call) => call.args[0] === "for-each-ref" && call.args.includes("refs/heads/wao/")).length;

/** 等后台祖先判定落定：git 调用数连续两次取样不变就算停稳（同步执行器下只是一两个微任务）。 */
async function settleGitCalls(gits) {
  let last = -1;
  for (let i = 0; i < 100; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (gits.length === last && i > 0) return gits.length;
    last = gits.length;
  }
  return gits.length;
}

function countingIo(extra = {}) {
  const reads = [];
  const lists = [];
  const dirs = [];
  const gits = [];
  const io = {
    readFile: async (p) => {
      reads.push(p);
      return readFile(p);
    },
    listFiles: (dir, options) => {
      lists.push(dir);
      return listTranscriptsDeep(dir, options);
    },
    listDir: async (dir) => {
      dirs.push(dir);
      return readdir(dir);
    },
    ...extra,
  };
  if (extra.execGit === undefined) {
    io.execGit = (args, cwd) => {
      gits.push({ args, cwd });
      return execGitReadOnly(args, cwd);
    };
  }
  return { io, reads, lists, dirs, gits };
}

// ===== 交付引用（形状取自 test/run-lifecycle/runSettlement.test.js 的 makeRef 家族） =====

function ref(runId, over = {}) {
  return {
    schemaVersion: 1,
    kind: "git_commit",
    runId,
    baseCommit: BASE,
    deliveryCommit: DELIVERED,
    branch: `wao/${runId}`,
    worktreePath: `${PRIVATE_ROOT}\\.wao-worktrees\\${runId}`,
    changedFiles: ["src/a.js"],
    verification: { status: "pending", commands: [], verifiedCommit: DELIVERED, results: [] },
    acceptance: { status: "pending", reviewerType: "lead_agent" },
    integration: { status: "pending", targetCommit: null },
    ...over,
  };
}

function verifiedRef(runId, status, over = {}) {
  const verification = status === "failed"
    ? { status, failureCode: "command_failed", commands: [], verifiedCommit: DELIVERED, results: [] }
    : status === "unavailable"
      ? { status, unavailableReason: "env gone", commands: [], verifiedCommit: DELIVERED, results: [] }
      : { status, commands: [], verifiedCommit: DELIVERED, results: [] };
  return ref(runId, { verification, ...over });
}

const created = (b, at, runId, over = {}) => b.clock(at).add("run.delivery_created", { delivery: ref(runId, over) });
const outcome = (b, at, runId, status, over = {}) => {
  b.clock(at).add(`run.delivery_verification_${status}`, { delivery: verifiedRef(runId, status, over) });
};

function decide(b, at, runId, kind, status) {
  b.clock(at).add(`run.delivery_${kind}`, {
    delivery: verifiedRef(runId, status, { acceptance: { status: kind, reviewerType: "lead_agent" } }),
    deliveryCommit: DELIVERED,
    reason: "lead decision",
  });
}

function reverify(b, requestedAt, outcomeAt, runId, outcomeStatus = "passed", reason = "tooling_invalid") {
  b.clock(requestedAt).add("run.delivery_reverification_requested", {
    delivery: ref(runId), deliveryCommit: DELIVERED, reason,
  });
  b.clock(outcomeAt).add(`run.delivery_reverification_${outcomeStatus}`, {
    delivery: {
      ...ref(runId),
      verification: { status: outcomeStatus, commands: [], verifiedCommit: DELIVERED, results: [] },
    },
    deliveryCommit: DELIVERED,
  });
}

/** 已请求交付的运行：派发头 → 起跑 → 终态；交付事件由调用方追加。 */
function deliveryRun(runId, { at = T0, state = "completed", error = "boom", terminalAt = at + 5000 } = {}) {
  const b = builder(runId);
  head(b, { at, deliveryRequested: true });
  working(b, { at: at + 3000 });
  terminal(b, { at: terminalAt, state, error });
  return b;
}

// ===== 1. 诊断依据事件 =====

const ZCODE_429 = "zcode turn failed (upstream main-turn request failed and will not be retried)"
  + "; upstream: last main-turn request model_request_failed (statusCode 429, attempt 1/11)";

/**
 * 以 failed 终态收口的运行：errors 依次是终态之前的 run.error（最后一条紧挨着 failed 转移
 * ——生产里终局错误就是这样落的）。
 */
function failedRun(runId, errors, { at = T0, terminalAt = at + 5000 } = {}) {
  const b = builder(runId);
  head(b, { at });
  working(b, { at: at + 3000 });
  for (const { at: errorAt, phase = "wait", error } of errors) {
    b.clock(errorAt).add("run.error", { phase, error });
  }
  transition(b, { at: terminalAt, state: "failed" });
  return b;
}

test("diagnoseFailureWithBasis：与 diagnoseFailure 同一次判定；依据事件只在额度结论时有，是判定所依据的那条 run.error；diagnoseFailure 的输出不带它", () => {
  const runId = "run_basis";
  // 来路一：终局 provider 错误（终态 failed 转移之前最近的一条 run.error）。
  const b1 = failedRun(runId, [
    { at: T0 + 1000, error: "429 too many requests (transient)" },
    { at: T0 + 4000, error: "HTTP 429 Too Many Requests" },
  ]);
  const terminalError = b1.events.at(-2);
  assert.equal(terminalError.type, "run.error", "夹具前提：终态转移之前是一条 run.error");
  // 来路二：zcode 上游摘要升级，依据是本运行最后一条 run.error。这里让它的 phase 不是 wait：
  // 只认"终局 provider 错误"的读法会取不到依据，取依据必须是判定自己说了算。
  const b2 = failedRun(runId, [{ at: T0 + 4000, phase: "stream", error: ZCODE_429 }]);
  const zcodeError = b2.events.at(-2);
  // 不是额度结论。
  const b3 = failedRun(runId, [{ at: T0 + 4000, error: "401 unauthorized" }]);
  const authError = b3.events.at(-2);

  for (const [events, expectedBasis, category, code] of [
    [b1.events, terminalError, "provider_capacity", "rate_limited"],
    [b2.events, zcodeError, "provider_capacity", "rate_limited"],
    [b3.events, null, "provider_auth", "unauthorized"],
  ]) {
    const plain = diagnoseFailure(events, runId);
    const { basisEvent, ...detailed } = diagnoseFailureWithBasis(events, runId);
    assert.deepEqual(plain, { category, code, evidence: plain.evidence }, "夹具前提：诊断结论如预期");
    assert.equal(plain.category, category);
    assert.equal(plain.code, code);
    assert.deepEqual(detailed, { category: plain.category, code: plain.code }, "同一次判定：类别与码一致，不带 evidence");
    assert.equal("basisEvent" in plain, false, "diagnoseFailure 的输出形状不变");
    assert.equal("evidence" in detailed, false, "依据事件的读法不带证据文本");
    assert.equal(basisEvent, expectedBasis, "依据事件就是判定所依据的那条 run.error（同一个对象）");
  }
  // 非数组输入：与 diagnoseFailure 一样降级为 unknown，不抛。diagnoseFailure 的输出形状
  // 与改动前相同（始终带 code 键）。
  assert.deepEqual(diagnoseFailureWithBasis(null, runId), { category: "unknown", code: null, basisEvent: null });
  assert.deepEqual(diagnoseFailure(null, runId), { category: "unknown", evidence: [], code: null });
});

// ===== 2. 交付事实 =====

test("交付事实：未请求交付为 null；打包失败、隔离失败、事实矛盾各自如实给闭集码", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    s.write(s.bucket(ALPHA.slug), "run_none", completedEvents("run_none"));

    // 打包失败：恰好一条绑定的 run.delivery_failed。
    const pack = deliveryRun("run_pack", { state: "failed", terminalAt: T0 + 5000 });
    pack.clock(T0 + 6000).add("run.delivery_failed", { deliveryCode: "empty_diff" });
    s.write(s.bucket(ALPHA.slug), "run_pack", pack.events);

    // 隔离失败：终态、请求了交付、一条安全的 workdir_escape 违例。
    const escaped = deliveryRun("run_iso", { state: "failed" });
    escaped.clock(T0 + 6000).add("run.isolation_violation", {
      code: "workdir_escape", reason: "write_intent_lexical_outside", path: `${PRIVATE_ROOT}\\..\\outside.txt`,
    });
    s.write(s.bucket(ALPHA.slug), "run_iso", escaped.events);

    // 事实矛盾：两条 delivery_created——"是哪个提交"没有唯一答案。
    const amb = deliveryRun("run_amb");
    created(amb, T0 + 6000, "run_amb");
    created(amb, T0 + 6500, "run_amb");
    s.write(s.bucket(ALPHA.slug), "run_amb", amb.events);

    // 隔离证据自相矛盾（两条违例）：视图 ambiguous，收口也判不出。
    const ambIso = deliveryRun("run_ambiso", { state: "failed" });
    ambIso.clock(T0 + 6000).add("run.isolation_violation", { code: "workdir_escape" });
    ambIso.clock(T0 + 6100).add("run.isolation_violation", { code: "workdir_escape" });
    s.write(s.bucket(ALPHA.slug), "run_ambiso", ambIso.events);

    // 事实矛盾的另一种：验证结果引用的提交与交付提交对不上。视图认得创建时那个提交，
    // 但"是哪个提交"已经没有唯一答案。
    const ambCommit = deliveryRun("run_ambc");
    created(ambCommit, T0 + 6000, "run_ambc");
    ambCommit.clock(T0 + 7000).add("run.delivery_verification_passed", {
      delivery: verifiedRef("run_ambc", "passed", { deliveryCommit: "e".repeat(40) }),
    });
    s.write(s.bucket(ALPHA.slug), "run_ambc", ambCommit.events);

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });

    assert.equal(runOf(snap, "run_none").delivery, null, "没请求交付就没有交付事实");
    assert.equal(runOf(snap, "run_none").deliveryRequested, false);
    assert.deepEqual(runOf(snap, "run_pack").delivery, {
      settlement: { status: "settled", reason: "packaging_failed" },
      commit: null,
      changedCount: null,
      verification: null,
      acceptance: { status: null, decidedAt: null, decidedSeq: null },
      settledAt: iso(T0 + 5000),
      settledSeq: seqOfTransition(pack, "failed"),
      ambiguous: false,
      packagingFailure: "empty_diff",
      isolationFailure: null,
      branchPresent: null,
      branches: null, // 第 238 批：仓库没观测 → 落点不给结论
      verificationQueued: false, // 第 255 批：没有验证在等 = 本来就不排队
      verificationPending: false, // 第 255 批续修 2：交付验证待结果的转录事实
    }, "打包失败：收口时刻 = 绑定终态事件的时间");
    assert.deepEqual(runOf(snap, "run_iso").delivery, {
      settlement: { status: "settled", reason: "isolation_failed" },
      commit: null,
      changedCount: null,
      verification: null,
      acceptance: { status: null, decidedAt: null, decidedSeq: null },
      settledAt: iso(T0 + 5000),
      settledSeq: seqOfTransition(escaped, "failed"),
      ambiguous: false,
      packagingFailure: null,
      isolationFailure: { code: "workdir_escape", reason: "write_intent_lexical_outside" },
      branchPresent: null,
      branches: null,
      verificationQueued: false,
      verificationPending: false,
    }, "隔离失败：收口时刻 = 绑定终态事件的时间");
    assert.deepEqual(runOf(snap, "run_amb").delivery, {
      settlement: { status: "undeterminable", reason: "delivery_facts_malformed" },
      commit: null,
      changedCount: null,
      verification: null,
      acceptance: { status: null, decidedAt: null, decidedSeq: null },
      settledAt: null,
      settledSeq: null,
      ambiguous: true,
      packagingFailure: null,
      isolationFailure: null,
      branchPresent: null,
      branches: null,
      verificationQueued: false,
      verificationPending: false,
    });
    const ambIsoRun = runOf(snap, "run_ambiso").delivery;
    assert.equal(ambIsoRun.ambiguous, true, "隔离证据自相矛盾 → 视图 ambiguous");
    assert.equal(ambIsoRun.isolationFailure, null, "ambiguous 时不给隔离失败的码");
    assert.equal(ambIsoRun.settlement.status, "undeterminable");
    const ambCommitRun = runOf(snap, "run_ambc").delivery;
    assert.equal(ambCommitRun.ambiguous, true, "验证结果引用的提交对不上 → 视图 ambiguous");
    assert.equal(ambCommitRun.commit, null, "视图认得创建时的提交，但事实矛盾：不给提交号");
    assert.equal(ambCommitRun.changedCount, null, "事实矛盾：文件数与提交号一样不给");
    assert.equal(ambCommitRun.verification, null);
    assert.equal(ambCommitRun.settlement.status, "undeterminable");
    assert.equal(ambCommitRun.settlement.reason, "delivery_facts_malformed");
    // 第 243 批（续修）：打包失败的看板要说"为什么"——诊断类别 delivery_packaging_failed 本身没有码，
    // 读模型把唯一一条绑定本 runId 的 run.delivery_failed 的 deliveryCode（闭集投影）带进 failure.code。
    assert.deepEqual(runOf(snap, "run_pack").failure, { category: "delivery_packaging_failed", code: "empty_diff" },
      "打包码带出来了（诊断那一路没有码）");
  } finally {
    s.cleanup();
  }
});

test("第 243 批（续修）：failure.code 的打包码来自唯一的绑定 run.delivery_failed——闭集投影，未知码/多条/无码都不猜", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    /** 一个以 failed 收口的交付运行；failureCodes 依次落成绑定本 runId 的 run.delivery_failed（null = 无 deliveryCode）。 */
    const put = (runId, failureCodes) => {
      const b = deliveryRun(runId, { state: "failed" });
      failureCodes.forEach((code, index) => b.clock(T0 + 6000 + index).add(
        "run.delivery_failed",
        code === null ? { message: "delivery packaging error" } : { deliveryCode: code },
      ));
      s.write(s.bucket(ALPHA.slug), runId, b.events);
    };
    put("run_pk_empty", ["empty_diff"]);
    put("run_pk_disallowed", ["disallowed_path"]);
    put("run_pk_odd", ["worktree_dirty"]); // 不在 PACKAGING_FAILURE_CODES 闭集里
    put("run_pk_two", ["empty_diff", "disallowed_path"]);
    put("run_pk_nocode", [null]);

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });

    assert.deepEqual(runOf(snap, "run_pk_empty").failure, { category: "delivery_packaging_failed", code: "empty_diff" });
    assert.deepEqual(runOf(snap, "run_pk_disallowed").failure, { category: "delivery_packaging_failed", code: "disallowed_path" });
    assert.deepEqual(runOf(snap, "run_pk_odd").failure, { category: "delivery_packaging_failed", code: null },
      "闭集外的码不透传（原始值不进快照）");
    assert.deepEqual(runOf(snap, "run_pk_two").failure, { category: "delivery_packaging_failed", code: null },
      "多条绑定事件不猜哪一条是原因");
    assert.deepEqual(runOf(snap, "run_pk_nocode").failure, { category: "delivery_packaging_failed", code: null },
      "没有 deliveryCode 的事件不带码");
    assert.equal(runOf(snap, "run_pk_empty").delivery.packagingFailure, "empty_diff", "交付轴本来就有这个码");
    assert.ok(!JSON.stringify(snap).includes("worktree_dirty"), "闭集外的原始码不进快照");
  } finally {
    s.cleanup();
  }
});

test("交付事实：验证 passed / failed / pending / unavailable；复验通过覆盖原始失败；复验还没结果时有效状态仍是原始结果", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const put = (runId, build) => {
      const b = deliveryRun(runId);
      build(b);
      s.write(s.bucket(ALPHA.slug), runId, b.events);
    };
    put("run_pass", (b) => {
      created(b, T0 + 6000, "run_pass");
      outcome(b, T0 + 7000, "run_pass", "passed");
    });
    put("run_fail", (b) => {
      created(b, T0 + 6000, "run_fail");
      outcome(b, T0 + 7000, "run_fail", "failed");
    });
    put("run_unav", (b) => {
      created(b, T0 + 6000, "run_unav");
      outcome(b, T0 + 7000, "run_unav", "unavailable");
    });
    put("run_pend", (b) => created(b, T0 + 6000, "run_pend"));
    put("run_rever", (b) => {
      created(b, T0 + 6000, "run_rever");
      outcome(b, T0 + 7000, "run_rever", "failed");
      reverify(b, T0 + 8000, T0 + 9000, "run_rever");
    });
    put("run_revpend", (b) => {
      created(b, T0 + 6000, "run_revpend");
      outcome(b, T0 + 7000, "run_revpend", "failed");
      b.clock(T0 + 8000).add("run.delivery_reverification_requested", {
        delivery: ref("run_revpend"), deliveryCommit: DELIVERED, reason: "tooling_invalid",
      });
    });

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    const pick = (runId) => {
      const d = runOf(snap, runId).delivery;
      return { status: d.verification.status, reverify: d.verification.reverify, settlement: d.settlement, commit: d.commit };
    };

    assert.deepEqual(pick("run_pass"), {
      status: "passed",
      reverify: { status: "none", reason: null },
      settlement: { status: "settled", reason: "delivery_settled" },
      commit: DELIVERED,
    });
    assert.equal(pick("run_fail").status, "failed");
    assert.equal(pick("run_unav").status, "unavailable");
    assert.deepEqual(pick("run_pend"), {
      status: "pending",
      reverify: { status: "none", reason: null },
      settlement: { status: "unsettled", reason: "verification_pending" },
      commit: DELIVERED,
    }, "验证还没结果：提交号已知，收口是 unsettled");
    assert.deepEqual(pick("run_rever"), {
      status: "passed",
      reverify: { status: "complete", reason: "tooling_invalid" },
      settlement: { status: "settled", reason: "delivery_settled" },
      commit: DELIVERED,
    }, "复验通过 → 有效验证状态是 passed（覆盖原始的 failed）");
    assert.deepEqual(pick("run_revpend"), {
      status: "failed",
      reverify: { status: "pending", reason: "tooling_invalid" },
      settlement: { status: "unsettled", reason: "reverify_pending" },
      commit: DELIVERED,
    }, "复验还没结果：有效状态仍是原始的 failed");
    assert.deepEqual(runOf(snap, "run_pass").delivery.acceptance, { status: "pending", decidedAt: null, decidedSeq: null });
    // 第 143a 修正一：列表卡片的"N 个文件"——与 commit 同一份绑定交付引用里 changedFiles 的个数，只有个数没有路径。
    for (const id of ["run_pass", "run_fail", "run_unav", "run_pend", "run_rever", "run_revpend"]) {
      assert.equal(runOf(snap, id).delivery.changedCount, 1, `${id}: 引用里列了一个文件`);
    }
  } finally {
    s.cleanup();
  }
});

test("交付事实：已采纳 / 已拒收带裁决事件自己的时间；验证未出就拒收、结果后到时裁决不变；裁决不改 settledAt", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const put = (runId, build) => {
      const b = deliveryRun(runId);
      build(b);
      s.write(s.bucket(ALPHA.slug), runId, b.events);
    };
    let accB;
    let rejB;
    let prejB;
    put("run_acc", (b) => {
      accB = b;
      created(b, T0 + 6000, "run_acc");
      outcome(b, T0 + 7000, "run_acc", "passed");
      decide(b, T0 + 8000, "run_acc", "accepted", "passed");
    });
    put("run_rej", (b) => {
      rejB = b;
      created(b, T0 + 6000, "run_rej");
      outcome(b, T0 + 7000, "run_rej", "passed");
      decide(b, T0 + 8000, "run_rej", "rejected", "passed");
    });
    // 验证未出就拒收（第 87 批的 pending 拒收），随后验证结果后到。
    put("run_prej", (b) => {
      prejB = b;
      created(b, T0 + 6000, "run_prej");
      b.clock(T0 + 7000).add("run.delivery_rejected", {
        delivery: ref("run_prej", { acceptance: { status: "rejected", reviewerType: "lead_agent" } }),
        deliveryCommit: DELIVERED,
        reason: "settling without an outcome",
      });
      outcome(b, T0 + 8000, "run_prej", "failed");
    });

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    const pick = (runId) => {
      const r = runOf(snap, runId);
      return {
        acceptance: r.delivery.acceptance,
        verification: r.delivery.verification.status,
        settledAt: r.delivery.settledAt,
        settlement: r.delivery.settlement,
        legalDecision: r.legalDecision,
        supersededByRunId: r.supersededByRunId,
      };
    };
    assert.deepEqual(pick("run_acc"), {
      acceptance: { status: "accepted", decidedAt: iso(T0 + 8000), decidedSeq: seqOfType(accB, "run.delivery_accepted") },
      verification: "passed",
      settledAt: iso(T0 + 7000),
      settlement: { status: "settled", reason: "delivery_settled" },
      legalDecision: "accepted",
      supersededByRunId: null,
    }, "裁决时间取裁决事件自己的 ts；settledAt 不因裁决推后");
    assert.deepEqual(pick("run_rej"), {
      acceptance: { status: "rejected", decidedAt: iso(T0 + 8000), decidedSeq: seqOfType(rejB, "run.delivery_rejected") },
      verification: "passed",
      settledAt: iso(T0 + 7000),
      settlement: { status: "settled", reason: "delivery_settled" },
      legalDecision: "rejected",
      supersededByRunId: null,
    });
    assert.deepEqual(pick("run_prej"), {
      acceptance: { status: "rejected", decidedAt: iso(T0 + 7000), decidedSeq: seqOfType(prejB, "run.delivery_rejected") },
      verification: "failed",
      settledAt: iso(T0 + 8000),
      settlement: { status: "settled", reason: "delivery_settled" },
      legalDecision: "rejected",
      supersededByRunId: null,
    }, "先拒收、结果后到：裁决不被迟到的结果改写；收口时刻取较晚的结果事件");
  } finally {
    s.cleanup();
  }
});

test("交付事实：settledAt 取终态事件与该轮有效验证（或复验）结果事件里较晚的时间；没收口的交付为 null", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const put = (runId, build) => {
      const b = builder(runId);
      head(b, { deliveryRequested: true });
      working(b, { at: T0 + 3000 });
      build(b);
      s.write(s.bucket(ALPHA.slug), runId, b.events);
    };
    // 结果事件晚于终态。
    put("run_d1", (b) => {
      terminal(b, { at: T0 + 5000 });
      created(b, T0 + 6000, "run_d1");
      outcome(b, T0 + 9000, "run_d1", "passed");
    });
    // 终态晚于结果事件。
    put("run_d2", (b) => {
      created(b, T0 + 3000, "run_d2");
      outcome(b, T0 + 3500, "run_d2", "passed");
      terminal(b, { at: T0 + 9000 });
    });
    // 复验结果才是这一轮的有效结果。
    put("run_d3", (b) => {
      terminal(b, { at: T0 + 5000 });
      created(b, T0 + 6000, "run_d3");
      outcome(b, T0 + 7000, "run_d3", "failed");
      reverify(b, T0 + 8000, T0 + 9500, "run_d3");
    });
    // 复验还没结果：没收口。
    put("run_d4", (b) => {
      terminal(b, { at: T0 + 5000 });
      created(b, T0 + 6000, "run_d4");
      outcome(b, T0 + 7000, "run_d4", "failed");
      b.clock(T0 + 8000).add("run.delivery_reverification_requested", {
        delivery: ref("run_d4"), deliveryCommit: DELIVERED, reason: "tooling_invalid",
      });
    });
    // 还没终态。
    put("run_d5", (b) => {
      created(b, T0 + 4000, "run_d5");
      outcome(b, T0 + 4500, "run_d5", "passed");
    });

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.equal(runOf(snap, "run_d1").delivery.settledAt, iso(T0 + 9000), "结果事件晚 → 取结果事件");
    assert.equal(runOf(snap, "run_d2").delivery.settledAt, iso(T0 + 9000), "终态晚 → 取终态事件");
    assert.equal(runOf(snap, "run_d3").delivery.settledAt, iso(T0 + 9500), "复验通过 → 取复验结果事件，不是原始失败事件");
    assert.equal(runOf(snap, "run_d4").delivery.settledAt, null, "复验没结果：没收口，没有收口时刻");
    assert.equal(runOf(snap, "run_d5").delivery.settledAt, null, "还没终态：没有收口时刻");
    assert.equal(runOf(snap, "run_d5").delivery.commit, DELIVERED, "但提交号与验证状态照实给");
    assert.equal(runOf(snap, "run_d5").delivery.verification.status, "passed");
  } finally {
    s.cleanup();
  }
});

test("证据事件号: 终态、静默起点、收口、裁决各自带它所取事件的 seq；旧转录没有 / 不合法的 seq 读成 null，不编造", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const put = (runId, b, events = b.events) => s.write(s.bucket(ALPHA.slug), runId, events);

    // 终态 + 静默起点：有过实质动作 → quietSince 取最后一次动作的事件。
    const done = builder("run_q1");
    head(done);
    working(done, { at: T0 + 3000 });
    effect(done, { at: T0 + 4000 });
    terminal(done, { at: T0 + 5000 });
    put("run_q1", done);
    // 从未有过动作：quietSince 从 run.submitted 起算 → 它的事件号。
    const idle = builder("run_q2");
    head(idle);
    working(idle, { at: T0 + 3000 });
    put("run_q2", idle);
    // 连 run.submitted 都没有（卡在 pending）：第一条带 ts 的事件。
    const stuck = builder("run_q3");
    stuck.clock(T0).add("run.background_submitted", { background: true, cwd: PRIVATE_ROOT, deliveryRequested: false, project: projectFact(ALPHA) });
    stuck.add("run.state_change", { from: null, to: "pending", reason: "background_spawned" });
    put("run_q3", stuck);

    // 收口：结果事件晚于终态 → 取结果事件；终态晚 → 取终态；复验结果；打包失败取终态；裁决事件。
    const mk = (runId, build) => {
      const b = builder(runId);
      head(b, { deliveryRequested: true });
      working(b, { at: T0 + 3000 });
      build(b);
      put(runId, b);
      return b;
    };
    const d1 = mk("run_d1", (b) => {
      terminal(b, { at: T0 + 5000 });
      created(b, T0 + 6000, "run_d1");
      outcome(b, T0 + 9000, "run_d1", "passed");
      decide(b, T0 + 9500, "run_d1", "accepted", "passed");
    });
    const d2 = mk("run_d2", (b) => {
      created(b, T0 + 3000, "run_d2");
      outcome(b, T0 + 3500, "run_d2", "passed");
      terminal(b, { at: T0 + 9000 });
    });
    const d3 = mk("run_d3", (b) => {
      terminal(b, { at: T0 + 5000 });
      created(b, T0 + 6000, "run_d3");
      outcome(b, T0 + 7000, "run_d3", "failed");
      reverify(b, T0 + 8000, T0 + 9500, "run_d3");
    });
    const pack = mk("run_d4", (b) => {
      terminal(b, { at: T0 + 5000, state: "failed" });
      b.clock(T0 + 6000).add("run.delivery_failed", { deliveryCode: "empty_diff" });
    });
    const pend = mk("run_d5", (b) => created(b, T0 + 6000, "run_d5"));

    // 旧转录：同样的事件，但没有 seq / seq 不是正整数。
    const legacyEvents = (runId) => completedEvents(runId).map(({ seq, ...rest }) => rest);
    put("run_old1", null, legacyEvents("run_old1"));
    put("run_old2", null, completedEvents("run_old2").map((e, i) => ({ ...e, seq: [0, -3, 1.5, "7", null][i % 5] })));

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });

    assert.equal(runOf(snap, "run_q1").terminalSeq, seqOfTransition(done, "completed"), "终态 = 状态依据的那条终态转移");
    assert.equal(runOf(snap, "run_q1").quietSince, iso(T0 + 4000));
    assert.equal(runOf(snap, "run_q1").quietSinceSeq, seqWhere(done, (e) => e.type === "run.event"), "静默起点 = 最后一次实质动作");
    assert.equal(runOf(snap, "run_q2").terminalSeq, null, "没到终态就没有终态事件号");
    assert.equal(runOf(snap, "run_q2").quietSinceSeq, seqOfType(idle, "run.submitted"), "从未有过动作 → run.submitted");
    assert.equal(runOf(snap, "run_q3").quietSinceSeq, stuck.events[0].seq, "连 run.submitted 都没有 → 第一条带 ts 的事件");

    assert.equal(runOf(snap, "run_d1").delivery.settledSeq, seqOfType(d1, "run.delivery_verification_passed"), "结果事件晚 → 取结果事件");
    assert.equal(runOf(snap, "run_d1").delivery.acceptance.decidedSeq, seqOfType(d1, "run.delivery_accepted"));
    assert.equal(runOf(snap, "run_d2").delivery.settledSeq, seqOfTransition(d2, "completed"), "终态晚 → 取终态事件");
    assert.equal(runOf(snap, "run_d2").delivery.acceptance.decidedSeq, null, "没裁决就没有裁决事件号");
    assert.equal(runOf(snap, "run_d3").delivery.settledSeq, seqOfType(d3, "run.delivery_reverification_passed"), "复验通过 → 复验结果事件");
    assert.equal(runOf(snap, "run_d4").delivery.settledSeq, seqOfTransition(pack, "failed"), "打包失败 → 终态事件");
    assert.equal(runOf(snap, "run_d5").delivery.settledSeq, null, "没收口就没有收口事件号");
    assert.equal(runOf(snap, "run_d5").delivery.settledAt, null);
    assert.ok(pend.events.length > 0);

    // 旧转录没有 seq → null；seq 不是正整数（0、负数、小数、字符串、null）→ null。从不编造。
    assert.equal(runOf(snap, "run_old1").terminalSeq, null);
    assert.equal(runOf(snap, "run_old1").quietSinceSeq, null);
    assert.equal(runOf(snap, "run_old2").terminalSeq, null);
    assert.equal(runOf(snap, "run_old2").quietSinceSeq, null);
    // 时间照给：seq 缺席不影响时间。
    assert.ok(runOf(snap, "run_old1").terminalAt !== null);
  } finally {
    s.cleanup();
  }
});
test("静默起点的依据事件：lastEffectBaseEvent 与 lastEffectAtMs 同口径——最后一次实质动作（ts 读不到时顺延）→ run.submitted → 第一条带字符串 ts 的事件", () => {
  const msg = (seq, ts) => ({ seq, ts, type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: "x" }] });
  const submitted = (seq, ts) => ({ seq, ts, type: "run.submitted" });
  const other = (seq, ts) => ({ seq, ts, type: "session.created" });
  const cases = [
    [[other(1, iso(T0)), submitted(2, iso(T0 + 1000)), msg(3, iso(T0 + 2000)), msg(4, iso(T0 + 3000))], 4, "最后一次实质动作"],
    [[other(1, iso(T0)), submitted(2, iso(T0 + 1000)), msg(3, iso(T0 + 2000)), msg(4, null)], 2, "实质动作的 ts 读不到：顺延到 run.submitted（与原口径一致）"],
    [[other(1, iso(T0)), submitted(2, iso(T0 + 1000))], 2, "从未有过动作 → run.submitted"],
    [[other(1, iso(T0)), other(2, iso(T0 + 1000))], 1, "连 run.submitted 都没有 → 第一条带字符串 ts 的事件"],
    [[other(1, 12345), other(2, iso(T0 + 1000))], 2, "第一条的 ts 不是字符串 → 跳过"],
    [[], null, "空作用域"],
  ];
  for (const [scope, expectSeq, why] of cases) {
    const event = lastEffectBaseEvent(scope);
    assert.equal(event?.seq ?? null, expectSeq, why);
    const ms = lastEffectAtMs(scope);
    assert.equal(ms, event === null ? null : Date.parse(event.ts), `${why}：毫秒值就取自这条事件`);
  }
});
test("交付事实校验：绑定的原始验证结果事件经 verificationOutcomeEvent 给出（与 reverifyOutcomeEvent 对称）；不再导出可变集合", async () => {
  const b = deliveryRun("run_vo");
  created(b, T0 + 6000, "run_vo");
  outcome(b, T0 + 7000, "run_vo", "passed");
  const facts = validateDeliveryFacts(b.events, { expectedRunId: "run_vo", allowVerificationPending: true });
  assert.equal(facts.verificationOutcomeEvent?.type, "run.delivery_verification_passed");
  assert.equal(facts.verificationOutcomeEvent?.ts, iso(T0 + 7000), "就是校验选中的那条结果事件");
  assert.equal(facts.reverifyOutcomeEvent, null, "没有复验链");

  const pending = deliveryRun("run_vo2");
  created(pending, T0 + 6000, "run_vo2");
  const pendingFacts = validateDeliveryFacts(pending.events, { expectedRunId: "run_vo2", allowVerificationPending: true });
  assert.equal(pendingFacts.verificationOutcomeEvent, null, "没有结果事件就是 null（所有提前返回处）");

  const transcriptModule = await import("../../src/transcript.js");
  assert.equal("DELIVERY_VERIFICATION_OUTCOME_TYPES" in transcriptModule, false, "可变的结论类型集合不再导出");
});

// ===== 3. 失败与额度 =====
test("失败与额度：只给闭集 category / code，与 diagnoseFailure 同源；证据文本（含秘密形状与私有路径）不进快照；非失败运行没有这两项", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const dirty = `request rejected for token ${SECRET} from ${PRIVATE_ROOT}\\bin`;
    /** 一个以 failed 收口的运行；withEffect=false 时 worker 什么都没做就崩了。 */
    const failed = (runId, error, { phase = "wait", withEffect = true } = {}) => {
      const b = builder(runId);
      head(b);
      working(b, { at: T0 + 3000 });
      if (withEffect) effect(b, { at: T0 + 4000 });
      terminal(b, { at: T0 + 5000, state: "failed", error, phase });
      s.write(s.bucket(ALPHA.slug), runId, b.events);
      return b.events;
    };
    const samples = {
      run_f_rate: failed("run_f_rate", `HTTP 429 Too Many Requests — ${dirty}`),
      run_f_auth: failed("run_f_auth", `401 unauthorized: ${dirty}`),
      run_f_crash: failed("run_f_crash", `process exited with code 1 — ${dirty}`, { phase: "spawn", withEffect: false }),
      run_f_unknown: failed("run_f_unknown", `something odd happened — ${dirty}`),
    };
    // 非失败：completed / aborted / 还在跑 / 还没派出去。
    s.write(s.bucket(ALPHA.slug), "run_f_done", completedEvents("run_f_done"));
    const aborted = builder("run_f_abort");
    head(aborted);
    working(aborted, { at: T0 + 3000 });
    terminal(aborted, { at: T0 + 5000, state: "aborted" });
    s.write(s.bucket(ALPHA.slug), "run_f_abort", aborted.events);
    const running = builder("run_f_run");
    head(running, { at: NOW - 10_000 });
    working(running, { at: NOW - 9000 });
    s.write(s.bucket(ALPHA.slug), "run_f_run", running.events);
    const pending = builder("run_f_pend");
    head(pending, { at: NOW - 5000 });
    s.write(s.bucket(ALPHA.slug), "run_f_pend", pending.events);

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });

    for (const [runId, events] of Object.entries(samples)) {
      const d = diagnoseFailure(events, runId);
      const run = runOf(snap, runId);
      assert.equal(run.state, "failed", `${runId}：夹具前提`);
      assert.deepEqual(run.failure, { category: d.category, code: d.code }, `${runId}：与 diagnoseFailure 同源`);
      assert.ok(d.evidence.length > 0, `${runId}：夹具前提——诊断确实产出了证据文本`);
      for (const { fact } of d.evidence) {
        assert.ok(!JSON.stringify(snap).includes(JSON.stringify(fact).slice(1, -1)), `${runId}：证据文本不进快照`);
      }
      if (d.category !== "provider_capacity") assert.equal(run.capacity, null, `${runId}：不是额度结论就没有额度证据`);
    }
    assert.deepEqual(runOf(snap, "run_f_rate").failure, { category: "provider_capacity", code: "rate_limited" });
    assert.deepEqual(runOf(snap, "run_f_auth").failure, { category: "provider_auth", code: "unauthorized" });
    assert.deepEqual(runOf(snap, "run_f_crash").failure, { category: "crash", code: null }, "没有码的类别 code 为 null");
    assert.equal(Object.keys(runOf(snap, "run_f_rate").failure).join(), "category,code", "失败事实只有这两键");
    for (const runId of ["run_f_done", "run_f_abort", "run_f_run", "run_f_pend"]) {
      assert.equal(runOf(snap, runId).failure, null, `${runId}：非失败运行没有失败事实`);
      assert.equal(runOf(snap, runId).capacity, null, `${runId}：非失败运行没有额度证据`);
    }
    assert.equal(runOf(snap, "run_f_run").state, "running");
    const text = JSON.stringify(snap);
    assert.ok(!text.includes(SECRET), "带秘密形状的错误文本不进快照");
    assert.ok(!text.includes("private"), "错误文本里的私有路径不进快照");
  } finally {
    s.cleanup();
  }
});

test("额度证据：code 是闭集额度码；observedAt 是判定所依据的那条 run.error 的时间，不是更早的瞬时错误", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    // 先有一条瞬时 429、继续干活、再以 429 终态失败：依据是终态之前的那一条。
    const transient = builder("run_c_tr");
    head(transient);
    working(transient, { at: T0 + 3000 });
    transient.clock(T0 + 4000).add("run.error", { phase: "wait", error: "429 too many requests (transient)" });
    effect(transient, { at: T0 + 4500 });
    terminal(transient, { at: T0 + 5000, state: "failed", error: "HTTP 429 Too Many Requests" });
    s.write(s.bucket(ALPHA.slug), "run_c_tr", transient.events);

    const quota = builder("run_c_q");
    head(quota);
    working(quota, { at: T0 + 3000 });
    terminal(quota, { at: T0 + 7000, state: "failed", error: "quota exceeded for this key" });
    s.write(s.bucket(ALPHA.slug), "run_c_q", quota.events);

    const full = builder("run_c_o");
    head(full);
    working(full, { at: T0 + 3000 });
    terminal(full, { at: T0 + 8000, state: "failed", error: "Selected model is at capacity." });
    s.write(s.bucket(ALPHA.slug), "run_c_o", full.events);

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    // observedSeq 是判定所依据的那条 run.error 的事件号（终态之前最近的那条，不是更早的瞬时错误）。
    assert.deepEqual(runOf(snap, "run_c_tr").capacity, {
      code: "rate_limited", observedAt: iso(T0 + 5000),
      observedSeq: seqWhere(transient, (e) => e.type === "run.error" && e.ts === iso(T0 + 5000)),
    });
    assert.notEqual(runOf(snap, "run_c_tr").capacity.observedSeq, seqWhere(transient, (e) => e.type === "run.error" && e.ts === iso(T0 + 4000)));
    assert.deepEqual(runOf(snap, "run_c_q").capacity, { code: "quota_exhausted", observedAt: iso(T0 + 7000), observedSeq: seqOfType(quota, "run.error") });
    assert.deepEqual(runOf(snap, "run_c_o").capacity, { code: "overloaded", observedAt: iso(T0 + 8000), observedSeq: seqOfType(full, "run.error") });
    assert.deepEqual(runOf(snap, "run_c_tr").failure, { category: "provider_capacity", code: "rate_limited" });
  } finally {
    s.cleanup();
  }
});

test("额度证据：zcode 上游摘要升级那一路，observedAt 是带摘要的那条 run.error 的时间", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const b = failedRun("run_c_z", [{ at: T0 + 6000, error: ZCODE_429 }], { terminalAt: T0 + 6050 });
    assert.equal(b.events.at(-2).ts, iso(T0 + 6000), "夹具前提：带摘要的 run.error 在 T0+6000，终态转移在其后");
    s.write(s.bucket(ALPHA.slug), "run_c_z", b.events);
    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.deepEqual(runOf(snap, "run_c_z").failure, { category: "provider_capacity", code: "rate_limited" });
    assert.deepEqual(runOf(snap, "run_c_z").capacity, { code: "rate_limited", observedAt: iso(T0 + 6000), observedSeq: b.events.at(-2).seq });
  } finally {
    s.cleanup();
  }
});

// ===== 4. 谱系 =====

/**
 * 谱系成员：root 省略时是根运行（session_reuse turn:first），否则是续修子运行——首事件
 * 必须是续修事实（runContinue 第 15 步在 spawn 之前写它），随后 session_reuse(turn:resume)。
 * 事件顺序与 test/application/lineageSupersession.test.js 的 rootRun / childRun 同义。
 */
function lineageRun(runId, { root = null, parent = null, decision = null, at = T0 } = {}) {
  const b = builder(runId);
  if (root === null) {
    b.clock(at).add("run.background_submitted", {
      background: true, cwd: PRIVATE_ROOT, deliveryRequested: true, project: projectFact(ALPHA),
    });
    b.add("run.state_change", { from: null, to: "pending", reason: "background_spawned" });
    b.clock(at + 1000).add("run.started", {
      backend: "claude-code", cwd: PRIVATE_ROOT, worktreePath: `${PRIVATE_ROOT}\\.wao-worktrees\\${runId}`,
      worktreeBranch: `wao/${runId}`, model: { id: "glm-5.3" }, providerKey: null, laneId: "glm-pro", roleId: "coder",
    });
    b.clock(at + 1500).add("run.session_reuse", { mode: "run_lineage", turn: "first", rootRunId: runId });
  } else {
    b.clock(at).add("run.background_submitted", {
      background: true, cwd: PRIVATE_ROOT, deliveryRequested: true, project: projectFact(ALPHA),
      continuation: true, parentRunId: parent, rootRunId: root,
    });
    b.add("run.state_change", { from: null, to: "pending", reason: "background_spawned" });
    b.clock(at + 1000).add("run.started", {
      backend: "claude-code", cwd: PRIVATE_ROOT, worktreePath: `${PRIVATE_ROOT}\\.wao-worktrees\\${runId}`,
      worktreeBranch: `wao/${runId}`, model: { id: "glm-5.3" }, providerKey: null, laneId: "glm-pro", roleId: "coder",
    });
    b.clock(at + 1500).add("run.session_reuse", { mode: "run_lineage", turn: "resume", rootRunId: root });
  }
  working(b, { at: at + 3000 });
  effect(b, { at: at + 4000 });
  terminal(b, { at: at + 5000 });
  created(b, at + 6000, runId);
  outcome(b, at + 7000, runId, "passed");
  if (decision !== null) decide(b, at + 8000, runId, decision, "passed");
  return b.events;
}

test("谱系：续修链里父运行被子运行取代；已裁决的不再算取代；兄弟不传染；末代被拒收时祖先不推导", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const put = (runId, o) => s.write(s.bucket(ALPHA.slug), runId, lineageRun(runId, o));
    // L1：a1 → b1（采纳）。
    put("run_a1");
    put("run_b1", { root: "run_a1", parent: "run_a1", decision: "accepted" });
    // L2：a2 自己已拒收 → b2（采纳）。
    put("run_a2", { decision: "rejected" });
    put("run_b2", { root: "run_a2", parent: "run_a2", decision: "accepted" });
    // L3：a3 → b3（待裁决）、a3 → c3（采纳）。
    put("run_a3");
    put("run_b3", { root: "run_a3", parent: "run_a3" });
    put("run_c3", { root: "run_a3", parent: "run_a3", decision: "accepted" });
    // L4：a4 → b4（拒收）：拒收不上传。
    put("run_a4");
    put("run_b4", { root: "run_a4", parent: "run_a4", decision: "rejected" });
    // L5：a5 → b5（采纳）→ c5（采纳）：取最近的后代。
    put("run_a5");
    put("run_b5", { root: "run_a5", parent: "run_a5", decision: "accepted" });
    put("run_c5", { root: "run_a5", parent: "run_b5", decision: "accepted" });
    // 普通运行：自成一根。
    s.write(s.bucket(ALPHA.slug), "run_plain", completedEvents("run_plain"));

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    const pick = (runId) => {
      const r = runOf(snap, runId);
      return {
        root: r.lineageRootRunId, conflict: r.lineageRootConflict, undeterminable: r.supersessionUndeterminable,
        legal: r.legalDecision, superseded: r.supersededByRunId,
      };
    };
    assert.deepEqual(pick("run_a1"), { root: "run_a1", conflict: false, undeterminable: false, legal: null, superseded: "run_b1" }, "父运行被子运行取代");
    assert.deepEqual(pick("run_b1"), { root: "run_a1", conflict: false, undeterminable: false, legal: "accepted", superseded: null }, "子运行的谱系根是声明的根");
    assert.deepEqual(pick("run_a2"), { root: "run_a2", conflict: false, undeterminable: false, legal: "rejected", superseded: null }, "自身已裁决：按自己的裁决，不再算取代");
    assert.deepEqual(pick("run_a3"), { root: "run_a3", conflict: false, undeterminable: false, legal: null, superseded: "run_c3" });
    assert.deepEqual(pick("run_b3"), { root: "run_a3", conflict: false, undeterminable: false, legal: null, superseded: null }, "兄弟不传染：只采纳了 c3，b3 仍待裁决");
    assert.deepEqual(pick("run_a4"), { root: "run_a4", conflict: false, undeterminable: false, legal: null, superseded: null }, "末代被拒收：祖先不推导");
    assert.deepEqual(pick("run_a5"), { root: "run_a5", conflict: false, undeterminable: false, legal: null, superseded: "run_b5" }, "多个合格后代取最近的");
    assert.deepEqual(pick("run_b5"), { root: "run_a5", conflict: false, undeterminable: false, legal: "accepted", superseded: null });
    assert.deepEqual(pick("run_plain"), { root: "run_plain", conflict: false, undeterminable: false, legal: null, superseded: null }, "普通运行自成一根");
  } finally {
    s.cleanup();
  }
});

test("谱系：成员没变不重读、不第二次枚举；成员变了只重读该谱系的成员", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const a = s.write(s.bucket(ALPHA.slug), "run_l_a", lineageRun("run_l_a"));
    const b = s.write(s.bucket(ALPHA.slug), "run_l_b", lineageRun("run_l_b", { root: "run_l_a", parent: "run_l_a", decision: "accepted" }));
    const other = s.write(s.bucket(ALPHA.slug), "run_l_x", lineageRun("run_l_x"));
    s.write(s.bucket(ALPHA.slug), "run_l_y", lineageRun("run_l_y", { root: "run_l_x", parent: "run_l_x", decision: "accepted" }));
    const plain = s.write(s.bucket(ALPHA.slug), "run_l_p", completedEvents("run_l_p"));

    const { io, reads, lists } = countingIo();
    const model = createOwnerReadModel({ runDir: s.runDir, io });
    await model.refresh();
    assert.equal(lists.length, 1, "冷普查只枚举一次（谱系派生用读模型自己的文件索引）");
    assert.equal(new Set(reads).size, 5, "冷普查读了全部 5 份转录");
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_l_a").supersededByRunId, "run_l_b", "夹具前提：派生出了被取代");

    // 什么都没变：不读任何文件，只枚举一次；派生结果沿用。
    reads.length = 0;
    lists.length = 0;
    await model.refresh();
    assert.equal(lists.length, 1);
    assert.equal(reads.length, 0, "谱系成员没变：不重读");
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_l_a").supersededByRunId, "run_l_b", "派生结果沿用");

    // 谱系 L 的成员 b 变了：只有 a、b 被读（b 一遍普查 + 派生重读，a 只在派生里读）。
    await appendFile(b, `${JSON.stringify({ seq: 99, ts: iso(T0 + 9000), type: "run.cleanup_done", runId: "run_l_b", agentId: "coder_hq" })}\n`, "utf8");
    reads.length = 0;
    lists.length = 0;
    await model.refresh();
    assert.equal(lists.length, 1, "成员变了也没有第二次全量枚举");
    assert.deepEqual([...new Set(reads)].sort(), [a, b].sort(), "只读这条谱系的成员");
    assert.ok(!reads.includes(other) && !reads.includes(plain), "别的谱系与普通运行不读");
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_l_a").supersededByRunId, "run_l_b");
  } finally {
    s.cleanup();
  }
});

test("谱系：刷新失败不改已有快照（任何字段都不动）；下一轮成功后完全恢复", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    s.write(s.bucket(ALPHA.slug), "run_s_a", lineageRun("run_s_a"));
    s.write(s.bucket(ALPHA.slug), "run_s_b", lineageRun("run_s_b", { root: "run_s_a", parent: "run_s_a", decision: "accepted" }));
    let broken = false;
    const model = createOwnerReadModel({
      runDir: s.runDir,
      io: {
        listFiles: (dir, options) => {
          if (broken) throw Object.assign(new Error("EACCES stub"), { code: "EACCES" });
          return listTranscriptsDeep(dir, options);
        },
      },
    });
    await model.refresh();
    const before = model.snapshot({ now: NOW });
    assert.equal(runOf(before, "run_s_a").supersededByRunId, "run_s_b", "夹具前提");

    broken = true;
    await assert.rejects(() => model.refresh(), /EACCES stub/);
    assert.deepEqual(model.snapshot({ now: NOW }), before, "失败的刷新不改已有快照（任何字段都不动，等 140c 的服务层把整份标为过期）");
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_s_a").legalDecision, null, "已有快照里的裁决事实照旧");

    broken = false;
    await model.refresh();
    assert.deepEqual(model.snapshot({ now: NOW }), before, "下一轮刷新成功后完全恢复");
  } finally {
    s.cleanup();
  }
});

test("谱系：成员一次瞬时读失败 → 该谱系这一轮不推导并标明，别的谱系不受影响；不缓存失败，下一轮重试恢复", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const put = (runId, o) => s.write(s.bucket(ALPHA.slug), runId, lineageRun(runId, o));
    put("run_m_a");
    put("run_m_b", { root: "run_m_a", parent: "run_m_a", decision: "accepted" });
    const c = put("run_m_c", { root: "run_m_a", parent: "run_m_b" });
    put("run_m_x");
    put("run_m_y", { root: "run_m_x", parent: "run_m_x", decision: "accepted" });

    // 每轮里对 c 的第二次读失败（第一次是冷普查/增量普查，第二次是派生）。只在同一轮里
    // 同时"改文件触发的重读 + 派生重读"时可能，用来模拟派生时的瞬时读失败。
    let failSecondRead = false;
    let cReads = 0;
    const io = {
      readFile: async (p) => {
        if (p === c) {
          cReads += 1;
          if (failSecondRead && cReads === 2) throw Object.assign(new Error("EIO stub"), { code: "EIO" });
        }
        return readFile(p);
      },
    };
    const model = createOwnerReadModel({ runDir: s.runDir, io });
    await model.refresh();
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_m_a").supersededByRunId, "run_m_b", "夹具前提");

    // c 变了（追加事件，签名变化）→ 必须重新派生；派生读 c 时瞬时失败：
    // a 这条谱系这一轮不推导，且失败不缓存。
    await appendFile(c, `${JSON.stringify({ seq: 99, ts: iso(T0 + 9000), type: "run.cleanup_done", runId: "run_m_c", agentId: "coder_hq" })}\n`, "utf8");
    failSecondRead = true;
    cReads = 0;
    await model.refresh();
    const during = model.snapshot({ now: NOW });
    assert.equal(runOf(during, "run_m_a").supersessionUndeterminable, true, "成员读不出 → 标明无法判定");
    assert.equal(runOf(during, "run_m_a").supersededByRunId, null, "这一轮不推导");
    assert.equal(runOf(during, "run_m_b").legalDecision, "accepted", "legalDecision 只看本运行自己的转录，不因别的成员读不出置 null");
    assert.deepEqual(
      { sup: runOf(during, "run_m_x").supersededByRunId, und: runOf(during, "run_m_x").supersessionUndeterminable },
      { sup: "run_m_y", und: false },
      "别的谱系不受影响",
    );

    // 文件没变，但失败没有缓存：下一轮重试并恢复。
    failSecondRead = false;
    cReads = 0;
    await model.refresh();
    const after = model.snapshot({ now: NOW });
    assert.equal(runOf(after, "run_m_a").supersededByRunId, "run_m_b", "下一轮重试后恢复为被取代");
    assert.equal(runOf(after, "run_m_a").supersessionUndeterminable, false);

    // 再一轮都不变：签名命中缓存，不再重读任何成员。
    cReads = 0;
    await model.refresh();
    assert.equal(cReads, 0, "结论已缓存：成员没变就不重读");
  } finally {
    s.cleanup();
  }
});

test("谱系：从没读出过的转录只影响比它早创建的根（runId 带创建时间），不再全库一刀切", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const ROOT_OLD = "run_20261110000000000old001";
    const CHILD_OLD = "run_20261110010000000old002";
    const ROOT_NEW = "run_20261201000000000new001";
    const CHILD_NEW = "run_20261201010000000new002";
    const BLIND = "run_20261115000000000bad001";
    const put = (runId, o) => s.write(s.bucket(ALPHA.slug), runId, lineageRun(runId, o));
    put(ROOT_OLD);
    put(CHILD_OLD, { root: ROOT_OLD, parent: ROOT_OLD, decision: "accepted" });
    put(ROOT_NEW);
    put(CHILD_NEW, { root: ROOT_NEW, parent: ROOT_NEW, decision: "accepted" });
    // 从没读出过的转录（坏 JSON）：11-15 创建。它只可能是更早创建的根的成员。
    const blindFile = s.write(s.bucket(ALPHA.slug), BLIND, []);
    writeFileSync(blindFile, "{\"seq\":1,\"type\":\n", "utf8");

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.deepEqual(
      { sup: runOf(snap, ROOT_OLD).supersededByRunId, und: runOf(snap, ROOT_OLD).supersessionUndeterminable },
      { sup: null, und: true },
      "比它早的根：可能藏在这份读不出的转录里，按无法判定",
    );
    assert.deepEqual(
      { sup: runOf(snap, CHILD_OLD).supersededByRunId, und: runOf(snap, CHILD_OLD).supersessionUndeterminable },
      { sup: null, und: false },
      "被采纳的子运行自己已裁决，不是派生候选",
    );
    assert.deepEqual(
      { sup: runOf(snap, ROOT_NEW).supersededByRunId, und: runOf(snap, ROOT_NEW).supersessionUndeterminable },
      { sup: CHILD_NEW, und: false },
      "比它晚的根不受影响：子运行一定晚于根，11-15 的转录不可能是 12-01 的根的成员",
    );
  } finally {
    s.cleanup();
  }
});

test("谱系：身份变了又读不出的转录不再沿用旧根——旧根只影响比它早的根，别的根照常推导", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const ROOT_OLD = "run_20261110000000000root01";
    const CHILD_OLD = "run_20261110010000000root02";
    const ROOT_MID = "run_20261112000000000mid001";
    const CHILD_MID = "run_20261112010000000mid002";
    const ROOT_NEW = "run_20261201000000000new001";
    const CHILD_NEW = "run_20261201010000000new002";
    const MOVED = "run_20261115000000000mov001";
    const put = (runId, o) => s.write(s.bucket(ALPHA.slug), runId, lineageRun(runId, o));
    put(ROOT_OLD);
    put(CHILD_OLD, { root: ROOT_OLD, parent: ROOT_OLD, decision: "accepted" });
    put(ROOT_MID);
    put(CHILD_MID, { root: ROOT_MID, parent: ROOT_MID, decision: "accepted" });
    put(ROOT_NEW);
    put(CHILD_NEW, { root: ROOT_NEW, parent: ROOT_NEW, decision: "accepted" });
    // 先读得出：MOVED 声明 ROOT_OLD 为根。
    const movedFile = s.write(s.bucket(ALPHA.slug), MOVED, lineageRun(MOVED, { root: ROOT_OLD, parent: CHILD_OLD }));

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    let snap = model.snapshot({ now: NOW });
    assert.deepEqual(
      { old: runOf(snap, ROOT_OLD).supersededByRunId, mid: runOf(snap, ROOT_MID).supersededByRunId },
      { old: CHILD_OLD, mid: CHILD_MID },
      "夹具前提：两条谱系都派生出了被取代",
    );

    // 身份变了（内容整体改写）且这一轮读不出：旧根（ROOT_OLD）不可信——它现在只可能是
    // 比它早的根的成员，所以 ROOT_MID（11-12，早于 MOVED 的 11-15）同样按无法判定。
    writeFileSync(movedFile, "{\"seq\":1,\"type\":\"run.background_submitted\",\"rootRunId\":\n", "utf8");
    await model.refresh();
    snap = model.snapshot({ now: NOW });
    for (const runId of [ROOT_OLD, ROOT_MID]) {
      assert.equal(runOf(snap, runId).supersessionUndeterminable, true, `${runId}：比坏转录早的根 → 标明无法判定`);
      assert.equal(runOf(snap, runId).supersededByRunId, null, `${runId}：不沿用旧根得出的结论`);
    }
    for (const runId of [CHILD_OLD, CHILD_MID]) {
      assert.equal(runOf(snap, runId).supersessionUndeterminable, false, `${runId}：已裁决的子运行不是派生候选`);
      assert.equal(runOf(snap, runId).supersededByRunId, null);
    }
    assert.deepEqual(
      { sup: runOf(snap, ROOT_NEW).supersededByRunId, und: runOf(snap, ROOT_NEW).supersessionUndeterminable },
      { sup: CHILD_NEW, und: false },
      "比坏转录晚的根不受影响",
    );
  } finally {
    s.cleanup();
  }
});

test("谱系：归档面纳入派生——活库根被归档里的已采纳子运行取代；只读可能是成员的归档文件，其余只列名", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const ROOT = "run_20261110000000000arc001";
    const CHILD = "run_20261110010000000arc002";
    const OLDER = "run_20250101000000000arc003"; // 比最老的待派生根还早：不可能是成员
    s.write(s.bucket(ALPHA.slug), ROOT, lineageRun(ROOT));
    const monthDir = join(s.base, "runs-archive", "2026-11");
    mkdirSync(monthDir, { recursive: true });
    const childFile = join(monthDir, `${CHILD}.jsonl`);
    writeFileSync(childFile, jsonl(lineageRun(CHILD, { root: ROOT, parent: ROOT, decision: "accepted" })), "utf8");
    const olderFile = join(monthDir, `${OLDER}.jsonl`);
    writeFileSync(olderFile, jsonl(lineageRun(OLDER, { root: OLDER })), "utf8");

    const { io, reads } = countingIo();
    const model = createOwnerReadModel({ runDir: s.runDir, io });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.deepEqual(
      { sup: runOf(snap, ROOT).supersededByRunId, und: runOf(snap, ROOT).supersessionUndeterminable },
      { sup: CHILD, und: false },
      "归档里的已采纳子运行也是成员：活库根被它取代",
    );
    assert.ok(reads.includes(childFile), "候选归档文件被读取（用来认出它声明的根）");
    assert.ok(!reads.includes(olderFile), "runId 早于最老的待派生根的归档文件只列名、不读");

    // 归档根读不出：影响全部待派生根（不推导、不缓存）。
    const blocked = createOwnerReadModel({
      runDir: s.runDir,
      io: {
        ...io,
        listArchiveFiles: () => ({ files: [], skipped: [{ dir: join(s.base, "runs-archive"), reason: "root_readdir_failed" }] }),
      },
    });
    await blocked.refresh();
    assert.equal(runOf(blocked.snapshot({ now: NOW }), ROOT).supersededByRunId, null);
    assert.equal(runOf(blocked.snapshot({ now: NOW }), ROOT).supersessionUndeterminable, true);
  } finally {
    s.cleanup();
  }
});

test("谱系：归档月目录读不出只影响创建时间不晚于「月末 + 时钟容差」的根；整根读不出影响全部", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const ROOT_OLD = "run_20261110000000000month1";
    const CHILD_OLD = "run_20261110010000000month2";
    // 月末（2026-11-30T23:59:59.999Z）+ 24 小时容差 = 2026-12-01T23:59:59.999Z：
    // 12-01 白天仍在容差里，12-02 之后才算确定晚于月目录。
    const ROOT_EDGE = "run_20261201120000000month3";
    const CHILD_EDGE = "run_20261201130000000month4";
    const ROOT_NEW = "run_20261202120000000month5";
    const CHILD_NEW = "run_20261202130000000month6";
    const put = (runId, o) => s.write(s.bucket(ALPHA.slug), runId, lineageRun(runId, o));
    put(ROOT_OLD);
    put(CHILD_OLD, { root: ROOT_OLD, parent: ROOT_OLD, decision: "accepted" });
    put(ROOT_EDGE);
    put(CHILD_EDGE, { root: ROOT_EDGE, parent: ROOT_EDGE, decision: "accepted" });
    put(ROOT_NEW);
    put(CHILD_NEW, { root: ROOT_NEW, parent: ROOT_NEW, decision: "accepted" });

    const model = createOwnerReadModel({
      runDir: s.runDir,
      io: {
        listArchiveFiles: () => ({
          files: [],
          skipped: [{ dir: join(s.base, "runs-archive", "2026-11"), reason: "readdir_failed" }],
        }),
      },
    });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.deepEqual(
      { sup: runOf(snap, ROOT_OLD).supersededByRunId, und: runOf(snap, ROOT_OLD).supersessionUndeterminable },
      { sup: null, und: true },
      "2026-11 月目录读不出：创建于 11-10 的根可能藏在这里 → 无法判定",
    );
    assert.deepEqual(
      { sup: runOf(snap, ROOT_EDGE).supersededByRunId, und: runOf(snap, ROOT_EDGE).supersessionUndeterminable },
      { sup: null, und: true },
      "12-01 白天创建的根仍在「月末 + 24h 容差」之内 → 无法判定",
    );
    assert.deepEqual(
      { sup: runOf(snap, ROOT_NEW).supersededByRunId, und: runOf(snap, ROOT_NEW).supersessionUndeterminable },
      { sup: CHILD_NEW, und: false },
      "12-02 创建的根确定晚于「月末 + 容差」 → 不受 2026-11 月目录影响",
    );
  } finally {
    s.cleanup();
  }
});

test("谱系：成员按运行折叠——同一 runId 出现第二份声明另一个根的副本后，热刷新与冷刷新给出同一答案", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    s.writeProject(BETA);
    s.write(s.bucket(ALPHA.slug), "run_cd_a", lineageRun("run_cd_a"));
    s.write(s.bucket(ALPHA.slug), "run_cd_b", lineageRun("run_cd_b", { root: "run_cd_a", parent: "run_cd_a", decision: "accepted" }));

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_cd_a").supersededByRunId, "run_cd_b", "夹具前提：先缓存了被取代");

    // 第二份 B：内容不同、声明另一个根（C 自己就不在本运行目录里）。B 现在是冲突副本。
    const otherRoot = "run_cd_c";
    s.write(s.bucket(BETA.slug), "run_cd_b", lineageRun("run_cd_b", { root: otherRoot, parent: otherRoot, decision: "accepted" }));
    await model.refresh();

    const hot = model.snapshot({ now: NOW });
    const coldModel = createOwnerReadModel({ runDir: s.runDir });
    await coldModel.refresh();
    const cold = coldModel.snapshot({ now: NOW });
    const pick = (snap) => {
      const run = runOf(snap, "run_cd_a");
      return { sup: run.supersededByRunId, und: run.supersessionUndeterminable };
    };
    assert.deepEqual(pick(hot), pick(cold), "热刷新与冷刷新给出同一个答案（成员按运行折叠）");
    assert.deepEqual(pick(hot), { sup: null, und: true }, "B 有了冲突副本 → 派生拒绝，按无法判定，不沿用旧的被取代");
  } finally {
    s.cleanup();
  }
});

test("谱系（F1）：已采纳的后代借着读不出的中间父运行时 → 派生没有结论，整条谱系按无法判定", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const ROOT = "run_f1_root";
    const MISSING = "run_f1_missing"; // 没有转录的中间父运行
    const GRAND = "run_f1_grand";
    s.write(s.bucket(ALPHA.slug), ROOT, lineageRun(ROOT));
    s.write(s.bucket(ALPHA.slug), GRAND, lineageRun(GRAND, { root: ROOT, parent: MISSING, decision: "accepted" }));

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.deepEqual(
      { sup: runOf(snap, ROOT).supersededByRunId, und: runOf(snap, ROOT).supersessionUndeterminable },
      { sup: null, und: true },
      "父转录缺失：不能把「父没被取代」当结论缓存（修复前 derived:true → und:false）",
    );
  } finally {
    s.cleanup();
  }
});

test("谱系时间边界（F2）：同一毫秒的坏转录不能被排除——根按无法判定", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const ROOT = "run_20261110000000000same01";
    const CHILD = "run_20261110010000000same02";
    const BLIND = "run_20261110000000000same03"; // 与 ROOT 同一毫秒
    const put = (runId, o) => s.write(s.bucket(ALPHA.slug), runId, lineageRun(runId, o));
    put(ROOT);
    put(CHILD, { root: ROOT, parent: ROOT, decision: "accepted" });
    const blindFile = s.write(s.bucket(ALPHA.slug), BLIND, []);
    writeFileSync(blindFile, "{\"seq\":1,\"type\":\n", "utf8");

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.deepEqual(
      { sup: runOf(snap, ROOT).supersededByRunId, und: runOf(snap, ROOT).supersessionUndeterminable },
      { sup: null, und: true },
      "同一毫秒的坏转录仍可能是这个根的成员（相等算「可能」）",
    );
  } finally {
    s.cleanup();
  }
});

test("谱系时间边界（F2）：坏转录比根早不到 24 小时也算可能；超出容差才不影响", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const ROOT_TOL = "run_20261115120000000tol001";
    const CHILD_TOL = "run_20261115130000000tol002";
    const BLIND_TOL = "run_20261115000000000tol003"; // 比 ROOT_TOL 早 12 小时（容差内）
    const ROOT_FAR = "run_20261120000000000far001";
    const CHILD_FAR = "run_20261120010000000far002";
    const BLIND_FAR = "run_20261110000000000far003"; // 比 ROOT_FAR 早 10 天（容差外）
    const put = (runId, o) => s.write(s.bucket(ALPHA.slug), runId, lineageRun(runId, o));
    put(ROOT_TOL);
    put(CHILD_TOL, { root: ROOT_TOL, parent: ROOT_TOL, decision: "accepted" });
    put(ROOT_FAR);
    put(CHILD_FAR, { root: ROOT_FAR, parent: ROOT_FAR, decision: "accepted" });
    for (const blind of [BLIND_TOL, BLIND_FAR]) {
      const file = s.write(s.bucket(ALPHA.slug), blind, []);
      writeFileSync(file, "{\"seq\":1,\"type\":\n", "utf8");
    }

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.deepEqual(
      { sup: runOf(snap, ROOT_TOL).supersededByRunId, und: runOf(snap, ROOT_TOL).supersessionUndeterminable },
      { sup: null, und: true },
      "坏转录比根早 12 小时（时钟回拨容差内）→ 根按无法判定",
    );
    assert.deepEqual(
      { sup: runOf(snap, ROOT_FAR).supersededByRunId, und: runOf(snap, ROOT_FAR).supersessionUndeterminable },
      { sup: CHILD_FAR, und: false },
      "坏转录比根早 10 天（容差外）→ 根照常推导",
    );
  } finally {
    s.cleanup();
  }
});

test("谱系时间边界（F2）：坏转录恰好比根早 24 小时也算可能（三处容差边界一致）", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const ROOT = "run_20261115120000000edge01";
    const CHILD = "run_20261115130000000edge02";
    const BLIND = "run_20261114120000000edge03"; // 恰好比 ROOT 早 24 小时
    const put = (runId, o) => s.write(s.bucket(ALPHA.slug), runId, lineageRun(runId, o));
    put(ROOT);
    put(CHILD, { root: ROOT, parent: ROOT, decision: "accepted" });
    const blindFile = s.write(s.bucket(ALPHA.slug), BLIND, []);
    writeFileSync(blindFile, "{\"seq\":1,\"type\":\n", "utf8");

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.deepEqual(
      { sup: runOf(snap, ROOT).supersededByRunId, und: runOf(snap, ROOT).supersessionUndeterminable },
      { sup: null, und: true },
      "恰好等于容差（不是小于）也算「可能」→ 根按无法判定",
    );
  } finally {
    s.cleanup();
  }
});

test("谱系时间边界（F2）：归档文件在「最老待派生根 − 24h 容差」内仍是候选（时钟回拨）", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const ROOT = "run_20261102120000000arc01";
    const CHILD = "run_20261101130000000arc02"; // 比根早 23 小时（容差内）
    s.write(s.bucket(ALPHA.slug), ROOT, lineageRun(ROOT));
    const monthDir = join(s.base, "runs-archive", "2026-11");
    mkdirSync(monthDir, { recursive: true });
    writeFileSync(
      join(monthDir, `${CHILD}.jsonl`),
      jsonl(lineageRun(CHILD, { root: ROOT, parent: ROOT, decision: "accepted" })),
      "utf8",
    );

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.deepEqual(
      { sup: runOf(snap, ROOT).supersededByRunId, und: runOf(snap, ROOT).supersessionUndeterminable },
      { sup: CHILD, und: false },
      "早 23 小时的归档子运行仍在候选范围内 → 被取代（修复前按 runId 早于根被排除）",
    );
  } finally {
    s.cleanup();
  }
});

test("谱系：同一转录里声明了互相矛盾的谱系根 → 根为 null 并标明，不推导；读不到的运行谱系各项为 null", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const clash = builder("run_k_a");
    clash.clock(T0).add("run.background_submitted", {
      background: true, cwd: PRIVATE_ROOT, deliveryRequested: true, project: projectFact(ALPHA),
      continuation: true, parentRunId: "run_k_root", rootRunId: "run_k_root",
    });
    clash.add("run.state_change", { from: null, to: "pending", reason: "background_spawned" });
    clash.clock(T0 + 1500).add("run.session_reuse", { mode: "run_lineage", turn: "resume", rootRunId: "run_k_other" });
    working(clash, { at: T0 + 3000 });
    terminal(clash, { at: T0 + 5000 });
    created(clash, T0 + 6000, "run_k_a");
    outcome(clash, T0 + 7000, "run_k_a", "passed");
    s.write(s.bucket(ALPHA.slug), "run_k_a", clash.events);
    // 一个先读得出、后来读不出的普通运行（从没读得出过的转录会让全部谱系不推导，那是另一条用例）。
    const gone = s.write(s.bucket(ALPHA.slug), "run_k_gone", completedEvents("run_k_gone"));
    s.write(s.bucket(ALPHA.slug), "run_k_decided", lineageRun("run_k_decided", { decision: "accepted" }));

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    writeFileSync(gone, "{\"seq\":1,\"type\":\n", "utf8");
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    const clashRun = runOf(snap, "run_k_a");
    assert.equal(clashRun.lineageRootRunId, null, "声明根矛盾：不选其中一个");
    assert.equal(clashRun.lineageRootConflict, true, "并标明是矛盾");
    assert.equal(clashRun.supersededByRunId, null);
    assert.equal(clashRun.supersessionUndeterminable, false, "矛盾是本转录自己的确定事实，不是无法判定");
    assert.equal(clashRun.legalDecision, null);
    assert.equal(runOf(snap, "run_k_decided").legalDecision, "accepted", "别的运行的谱系事实不受影响");

    const bad = runOf(snap, "run_k_gone");
    assert.equal(bad.availability, "unreadable");
    for (const key of [
      "delivery", "failure", "capacity", "lineageRootRunId", "lineageRootConflict", "supersessionUndeterminable", "legalDecision",
      "supersededByRunId",
    ]) {
      assert.equal(bad[key], null, `读不到的运行：${key} 为 null（不当作"没有"）`);
    }
  } finally {
    s.cleanup();
  }
});

// ===== 4b. 第 244 批：关线之后旧轮次不再冒出"等主控"（从转录事件出发） =====

/**
 * 现场里的一轮：派发头（续修时带根与父）→ 起跑 → 终态；交付轮次补 created / passed，
 * 被收下的那一轮补 accepted。事件形状与上面的 lineageRun 一致（session_reuse
 * turn:first / resume），只是收口与裁决的时刻由调用方定。
 */
function lineageRound(runId, { project = ALPHA, root = null, parent = null, at, decideAt = null }) {
  const b = builder(runId);
  head(b, {
    at,
    deliveryRequested: true,
    project,
    continuation: root === null ? null : { parentRunId: parent, rootRunId: root },
  });
  working(b, { at: at + 3000 });
  b.clock(at + 3500).add("run.session_reuse", { mode: "run_lineage", turn: root === null ? "first" : "resume", rootRunId: root ?? runId });
  terminal(b, { at: at + 5000 });
  created(b, at + 6000, runId);
  outcome(b, at + 7000, runId, "passed");
  if (decideAt !== null) decide(b, decideAt, runId, "accepted", "passed");
  return b;
}

/** 现场里的空 diff 那一轮：续修头 + 失败终态 + 绑定本 runId 的打包失败（没有交付提交）。 */
function emptyDiffRound(runId, { project = ALPHA, root, parent, at }) {
  const b = builder(runId);
  head(b, { at, deliveryRequested: true, project, continuation: { parentRunId: parent, rootRunId: root } });
  working(b, { at: at + 3000 });
  b.clock(at + 3500).add("run.session_reuse", { mode: "run_lineage", turn: "resume", rootRunId: root });
  terminal(b, { at: at + 5000, state: "failed", error: "no changes" });
  b.clock(at + 6000).add("run.delivery_failed", { deliveryCode: "empty_diff" });
  return b;
}

test("第 244 批（从转录事件出发）：根 → 续修各轮 → 一轮被收下 → 下一轮 empty_diff 失败 → 根转录 run.lineage_closed 后，旧轮次的 awaiting_decision 与那一轮的 failed 全部按 lineage_closed 了结；谱系没关的对照仍按 superseded", async () => {
  const s = makeStore();
  try {
    const HOUR_MS = 60 * 60 * 1000;
    // 仓库预检只看 <key>/.git；分支集合与祖先判定走注入缝（那不是本用例的对象）。
    const repo = join(s.base, "repo-lineage-close");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const alpha = { ...ALPHA, key: repo };
    s.writeProject(alpha);
    const put = (runId, events) => s.write(s.bucket(alpha.slug), runId, events);

    const ROOT = "run_lc_root";
    const OLD = ["run_lc_r2", "run_lc_r3"];
    const ACC = "run_lc_acc";
    const BAD = "run_lc_bad";
    const ROOT_OPEN = "run_lo_root";
    const CHILD_OPEN = "run_lo_child";
    const CLOSED_AT = T0 + 30 * 60 * 1000; // NOW 前 1.5 小时：在 24 小时窗口内
    const DECIDED_AT = T0 - HOUR_MS; // 被收下的那一轮：NOW 前 2 小时

    // 现场那条线：根 → 两轮续修（都还在等裁决）→ 一轮被收下 → 下一轮空 diff 失败。
    const root = lineageRound(ROOT, { project: alpha, at: T0 - 6 * HOUR_MS });
    root.clock(CLOSED_AT).add("run.lineage_closed", { rootRunId: ROOT, reason: "lead closed", reasonSha256: "b".repeat(64) });
    put(ROOT, root.events);
    put(OLD[0], lineageRound(OLD[0], { project: alpha, root: ROOT, parent: ROOT, at: T0 - 5 * HOUR_MS }).events);
    put(OLD[1], lineageRound(OLD[1], { project: alpha, root: ROOT, parent: OLD[0], at: T0 - 4.5 * HOUR_MS }).events);
    put(ACC, lineageRound(ACC, { project: alpha, root: ROOT, parent: OLD[1], at: T0 - 4 * HOUR_MS, decideAt: DECIDED_AT }).events);
    put(BAD, emptyDiffRound(BAD, { project: alpha, root: ROOT, parent: ACC, at: T0 - HOUR_MS }).events);
    // 对照：同形一条线，但没关线——被收下的后代照旧把祖先标成被取代。
    put(ROOT_OPEN, lineageRound(ROOT_OPEN, { project: alpha, at: T0 - 6 * HOUR_MS }).events);
    put(CHILD_OPEN, lineageRound(CHILD_OPEN, { project: alpha, root: ROOT_OPEN, parent: ROOT_OPEN, at: T0 - 4 * HOUR_MS, decideAt: T0 - 2 * HOUR_MS }).events);

    // 分支观测走注入缝：这几轮的 wao/<runId> 都在（交付类事项的前提），祖先判定一律"不是祖先"。
    const waoRefs = [ROOT, ...OLD, ACC, ROOT_OPEN, CHILD_OPEN].map((id) => `refs/heads/wao/${id}`).join("\n");
    const MAIN = "a".repeat(40);
    const execGit = (args) => {
      if (args[0] === "for-each-ref" && args.includes("refs/heads/wao/")) return waoRefs;
      if (args[0] === "for-each-ref") return `refs/heads/main\u0000${MAIN}\u0000\n`;
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") throw Object.assign(new Error("not an ancestor"), { code: 1 });
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    };
    const { io } = countingIo({ execGit });
    const model = createOwnerReadModel({ runDir: s.runDir, io, nowFn: () => NOW });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });

    // —— 夹具前提（谱系关闭本身的事实）——
    const isoClosed = iso(CLOSED_AT);
    assert.equal(runOf(snap, ROOT).lineageClosedAt, isoClosed, "根自己的转录里有那条关线事件");
    for (const runId of [...OLD, ACC, BAD]) {
      assert.equal(runOf(snap, runId).lineageClosedAt, isoClosed, `${runId} 从根转录取到关线时刻`);
    }
    assert.equal(runOf(snap, ROOT).supersededByRunId, null, "关线后不再派生'被取代'（lineageSupersession 条件 4，未动）");
    assert.equal(runOf(snap, ROOT_OPEN).supersededByRunId, CHILD_OPEN, "对照：谱系没关时照旧派生'被取代'");
    assert.deepEqual(runOf(snap, BAD).failure, { category: "delivery_packaging_failed", code: "empty_diff" }, "夹具前提：现场里的 empty_diff 失败");

    // —— 事项推导：关线后这条线不再有任何未了结事项；旧轮次按 lineage_closed 了结 ——
    const attention = deriveOwnerAttention(snap, { now: NOW });
    const lineageRunIds = new Set([ROOT, ...OLD, ACC, BAD]);
    const pending = [...attention.decide, ...attention.anomalies]
      .filter((item) => item.runIds.some((runId) => lineageRunIds.has(runId)));
    assert.deepEqual(pending, [], "关线后这条线没有任何未了结事项（第 244 批的现场：旧轮次全变回 open）");
    assert.deepEqual(attention.counts.decide, { open: 0, unknown: 0 }, "等主控件数为 0");

    const resolved = new Map(attention.resolved.map((item) => [item.id, item]));
    for (const runId of [ROOT, ...OLD]) {
      const item = resolved.get(`awaiting_decision:${runId}`);
      assert.ok(item, `${runId} 的 awaiting_decision 应已了结`);
      assert.equal(item.state, "resolved");
      assert.equal(item.resolution, "lineage_closed");
      assert.equal(item.resolvedAt, isoClosed);
      assert.deepEqual(item.evidence.at(-1), { runId: ROOT, at: isoClosed, seq: null }, "证据是根转录里的那条关线事件");
    }
    const failed = resolved.get(`failed:${BAD}`);
    assert.ok(failed, "empty_diff 那一轮的 failed 也应了结");
    assert.equal(failed.state, "resolved");
    assert.equal(failed.resolution, "lineage_closed");
    assert.equal(failed.resolvedAt, isoClosed);
    // 已有的了结方式照旧优先：被收下的那一轮仍然是 decided。
    assert.equal(resolved.get(`awaiting_decision:${ACC}`)?.resolution, "decided", "已有的了结方式（裁决）照旧优先");

    // —— 对照：谱系没关时行为不变（旧轮次照旧按 superseded 了结）——
    const openRoot = resolved.get(`awaiting_decision:${ROOT_OPEN}`);
    assert.ok(openRoot, "对照：谱系没关时旧轮次的等待事项照旧出现在已了结栏");
    assert.equal(openRoot.resolution, "superseded");
    assert.equal(openRoot.resolvedAt, iso(T0 - 2 * HOUR_MS), "superseded 取取代者的裁决时间");
  } finally {
    s.cleanup();
  }
});

test("第 244 批续修（从转录事件出发）：关线之后才开的一轮不按 lineage_closed 了结——快照仍贴着根上的关线时间，但它的等待事项照常待主控；关线前的轮次照旧了结", async () => {
  const s = makeStore();
  try {
    const HOUR_MS = 60 * 60 * 1000;
    const repo = join(s.base, "repo-lineage-close-after");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const alpha = { ...ALPHA, key: repo };
    s.writeProject(alpha);
    const put = (runId, events) => s.write(s.bucket(alpha.slug), runId, events);

    const ROOT = "run_ca_root";
    const OLD = "run_ca_old";
    const LATE = "run_ca_late";
    // 关线在 NOW 前 14 小时；关线 10 小时后才开的一轮（NOW 前 4 小时，极短窗口里挤进来的那种）。
    const CLOSED_AT = T0 - 12 * HOUR_MS;
    const LATE_AT = CLOSED_AT + 10 * HOUR_MS;
    const root = lineageRound(ROOT, { project: alpha, at: T0 - 18 * HOUR_MS });
    root.clock(CLOSED_AT).add("run.lineage_closed", { rootRunId: ROOT, reason: "lead closed", reasonSha256: "b".repeat(64) });
    put(ROOT, root.events);
    // 关线前就开的一轮：交付在关线前近 3 小时就收口。
    put(OLD, lineageRound(OLD, { project: alpha, root: ROOT, parent: ROOT, at: T0 - 15 * HOUR_MS }).events);
    // 关线之后才开的一轮：读模型仍把根上的关线时间原样贴给它。
    put(LATE, lineageRound(LATE, { project: alpha, root: ROOT, parent: OLD, at: LATE_AT }).events);

    const waoRefs = [ROOT, OLD, LATE].map((id) => `refs/heads/wao/${id}`).join("\n");
    const MAIN = "a".repeat(40);
    const execGit = (args) => {
      if (args[0] === "for-each-ref" && args.includes("refs/heads/wao/")) return waoRefs;
      if (args[0] === "for-each-ref") return `refs/heads/main\u0000${MAIN}\u0000\n`;
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") throw Object.assign(new Error("not an ancestor"), { code: 1 });
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    };
    const { io } = countingIo({ execGit });
    const model = createOwnerReadModel({ runDir: s.runDir, io, nowFn: () => NOW });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });

    // 夹具前提：快照确实把根上的关线时间贴给了关线之后才开的那一轮，且它的开始时间在关线之后。
    const isoClosed = iso(CLOSED_AT);
    assert.equal(runOf(snap, LATE).lineageClosedAt, isoClosed, "读模型不区分开线先后，照贴关线时间");
    assert.equal(runOf(snap, LATE).startedAt, iso(LATE_AT + 1000), "这一轮是关线之后才开始的（run.started 在派发头后 1 秒）");

    const attention = deriveOwnerAttention(snap, { now: NOW });
    const pending = [...attention.decide, ...attention.anomalies];
    assert.deepEqual(pending.map((item) => [item.id, item.state]), [["awaiting_decision:run_ca_late", "open"]],
      "关线之后才开的一轮：等待事项照常在待处理栏，不被当成已关线了结");
    const resolved = new Map(attention.resolved.map((item) => [item.id, item]));
    assert.equal(resolved.get(`awaiting_decision:${LATE}`), undefined, "不了结，也不进已了结栏");
    for (const runId of [ROOT, OLD]) {
      const item = resolved.get(`awaiting_decision:${runId}`);
      assert.ok(item, `${runId} 是关线前就有的轮次：照旧了结`);
      assert.equal(item.resolution, "lineage_closed");
      assert.equal(item.resolvedAt, isoClosed);
    }
  } finally {
    s.cleanup();
  }
});

// ===== 5. 分支 =====

function git(args, cwd) {
  return String(execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true })).trim();
}

/** 一次性 Git 仓库（os.tmpdir() 下）：一个提交，调用方按需建分支。 */
function makeRepo() {
  return makeRepoIn(mkdtempSync(join(tmpdir(), "wao-owner-read-model-facts-repo-")));
}

/** 在指定目录建一个一次性 Git 仓库（父目录名可以含 `;` 等特殊字符）。 */
function makeRepoIn(dir) {
  mkdirSync(dir, { recursive: true });
  git(["init", "-b", "main"], dir);
  git(["config", "user.email", "t@t.com"], dir);
  git(["config", "user.name", "T"], dir);
  writeFileSync(join(dir, "README.md"), "base\n", "utf8");
  git(["add", "-A"], dir);
  git(["commit", "-m", "base"], dir);
  return dir;
}

test("listRunBranchRunIds：只认 wao/run_ 前缀 + 合法 runId；保持新到旧、不截断；git 失败原样抛出", async () => {
  // 完整 refname（%(refname)）：同名 tag 存在时 short 名会退化/歧义，完整名不受影响。
  const canned = [
    "refs/heads/wao/run_b",
    "refs/heads/wao/run_a",
    "refs/heads/wao/feature", // 不是运行分支
    "refs/heads/wao/run_bad name", // runId 不合法
    "refs/heads/main",
    "refs/heads/wao/run_c",
    "refs/tags/wao/run_tagonly", // 同名 tag 的引用不在 refs/heads 下：不算分支
    "",
  ].join("\r\n");
  const seen = [];
  const runIds = await listRunBranchRunIds((args, cwd) => {
    seen.push({ args, cwd });
    return canned;
  }, "D:/fake/repo");
  assert.deepEqual(runIds, ["run_b", "run_a", "run_c"], "按输出顺序（新到旧），不认别的分支");
  assert.deepEqual(seen, [{
    args: ["for-each-ref", "--sort=-committerdate", "--format=%(refname)", "refs/heads/wao/"],
    cwd: "D:/fake/repo",
  }], "枚举命令与工作目录原样交给执行缝；用完整 refname，不用 short 名");
  // 60 条分支全给（与 leadOpenItems 一样全量）；同步与异步执行器都能用。
  const many = Array.from({ length: 60 }, (_, i) => `refs/heads/wao/run_${i}`).join("\n");
  assert.equal((await listRunBranchRunIds(() => many, "D:/fake/repo")).length, 60, "不截断（同步执行器）");
  assert.equal((await listRunBranchRunIds(async () => many, "D:/fake/repo")).length, 60, "不截断（异步执行器）");
  await assert.rejects(
    () => listRunBranchRunIds(() => { throw new Error("git failed"); }, "D:/fake/repo"),
    /git failed/,
    "失败原样抛出，由调用方处置",
  );
  await assert.rejects(
    () => listRunBranchRunIds(async () => { throw new Error("git failed async"); }, "D:/fake/repo"),
    /git failed async/,
  );
});

test("listRunBranchRunIds：同名 tag 在场时真实仓库里的分支仍然认得出来（%(refname:short) 会退化成 heads/…）", async () => {
  const repo = makeRepo();
  try {
    git(["branch", "wao/run_tagdup"], repo);
    git(["tag", "wao/run_tagdup"], repo); // 同名 tag
    const runIds = await listRunBranchRunIds(execGitReadOnly, repo);
    assert.ok(runIds.includes("run_tagdup"), `同名 tag 不得把存在的分支顶掉：${JSON.stringify(runIds)}`);
  } finally {
    rmrfRetry(repo);
  }
});

test("execGitReadOnly：真实 git 上只读枚举 wao/ 下的分支；等待上限是有界的正整数", async () => {
  const repo = makeRepo();
  try {
    git(["branch", "wao/run_a"], repo);
    git(["branch", "wao/feature"], repo);
    const out = await execGitReadOnly(["for-each-ref", "--format=%(refname)", "refs/heads/wao/"], repo);
    assert.deepEqual(out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).sort(), [
      "refs/heads/wao/feature", "refs/heads/wao/run_a",
    ]);
    assert.ok(!out.includes("main"), "只枚举 refs/heads/wao/");
    assert.ok(Number.isInteger(RUN_BRANCH_GIT_TIMEOUT_MS) && RUN_BRANCH_GIT_TIMEOUT_MS > 0);
    assert.equal(RUN_BRANCH_GIT_TIMEOUT_MS, 10_000);
    assert.equal(OWNER_BRANCH_REFRESH_MS, 30_000, "分支节流窗口导出且值固定");
  } finally {
    rmrfRetry(repo);
  }
});

test("execGitReadOnly：仓库的子目录作 key 时只认 key 自己——祖先仓库不被发现，项目如实 unknown", async () => {
  const s = makeStore();
  const repo = makeRepo();
  try {
    // 祖先仓库里有 wao/run_anc：没有 GIT_CEILING_DIRECTORIES 时 git 会向上发现它。
    git(["branch", "wao/run_anc"], repo);
    const subKey = join(repo, "nested-project");
    mkdirSync(subKey, { recursive: true });
    const alpha = { ...ALPHA, key: subKey };
    s.writeProject(alpha);
    const b = deliveryRun("run_br_anc");
    created(b, T0 + 6000, "run_br_anc");
    outcome(b, T0 + 7000, "run_br_anc", "passed");
    s.write(s.bucket(alpha.slug), "run_br_anc", b.events);

    // 直接调用：子目录不是仓库 → 拒绝，而不是报祖先仓库的分支。
    await assert.rejects(() => execGitReadOnly(["for-each-ref", "refs/heads/"], subKey), /git/i);

    const { io, gits } = countingIo();
    const model = createOwnerReadModel({ runDir: s.runDir, io, nowFn: () => NOW });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.equal(gits.length, 0, "没有 <key>/.git：不调 git（F3 的仓库预检）");
    assert.equal(projectOf(snap, alpha.slug).repo, "unknown", "祖先仓库的分支集不得冒充这个 key 的观测");
    assert.deepEqual(projectOf(snap, alpha.slug), {
      slug: alpha.slug, name: alpha.name, repo: "unknown", branchesObservedAt: null, consultRecords: "available",
    });
    assert.equal(runOf(snap, "run_br_anc").delivery.branchPresent, null, "没有可用观测 → null（不当作不在）");
  } finally {
    s.cleanup();
    rmrfRetry(repo);
  }
});

test("分支：真实临时仓库里 wao/run_* 分支还在 → branchPresent true；已清理 → false；只枚举有交付运行的项目", async () => {
  const s = makeStore();
  const repo = makeRepo();
  try {
    const alpha = { ...ALPHA, key: repo };
    s.writeProject(alpha);
    s.writeProject(BETA);
    const put = (runId, events) => s.write(s.bucket(alpha.slug), runId, events);
    const delivered = (runId) => {
      const b = deliveryRun(runId);
      created(b, T0 + 6000, runId);
      outcome(b, T0 + 7000, runId, "passed");
      return b.events;
    };
    put("run_br_keep", delivered("run_br_keep"));
    put("run_br_gone", delivered("run_br_gone"));
    put("run_br_nodelivery", completedEvents("run_br_nodelivery", { project: alpha }));
    // beta 也有请求了交付的运行，但它的仓库根不存在：不会去枚举。
    s.write(s.bucket(BETA.slug), "run_br_beta", delivered("run_br_beta").map((e) => ({
      ...e, project: e.type === "run.background_submitted" ? projectFact(BETA) : undefined,
    })));
    git(["branch", "wao/run_br_keep"], repo);
    git(["branch", "wao/feature"], repo);

    const { io, gits } = countingIo();
    const model = createOwnerReadModel({ runDir: s.runDir, io, nowFn: () => NOW });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.equal(runOf(snap, "run_br_keep").delivery.branchPresent, true);
    assert.equal(runOf(snap, "run_br_gone").delivery.branchPresent, false, "分支已清理 → false");
    assert.equal(runOf(snap, "run_br_nodelivery").delivery, null, "没请求交付的运行没有交付对象");
    assert.equal(runOf(snap, "run_br_beta").delivery.branchPresent, null, "仓库不存在 → null（不当作不在）");
    assert.deepEqual(projectOf(snap, alpha.slug), {
      slug: alpha.slug, name: alpha.name, repo: "available", branchesObservedAt: iso(NOW), consultRecords: "available",
    }, "快照里的项目条目不带 key");
    assert.deepEqual(projectOf(snap, BETA.slug), {
      slug: BETA.slug, name: BETA.name, repo: "unknown", branchesObservedAt: null, consultRecords: "available",
    });
    // 第 238b 批：分支枚举一条（同步），祖先判定在后台另起（本地分支头 for-each-ref + merge-base）；
    // 不论哪一段，都只问 alpha 这一个仓库。
    assert.equal(waoEnumerations(gits), 1, "只枚举了 alpha 一个项目");
    assert.ok(gits.every((call) => call.cwd === repo), "只问 alpha 这一个仓库");
    assert.ok(!JSON.stringify(snap).includes(repo), "仓库根不进快照");
  } finally {
    s.cleanup();
    rmrfRetry(repo);
  }
});

test("分支：项目仓库根不存在 → unknown / 未观测，branchPresent 为 null（不当作不在），也不调 git", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA); // key 是磁盘上不存在的路径
    const b = deliveryRun("run_br_miss");
    created(b, T0 + 6000, "run_br_miss");
    outcome(b, T0 + 7000, "run_br_miss", "passed");
    s.write(s.bucket(ALPHA.slug), "run_br_miss", b.events);
    const { io, gits } = countingIo();
    const model = createOwnerReadModel({ runDir: s.runDir, io });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.equal(runOf(snap, "run_br_miss").delivery.branchPresent, null);
    assert.equal(projectOf(snap, ALPHA.slug).repo, "unknown");
    assert.equal(projectOf(snap, ALPHA.slug).branchesObservedAt, null, "没有可观测的仓库：不记观测时刻");
    assert.equal(gits.length, 0);
  } finally {
    s.cleanup();
  }
});

test("分支：仓库目录在但 git 失败 → 记 unknown、branchPresent 为 null，不拿上次的结果冒充这一轮", async () => {
  const s = makeStore();
  const repo = makeRepo();
  try {
    const alpha = { ...ALPHA, key: repo };
    s.writeProject(alpha);
    const b = deliveryRun("run_br_fail");
    created(b, T0 + 6000, "run_br_fail");
    outcome(b, T0 + 7000, "run_br_fail", "passed");
    s.write(s.bucket(alpha.slug), "run_br_fail", b.events);
    git(["branch", "wao/run_br_fail"], repo);

    let fail = false;
    const { io, gits } = countingIo({
      execGit: (args, cwd) => {
        gits.push({ args, cwd });
        if (fail) throw new Error("fatal: not a git repository (stub)");
        return execGitReadOnly(args, cwd);
      },
    });
    let clock = NOW;
    const model = createOwnerReadModel({ runDir: s.runDir, io, nowFn: () => clock });
    await model.refresh();
    // 第 240f 批续：后台祖先判定是刻意不等 refresh 的（refresh 先出快照）。先等这一次作业**出结果**
    // （快照里的 delivery.branches 出现），再数调用。不能按"10 毫秒内调用数不变"这种采样口径数：
    // 机器忙时旧作业的 merge-base 会晚到，落到下面的窗口刷新里，被误算成"窗口内又调了 git"。
    assert.equal(
      await waitUntilFacts(() => runOf(model.snapshot({ now: clock }), "run_br_fail").delivery.branches !== null),
      true,
      "夹具前提：后台祖先判定已落定（此前不做任何计数）",
    );
    assert.equal(runOf(model.snapshot({ now: clock }), "run_br_fail").delivery.branchPresent, true, "夹具前提：先有一次成功的观测");

    // 窗口之内不重新观测：沿用窗口内的结果（数全部 git 调用：分支枚举与后台祖先判定都不重查）。
    fail = true;
    const callsAfterFirst = gits.length;
    clock = NOW + 10_000;
    await model.refresh();
    assert.equal(gits.length, callsAfterFirst, "30 秒内不再调 git");
    assert.equal(runOf(model.snapshot({ now: clock }), "run_br_fail").delivery.branchPresent, true);

    // 窗口到了：重新观测失败 → 如实 unknown，不沿用上次成功的集合。
    clock = NOW + OWNER_BRANCH_REFRESH_MS;
    await model.refresh();
    await settleGitCalls(gits);
    assert.ok(waoEnumerations(gits) > 0, "窗口到了：重新观测");
    const callsAfterSecond = gits.length;
    const snap = model.snapshot({ now: clock });
    assert.equal(runOf(snap, "run_br_fail").delivery.branchPresent, null, "git 失败 → unknown（不是 true，也不是 false）");
    assert.deepEqual(projectOf(snap, alpha.slug), {
      slug: alpha.slug, name: alpha.name, repo: "unknown", branchesObservedAt: iso(NOW + OWNER_BRANCH_REFRESH_MS),
      consultRecords: "available",
    }, "记下这次观测的时刻");

    // 仓库目录整个没了：窗口到了之后重新观测——没有可观测的仓库，不记观测时刻，也不调 git。
    clock = NOW + 2 * OWNER_BRANCH_REFRESH_MS;
    rmrfRetry(repo);
    await model.refresh();
    await settleGitCalls(gits);
    assert.deepEqual(projectOf(model.snapshot({ now: clock }), alpha.slug), {
      slug: alpha.slug, name: alpha.name, repo: "unknown", branchesObservedAt: null, consultRecords: "available",
    });
    assert.equal(gits.length, callsAfterSecond, "没有可观测的仓库：不枚举分支、不调 git");
  } finally {
    s.cleanup();
    rmrfRetry(repo);
  }
});

test("分支：同一 slug 的 key 在 30 秒窗口内改指另一个仓库 → 当作没观测过，立刻重新观测", async () => {
  const s = makeStore();
  const repoA = makeRepo();
  const repoB = makeRepo();
  try {
    s.writeProject({ ...ALPHA, key: repoA });
    const b = deliveryRun("run_br_move");
    created(b, T0 + 6000, "run_br_move");
    outcome(b, T0 + 7000, "run_br_move", "passed");
    s.write(s.bucket(ALPHA.slug), "run_br_move", b.events);
    git(["branch", "wao/run_br_move"], repoA);

    let clock = NOW;
    const model = createOwnerReadModel({ runDir: s.runDir, nowFn: () => clock });
    await model.refresh();
    assert.equal(runOf(model.snapshot({ now: clock }), "run_br_move").delivery.branchPresent, true, "夹具前提");

    // 窗口内把 key 改指 repoB（没有这个分支）：旧仓库的观测不能沿用。
    s.writeProject({ ...ALPHA, key: repoB });
    clock = NOW + 1000;
    await model.refresh();
    const snap = model.snapshot({ now: clock });
    assert.equal(runOf(snap, "run_br_move").delivery.branchPresent, false, "key 变了：不能沿用旧仓库的分支集合");
    assert.equal(projectOf(snap, ALPHA.slug).branchesObservedAt, iso(NOW + 1000), "key 变了立刻重新观测，不等 30 秒窗口");
  } finally {
    s.cleanup();
    rmrfRetry(repoA);
    rmrfRetry(repoB);
  }
});

test("分支（F3）：父目录名含 ; 的子目录作 key、指向仓库子目录的 junction → unknown，且不调 git", async (t) => {
  const s = makeStore();
  // 父目录名里带 `;`：Windows 的 GIT_CEILING_DIRECTORIES 用 `;` 分隔，这个路径会被切错；
  // 现在的 <key>/.git 预检在调用 git 之前就否掉，不依赖那层环境变量。
  const base = mkdtempSync(join(tmpdir(), "wao-f3-semi;parent-"));
  const junctionKey = join(base, "junction-key");
  try {
    const repo = makeRepoIn(join(base, "repo"));
    git(["branch", "wao/run_f3semi"], repo);
    const subKey = join(repo, "sub-project");
    mkdirSync(subKey, { recursive: true });
    s.writeProject({ ...ALPHA, key: subKey });
    const b = deliveryRun("run_f3_semi");
    created(b, T0 + 6000, "run_f3_semi");
    outcome(b, T0 + 7000, "run_f3_semi", "passed");
    s.write(s.bucket(ALPHA.slug), "run_f3_semi", b.events);

    // 指向仓库子目录的 junction（Windows）：key 自己不是仓库。
    if (process.platform !== "win32") {
      t.skip("junction 只在 Windows 上可建，非 Windows 跳过 junction 部分");
    } else {
      symlinkSync(subKey, junctionKey, "junction");
      const beta = { ...BETA, slug: "beta-22222222", key: junctionKey };
      s.writeProject(beta);
      const jb = deliveryRun("run_f3_junc");
      created(jb, T0 + 6000, "run_f3_junc");
      outcome(jb, T0 + 7000, "run_f3_junc", "passed");
      s.write(s.bucket(beta.slug), "run_f3_junc", jb.events.map((e) => ({
        ...e, project: e.type === "run.background_submitted" ? projectFact(beta) : undefined,
      })));
    }

    const { io, gits } = countingIo();
    const model = createOwnerReadModel({ runDir: s.runDir, io, nowFn: () => NOW });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.equal(gits.length, 0, "没有 <key>/.git：一律不调 git");
    assert.deepEqual(projectOf(snap, ALPHA.slug), {
      slug: ALPHA.slug, name: ALPHA.name, repo: "unknown", branchesObservedAt: null, consultRecords: "available",
    }, "父目录含 ; 的仓库子目录 → unknown");
    assert.equal(runOf(snap, "run_f3_semi").delivery.branchPresent, null);
    if (process.platform === "win32") {
      assert.deepEqual(projectOf(snap, "beta-22222222"), {
        slug: "beta-22222222", name: BETA.name, repo: "unknown", branchesObservedAt: null, consultRecords: "available",
      }, "指向仓库子目录的 junction → unknown");
      assert.equal(runOf(snap, "run_f3_junc").delivery.branchPresent, null);
    }
  } finally {
    s.cleanup();
    // junction 先单独删（只删链接，不进目标），再删临时树。
    try { rmSync(junctionKey, { force: true }); } catch { /* 不存在/已删 */ }
    rmrfRetry(base);
  }
});

test("分支（F4）：最后一个交付运行移走、同时 slug 改指新 key → 旧观测丢掉（repo unknown、无观测时刻）", async () => {
  const s = makeStore();
  const repoA = makeRepo();
  const repoB = makeRepo();
  try {
    s.writeProject({ ...ALPHA, key: repoA });
    const b = deliveryRun("run_br_f4");
    created(b, T0 + 6000, "run_br_f4");
    outcome(b, T0 + 7000, "run_br_f4", "passed");
    const runFile = s.write(s.bucket(ALPHA.slug), "run_br_f4", b.events);
    git(["branch", "wao/run_br_f4"], repoA);

    const model = createOwnerReadModel({ runDir: s.runDir, nowFn: () => NOW });
    await model.refresh();
    let snap = model.snapshot({ now: NOW });
    assert.equal(projectOf(snap, ALPHA.slug).repo, "available", "夹具前提：观测到了旧仓库");
    assert.equal(projectOf(snap, ALPHA.slug).branchesObservedAt, iso(NOW));
    assert.equal(runOf(snap, "run_br_f4").delivery.branchPresent, true);

    // 最后一个交付运行移走（删转录），同时项目改指另一个仓库：旧观测必须丢掉。
    rmSync(runFile);
    s.writeProject({ ...ALPHA, key: repoB });
    await model.refresh();
    snap = model.snapshot({ now: NOW });
    assert.equal(snap.runs.some((run) => run.runId === "run_br_f4"), false, "运行已移走");
    assert.deepEqual(projectOf(snap, ALPHA.slug), {
      slug: ALPHA.slug, name: ALPHA.name, repo: "unknown", branchesObservedAt: null, consultRecords: "available",
    }, "不再有交付运行且 key 变了 → 旧观测作废（修复前会一直报 available + 旧时刻）");
  } finally {
    s.cleanup();
    rmrfRetry(repoA);
    rmrfRetry(repoB);
  }
});

test("分支：每个项目至多每 30 秒重新观测一次（注入时钟）；窗口内的结果沿用", async () => {
  const s = makeStore();
  const repo = makeRepo();
  try {
    const alpha = { ...ALPHA, key: repo };
    s.writeProject(alpha);
    const b = deliveryRun("run_br_th");
    created(b, T0 + 6000, "run_br_th");
    outcome(b, T0 + 7000, "run_br_th", "passed");
    s.write(s.bucket(alpha.slug), "run_br_th", b.events);
    git(["branch", "wao/run_br_th"], repo);

    const { io, gits } = countingIo();
    let clock = NOW;
    const model = createOwnerReadModel({ runDir: s.runDir, io, nowFn: () => clock });
    const observe = async (at) => {
      clock = at;
      await model.refresh();
      return model.snapshot({ now: clock });
    };
    let snap = await observe(NOW);
    const callsAfterFirst = waoEnumerations(gits);
    assert.equal(callsAfterFirst, 1, "一轮一次分支枚举");
    assert.equal(projectOf(snap, alpha.slug).branchesObservedAt, iso(NOW));
    assert.equal(runOf(snap, "run_br_th").delivery.branchPresent, true);

    // 分支在仓库里被清掉了，但还在窗口内：不重新观测，沿用窗口内的结果。
    git(["branch", "-D", "wao/run_br_th"], repo);
    snap = await observe(NOW + OWNER_BRANCH_REFRESH_MS - 1);
    assert.equal(waoEnumerations(gits), callsAfterFirst, "差 1ms 到窗口：不再枚举分支");
    assert.equal(runOf(snap, "run_br_th").delivery.branchPresent, true, "窗口内沿用上次的观测");
    assert.equal(projectOf(snap, alpha.slug).branchesObservedAt, iso(NOW), "观测时刻没变");

    // 恰好到窗口：重新观测，结果随之更新。
    snap = await observe(NOW + OWNER_BRANCH_REFRESH_MS);
    assert.ok(waoEnumerations(gits) > callsAfterFirst, "窗口到了：重新观测");
    assert.equal(runOf(snap, "run_br_th").delivery.branchPresent, false);
    assert.equal(projectOf(snap, alpha.slug).branchesObservedAt, iso(NOW + OWNER_BRANCH_REFRESH_MS));
  } finally {
    s.cleanup();
    rmrfRetry(repo);
  }
});

// ===== 5b. 第 240b 批：后台祖先判定与仓库身份 =====

/** 轮询到 predicate 成立（默认 3 秒预算）：后台祖先判定是异步的。 */
async function waitUntilFacts(predicate, budgetMs = 3000) {
  const end = Date.now() + budgetMs;
  while (Date.now() < end) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

test("第 240b 批：祖先判定按仓库身份缓存——浅仓库答 1、完整仓库答 0；换仓库后立刻拿到 0，在途旧作业的结果作废", async () => {
  const s = makeStore();
  const dirs = ["shallow", "full", "slow", "fast"].map((name) => mkdtempSync(join(tmpdir(), `wao-anc-${name}-`)));
  const [shallow, full, slow, fast] = dirs;
  try {
    for (const dir of dirs) mkdirSync(join(dir, ".git"), { recursive: true });
    s.writeProject({ ...ALPHA, key: shallow });
    const b = deliveryRun("run_swap");
    created(b, T0 + 6000, "run_swap");
    outcome(b, T0 + 7000, "run_swap", "passed");
    s.write(s.bucket(ALPHA.slug), "run_swap", b.events);

    const MAIN = "a".repeat(40);
    const heads = `refs/heads/main\u0000${MAIN}\u0000\n`;
    let releaseSlow;
    const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
    const calls = [];
    const execGit = (args, cwd) => {
      calls.push({ args, cwd });
      if (args[0] === "for-each-ref" && args.includes("refs/heads/wao/")) return "refs/heads/wao/run_swap\n";
      if (args[0] === "for-each-ref") return cwd === slow ? slowGate : heads;
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
        // 浅仓库：历史被截断，答"不是祖先"（退出码 1）；完整的三个仓库：答"是祖先"（退出码 0）。
        if (cwd === shallow) throw Object.assign(new Error("not an ancestor"), { code: 1 });
        return "";
      }
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    };
    let clock = NOW;
    const model = createOwnerReadModel({ runDir: s.runDir, io: { execGit }, nowFn: () => clock });
    const branchesOf = () => runOf(model.snapshot({ now: clock }), "run_swap").delivery.branches;

    await model.refresh();
    assert.equal(await waitUntilFacts(() => branchesOf() !== null), true, "浅仓库：后台算完，下一轮快照带上");
    assert.deepEqual(branchesOf(), { landed: false, landedBranch: null, mergedBranch: null }, "浅仓库答 1：不是祖先");

    // 同一个 slug 在 30 秒窗口内改指完整仓库：同一对（分支头, 提交）必须重新问，不能沿用浅仓库的缓存。
    s.writeProject({ ...ALPHA, key: full });
    clock = NOW + 1000;
    await model.refresh();
    assert.equal(await waitUntilFacts(() => branchesOf()?.landed === true), true, "完整仓库答 0：换仓库后拿到 0，而不是旧缓存里的 false");
    assert.deepEqual(branchesOf(), { landed: true, landedBranch: "main", mergedBranch: null });
    assert.ok(calls.some((call) => call.args[0] === "merge-base" && call.cwd === full), "完整仓库真的被问过");

    // 在途作业绑定仓库：slow 的分支头查询挂住时换到 fast，fast 的作业必须立刻开始，不能等 slow 结束。
    s.writeProject({ ...ALPHA, key: slow });
    clock = NOW + 2000;
    await model.refresh();
    assert.equal(await waitUntilFacts(() => calls.some((call) => call.cwd === slow && call.args[0] === "for-each-ref")), true, "slow 的作业已开始（挂在分支头查询上）");
    assert.equal(branchesOf(), null, "换仓库后，旧仓库的结论立刻作废（快照先回到没有结论）");
    s.writeProject({ ...ALPHA, key: fast });
    clock = NOW + 3000;
    await model.refresh();
    assert.equal(await waitUntilFacts(() => branchesOf()?.landed === true), true, "新仓库的作业立刻开始并算出结果，不等旧作业");
    assert.ok(calls.some((call) => call.args[0] === "merge-base" && call.cwd === fast), "fast 真的被问了");
    // 放行旧作业：它的结果不能盖掉新仓库的答案，也不能再起 merge-base。
    const slowMergeBases = calls.filter((call) => call.args[0] === "merge-base" && call.cwd === slow).length;
    releaseSlow(heads);
    await settleGitCalls(calls);
    assert.deepEqual(branchesOf(), { landed: true, landedBranch: "main", mergedBranch: null }, "旧作业晚到的结果被作废");
    assert.equal(calls.filter((call) => call.args[0] === "merge-base" && call.cwd === slow).length, slowMergeBases, "作废的旧作业不再起 merge-base");
  } finally {
    s.cleanup();
    for (const dir of dirs) rmrfRetry(dir);
  }
});

test("第 240b 批：查失败的祖先判定不进缓存——30 秒内不重查，窗口到了重试并按新答案落表", async () => {
  const s = makeStore();
  const repo = mkdtempSync(join(tmpdir(), "wao-anc-fail-"));
  try {
    mkdirSync(join(repo, ".git"), { recursive: true });
    s.writeProject({ ...ALPHA, key: repo });
    const b = deliveryRun("run_fail_anc");
    created(b, T0 + 6000, "run_fail_anc");
    outcome(b, T0 + 7000, "run_fail_anc", "passed");
    s.write(s.bucket(ALPHA.slug), "run_fail_anc", b.events);

    const MAIN = "a".repeat(40);
    let failAncestry = true;
    const calls = [];
    const execGit = (args, cwd) => {
      calls.push({ args, cwd });
      if (args[0] === "for-each-ref" && args.includes("refs/heads/wao/")) return "refs/heads/wao/run_fail_anc\n";
      if (args[0] === "for-each-ref") return `refs/heads/main\u0000${MAIN}\u0000\n`;
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
        if (failAncestry) throw new Error("git died");
        return "";
      }
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    };
    let clock = NOW;
    const model = createOwnerReadModel({ runDir: s.runDir, io: { execGit }, nowFn: () => clock });
    const branchesOf = () => runOf(model.snapshot({ now: clock }), "run_fail_anc").delivery.branches;
    const mergeBases = () => calls.filter((call) => call.args[0] === "merge-base").length;

    await model.refresh();
    await settleGitCalls(calls);
    assert.equal(await waitUntilFacts(() => calls.some((call) => call.args[0] === "merge-base")), true, "失败也真的问过 git");
    assert.equal(branchesOf()?.landed ?? null, null, "查不出：landed 为 null（不是 false）");
    const afterFailure = mergeBases();
    assert.equal(afterFailure, 1);

    // 30 秒内：不重查（失败的结果也不该在缓存里被当成答案）。
    clock = NOW + 10_000;
    await model.refresh();
    await settleGitCalls(calls);
    assert.equal(mergeBases(), afterFailure, "30 秒内不再调 git 重查祖先");

    // 窗口到了：重试；这次答 0 → landed true（证明失败没有被缓存成 false）。
    failAncestry = false;
    clock = NOW + OWNER_BRANCH_REFRESH_MS;
    await model.refresh();
    assert.equal(await waitUntilFacts(() => branchesOf()?.landed === true), true, "窗口到了重试，按新答案落表");
    assert.equal(mergeBases(), afterFailure + 1);
  } finally {
    s.cleanup();
    rmrfRetry(repo);
  }
});

test("第 240b 批：关看板停掉后台祖先作业——分支头查询挂着时关闭服务，放行后不再起 merge-base", async () => {
  const s = makeStore();
  const repo = mkdtempSync(join(tmpdir(), "wao-anc-stop-"));
  try {
    mkdirSync(join(repo, ".git"), { recursive: true });
    s.writeProject({ ...ALPHA, key: repo });
    const b = deliveryRun("run_stop_anc");
    created(b, T0 + 6000, "run_stop_anc");
    outcome(b, T0 + 7000, "run_stop_anc", "passed");
    s.write(s.bucket(ALPHA.slug), "run_stop_anc", b.events);

    let releaseBranchFacts;
    const branchFactsGate = new Promise((resolve) => { releaseBranchFacts = resolve; });
    const calls = [];
    const execGit = (args, cwd) => {
      calls.push({ args, cwd });
      if (args[0] === "for-each-ref" && args.includes("refs/heads/wao/")) return "refs/heads/wao/run_stop_anc\n";
      if (args[0] === "for-each-ref") return branchFactsGate;
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") return "";
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    };
    const model = createOwnerReadModel({ runDir: s.runDir, io: { execGit }, nowFn: () => NOW });
    const server = createOwnerDashboardServer({ runDir: s.runDir, env: {}, createReadModelFn: () => model, nowFn: () => NOW, linkKeyFile: DASH_KEY_FILE });
    await server.refreshNow();
    assert.equal(await waitUntilFacts(() => calls.some((call) => call.args[0] === "for-each-ref" && !call.args.includes("refs/heads/wao/"))), true, "后台作业已开始，挂在分支头查询上");
    const branchReads = () => calls.filter((call) => call.args[0] === "for-each-ref" && !call.args.includes("refs/heads/wao/")).length;
    const mergeBases = () => calls.filter((call) => call.args[0] === "merge-base").length;
    const readsBefore = branchReads();
    assert.equal(mergeBases(), 0);

    await server.close(); // 关看板：读模型收到 close()
    releaseBranchFacts(`refs/heads/main\u0000${"a".repeat(40)}\u0000\n`);
    await settleGitCalls(calls);
    assert.equal(branchReads(), readsBefore, "在途的只有那一次分支头查询，没有新的 git 调用");
    assert.equal(mergeBases(), 0, "关闭后不再起 merge-base（在途的那次分支头查询照常收尾）");
    // 关闭后的刷新不再碰读模型。
    await server.refreshNow();
    await settleGitCalls(calls);
    assert.equal(mergeBases(), 0);
    assert.equal(branchReads(), readsBefore);
  } finally {
    s.cleanup();
    rmrfRetry(repo);
  }
});

// ===== 6. 会审 =====

test("常量导出：会审结论闭集与分支节流窗口的值固定", () => {
  assert.deepEqual([...OWNER_CONSULT_Q1_VALUES], ["PASS", "PASS_WITH_NOTES", "FIX_FIRST"]);
  assert.equal(OWNER_BRANCH_REFRESH_MS, 30_000);
});

const consultsDirOf = (key) => join(key, ".wao", "runs", "consults");

function writeConsult(dir, consultId, over = {}) {
  mkdirSync(dir, { recursive: true });
  const record = {
    consultId,
    createdAt: iso(T0),
    // 任务书路径与视角片段是磁盘上的私有内容：不得进快照。
    brief: { path: "D:\\private\\briefs\\plan.md", sha256: "a".repeat(64) },
    budgetMs: 0,
    elapsedMs: 5,
    questions: [{ q: 1, heading: "## Q1 是否可行" }],
    declaredFields: { Q1: [...OWNER_CONSULT_Q1_VALUES] },
    seats: [],
    fieldDiff: [],
    ...over,
  };
  writeFileSync(join(dir, `${consultId}.json`), JSON.stringify(record, null, 2), "utf8");
  return record;
}

/** 席位记录（组记录里的形状）。 */
const seat = (agentId, runId, runState = "completed") => ({ agentId, runId, runState, formatState: "structured" });

/** 席位运行：最后一条 assistant 消息就是回答。 */
function seatRun(runId, reply, { at = T0, state = "completed" } = {}) {
  const b = builder(runId, { agentId: runId });
  head(b, { at, prompt: "# 会审任务书\n## Q1 是否可行", project: ALPHA });
  working(b, { at: at + 3000 });
  b.clock(at + 4000).add("run.event", {
    kind: "message", role: "assistant", parts: [{ type: "text", text: `先看了一遍代码（cwd ${PRIVATE_ROOT}）。` }],
  });
  if (reply !== null) {
    b.clock(at + 4500).add("run.event", { kind: "message", role: "assistant", parts: [{ type: "text", text: reply }] });
  }
  if (state !== "running") terminal(b, { at: at + 5000, state });
  return b.events;
}

/** 建一个带真实项目目录（key）的存储，会审组记录写在 <key>/.wao/runs/consults/。 */
function makeConsultStore() {
  const s = makeStore("wao-owner-read-model-consult-");
  const key = join(s.base, "alpha-repo");
  mkdirSync(key, { recursive: true });
  s.alpha = { ...ALPHA, key };
  s.writeProject(s.alpha);
  s.consultsDir = consultsDirOf(key);
  return s;
}

test("会审：Q1 两席一致、分裂、一席缺结论、一席转录读不到；按 createdAt 排序；记录里的路径不进快照", async () => {
  const s = makeConsultStore();
  try {
    const dir = s.consultsDir;
    const put = (runId, reply, o) => s.write(s.bucket(s.alpha.slug), runId, seatRun(runId, reply, o));

    // 两席一致。
    writeConsult(dir, "consult_20261124120000001aaaaaa", {
      createdAt: iso(NOW - 3000),
      seats: [seat("seat_a1", "run_seat_a1"), seat("seat_b1", "run_seat_b1"), {
        agentId: "seat_c1", runId: "run_seat_c1", runState: "completed", perspectiveSnippet: "视角：D:\\private\\notes.md",
      }],
    });
    put("run_seat_a1", "## Q1: PASS\n\n理由一。");
    put("run_seat_b1", "Q1：PASS\n\n理由二。");
    put("run_seat_c1", "**Q1**：PASS\n\n理由三。");
    // 分裂。
    writeConsult(dir, "consult_20261124120000002bbbbbb", {
      createdAt: iso(NOW - 2000),
      seats: [seat("seat_a2", "run_seat_a2"), seat("seat_b2", "run_seat_b2")],
    });
    put("run_seat_a2", "## Q1: PASS");
    put("run_seat_b2", "## Q1: FIX_FIRST\n\n要改。");
    // 一席缺结论：有文本但没有锚点；另一席的值不紧跟锚点（决定 0128）。
    writeConsult(dir, "consult_20261124120000003cccccc", {
      createdAt: iso(NOW - 1000),
      seats: [seat("seat_a3", "run_seat_a3"), seat("seat_b3", "run_seat_b3"), seat("seat_c3", "run_seat_c3")],
    });
    put("run_seat_a3", "我看下来方案可行，但要注意边界。");
    put("run_seat_b3", "Q1: 不是 PASS，应为 FIX_FIRST");
    put("run_seat_c3", "## Q1: PASS_WITH_NOTES\n\n小问题两处。");
    // 一席转录读不到（坏 JSON），一席运行在本运行目录里找不到，一席还在跑。
    writeConsult(dir, "consult_20261124120000004dddddd", {
      createdAt: iso(NOW - 500),
      reviewedRunId: "run_under_review",
      seats: [seat("seat_a4", "run_seat_a4"), seat("seat_b4", "run_seat_b4"), seat("seat_c4", "run_seat_c9"), seat("seat_d4", "run_seat_d4")],
    });
    put("run_seat_a4", "## Q1: PASS");
    s.write(s.bucket(s.alpha.slug), "run_seat_b4", [null]);
    put("run_seat_d4", "## Q1: FIX_FIRST", { state: "running" });
    // 没有可用的时间 → 排最后。
    writeConsult(dir, "consult_20261124120000000eeeeee", { createdAt: "not a date", seats: [] });

    const model = createOwnerReadModel({ runDir: s.runDir });
    const result = await model.refresh();
    assert.equal(result.unreadable, 1, "只有那份坏席位转录读不出");
    const snap = model.snapshot({ now: NOW });
    assert.deepEqual(snap.consults.map((c) => c.consultId), [
      "consult_20261124120000001aaaaaa",
      "consult_20261124120000002bbbbbb",
      "consult_20261124120000003cccccc",
      "consult_20261124120000004dddddd",
      "consult_20261124120000000eeeeee",
    ], "按 createdAt 升序，没有可用时间的排最后");

    const agree = consultOf(snap, "consult_20261124120000001aaaaaa");
    assert.deepEqual(agree, {
      consultId: "consult_20261124120000001aaaaaa",
      projectSlug: s.alpha.slug,
      createdAt: iso(NOW - 3000),
      reviewedRunId: null,
      q1Declared: true,
      declaredFields: { Q1: [...OWNER_CONSULT_Q1_VALUES] },
      seats: [
        { agentId: "seat_a1", runId: "run_seat_a1", runState: "completed", q1: "PASS", replied: true },
        { agentId: "seat_b1", runId: "run_seat_b1", runState: "completed", q1: "PASS", replied: true },
        { agentId: "seat_c1", runId: "run_seat_c1", runState: "completed", q1: "PASS", replied: true },
      ],
    }, "标题形、裸编号形、加粗形三种写法都取到；只给结论值，不给一致 / 分歧这类结论词");
    assert.deepEqual(consultOf(snap, "consult_20261124120000002bbbbbb").seats.map((x) => x.q1), ["PASS", "FIX_FIRST"], "分裂：各给各的值");
    assert.deepEqual(consultOf(snap, "consult_20261124120000003cccccc").seats.map((x) => x.q1), [null, null, "PASS_WITH_NOTES"], "没锚点、值不紧跟锚点 → 未填");
    const broken = consultOf(snap, "consult_20261124120000004dddddd");
    assert.equal(broken.reviewedRunId, "run_under_review");
    assert.deepEqual(broken.seats, [
      { agentId: "seat_a4", runId: "run_seat_a4", runState: "completed", q1: "PASS", replied: true },
      { agentId: "seat_b4", runId: "run_seat_b4", runState: "missing", q1: null, replied: null }, // 转录读不出：有没有答复说不清
      { agentId: "seat_c4", runId: "run_seat_c9", runState: "missing", q1: null, replied: null }, // 本运行目录里没有
      { agentId: "seat_d4", runId: "run_seat_d4", runState: "running", q1: "FIX_FIRST", replied: false }, // 还在跑：Q1 照给当下的观察；没正常完成 → 不算已答
    ]);
    assert.deepEqual(consultOf(snap, "consult_20261124120000000eeeeee"), {
      consultId: "consult_20261124120000000eeeeee", projectSlug: s.alpha.slug, createdAt: null, reviewedRunId: null,
      q1Declared: true, declaredFields: { Q1: [...OWNER_CONSULT_Q1_VALUES] }, seats: [],
    }, "时间读不出如实为 null");

    const text = JSON.stringify(snap);
    for (const needle of ["private", "briefs", "notes.md", s.consultsDir, s.alpha.key, "先看了一遍代码"]) {
      assert.ok(!text.includes(needle), `会审事实泄漏了 ${needle}`);
    }
    assert.ok(!text.includes("fieldDiff"), "不给一致 / 分歧结论");
  } finally {
    s.cleanup();
  }
});

test("会审：declaredFields 进快照——只留 Qn 键下的非空字符串候选、保持声明顺序与原样（多行候选也原样）；超出上界或没有声明 → null", async () => {
  const s = makeConsultStore();
  try {
    const dir = s.consultsDir;
    const decl = (consultId, declaredFields) => writeConsult(dir, consultId, { declaredFields, seats: [] });
    decl("consult_20261124140000001aaaaaa", { Q2: ["第一行\n第二行", "B", "", 7], Q1: ["PASS"], other: ["x"], Q3: [], Q4: "nope" });
    decl("consult_20261124140000002bbbbbb", undefined);
    decl("consult_20261124140000003cccccc", { Q1: ["x".repeat(1025)] });
    decl("consult_20261124140000004dddddd", { Q1: Array.from({ length: 65 }, (_, i) => `v${i}`) });
    decl("consult_20261124140000005eeeeee", Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`Q${i + 1}`, ["a"]])));
    decl("consult_20261124140000006ffffff", { Q1: ["x".repeat(1024)] });
    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    const of = (id) => consultOf(snap, id).declaredFields;
    assert.deepEqual(of("consult_20261124140000001aaaaaa"), { Q2: ["第一行\n第二行", "B"], Q1: ["PASS"] }, "非 Qn 键、空候选、非字符串候选都丢；顺序与换行原样");
    assert.deepEqual(Object.keys(of("consult_20261124140000001aaaaaa")), ["Q2", "Q1"], "声明顺序保持（后缀的行序由它决定）");
    assert.equal(of("consult_20261124140000002bbbbbb"), null, "没有声明");
    assert.equal(of("consult_20261124140000003cccccc"), null, "候选超 1024 字符：不留（读侧据此重建的后缀对不上，任务书保留全文）");
    assert.equal(of("consult_20261124140000004dddddd"), null, "一个键下候选超 64 个");
    assert.equal(of("consult_20261124140000005eeeeee"), null, "声明键超 32 个");
    assert.deepEqual(of("consult_20261124140000006ffffff"), { Q1: ["x".repeat(1024)] }, "恰好等于上界：留");
  } finally {
    s.cleanup();
  }
});
test("会审：记录没声明 Q1 → 不算；Q1 声明的是别的候选值 → 不是结论题；派发未成立的席位如实给", async () => {
  const s = makeConsultStore();
  try {
    const dir = s.consultsDir;
    const put = (runId, reply) => s.write(s.bucket(s.alpha.slug), runId, seatRun(runId, reply));
    writeConsult(dir, "consult_20261124130000001aaaaaa", { declaredFields: undefined, seats: [seat("seat_a1", "run_seat_a1")] });
    put("run_seat_a1", "## Q1: PASS");
    writeConsult(dir, "consult_20261124130000002bbbbbb", { declaredFields: { Q2: ["YES", "NO"] }, seats: [seat("seat_a2", "run_seat_a2")] });
    put("run_seat_a2", "## Q1: PASS\n\n## Q2: YES");
    // 头脑风暴：Q1 的候选值是方案字母——取到了也不是审查结论。
    writeConsult(dir, "consult_20261124130000003cccccc", { declaredFields: { Q1: ["A", "B", "C"] }, seats: [seat("seat_a3", "run_seat_a3")] });
    put("run_seat_a3", "## Q1: C");
    writeConsult(dir, "consult_20261124130000004dddddd", {
      seats: [seat("seat_a4", null, "dispatch_failed"), { agentId: "bad agent!", runId: "run_seat_x", runState: "completed" }],
    });
    put("run_seat_x", "## Q1: PASS");

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    const pick = (consultId) => {
      const c = consultOf(snap, consultId);
      return { q1Declared: c.q1Declared, seats: c.seats };
    };
    assert.deepEqual(pick("consult_20261124130000001aaaaaa"), {
      q1Declared: false,
      seats: [{ agentId: "seat_a1", runId: "run_seat_a1", runState: "completed", q1: null, replied: true }],
    }, "没声明 Q1：回复里写了 PASS 也不算（有答复这一项照给）");
    assert.deepEqual(pick("consult_20261124130000002bbbbbb"), {
      q1Declared: false,
      seats: [{ agentId: "seat_a2", runId: "run_seat_a2", runState: "completed", q1: null, replied: true }],
    }, "只声明了 Q2");
    assert.deepEqual(pick("consult_20261124130000003cccccc"), {
      q1Declared: false,
      seats: [{ agentId: "seat_a3", runId: "run_seat_a3", runState: "completed", q1: null, replied: true }],
    }, "Q1 声明的是方案字母：取到了也不进快照");
    assert.deepEqual(pick("consult_20261124130000004dddddd"), {
      q1Declared: true,
      seats: [
        { agentId: "seat_a4", runId: null, runState: "dispatch_failed", q1: null, replied: null },
        { agentId: null, runId: "run_seat_x", runState: "completed", q1: null, replied: null }, // agentId 不合形状：不算这一席
      ],
    });
  } finally {
    s.cleanup();
  }
});

test("会审：坏记录（不是 JSON / consultId 与文件名不一致）计入 unreadable，不中断刷新；修好后自愈；别的文件名不理", async () => {
  const s = makeConsultStore();
  try {
    const dir = s.consultsDir;
    mkdirSync(dir, { recursive: true });
    const good = writeConsult(dir, "consult_20261124140000001aaaaaa", { seats: [] });
    assert.equal(good.consultId, "consult_20261124140000001aaaaaa");
    const badJson = join(dir, "consult_20261124140000002bbbbbb.json");
    writeFileSync(badJson, "{not json", "utf8");
    // 记录里的 consultId 与文件名不一致。
    writeFileSync(join(dir, "consult_20261124140000003cccccc.json"), JSON.stringify({ ...good }), "utf8");
    // 不是会审记录的文件：写盘时的临时文件、别的名字、文件名不合形状。
    writeFileSync(join(dir, "consult_20261124140000001aaaaaa.json.abc.tmp"), "{", "utf8");
    writeFileSync(join(dir, "notes.json"), "{not json", "utf8");
    writeFileSync(join(dir, "consult_bad..id.json"), "{not json", "utf8");

    const model = createOwnerReadModel({ runDir: s.runDir });
    let result = await model.refresh();
    assert.equal(result.unreadable, 2, "坏 JSON 与 consultId 不一致各算一个；别的文件名不计");
    assert.deepEqual(model.snapshot({ now: NOW }).consults.map((c) => c.consultId), ["consult_20261124140000001aaaaaa"], "好记录照常给");

    // 修好其中一份；另一份每轮都重试、都计数。
    writeConsult(dir, "consult_20261124140000002bbbbbb", { seats: [] });
    result = await model.refresh();
    assert.equal(result.unreadable, 1);
    assert.deepEqual(
      model.snapshot({ now: NOW }).consults.map((c) => c.consultId).sort(),
      ["consult_20261124140000001aaaaaa", "consult_20261124140000002bbbbbb"],
    );
  } finally {
    s.cleanup();
  }
});

test("会审：记录与席位转录都没变 → 不重读（只列目录）；席位转录变了 → 重算该席；记录变了 → 重算但不重读没变的席位", async () => {
  const s = makeConsultStore();
  try {
    const dir = s.consultsDir;
    writeConsult(dir, "consult_20261124150000001aaaaaa", {
      createdAt: iso(NOW - 1000),
      seats: [seat("seat_a", "run_seat_a"), seat("seat_b", "run_seat_b")],
    });
    const a = s.write(s.bucket(s.alpha.slug), "run_seat_a", seatRun("run_seat_a", "## Q1: PASS"));
    const b = s.write(s.bucket(s.alpha.slug), "run_seat_b", seatRun("run_seat_b", "## Q1: PASS"));
    const other = s.write(s.bucket(s.alpha.slug), "run_other", completedEvents("run_other", { project: s.alpha }));

    const { io, reads, dirs } = countingIo();
    const model = createOwnerReadModel({ runDir: s.runDir, io });
    const recordPath = join(dir, "consult_20261124150000001aaaaaa.json");
    const transcriptReads = () => reads.filter((p) => p !== recordPath);
    const result = await model.refresh();
    // 冷普查：三份转录各读一遍；两份席位转录为取结论再各读一遍（事件不留在内存里）；
    // 组记录读一遍。
    assert.equal(transcriptReads().length, 5);
    assert.equal(new Set(transcriptReads()).size, 3);
    assert.deepEqual(reads.filter((p) => p === recordPath), [recordPath]);
    assert.equal(result.reread, 3, "reread 按转录文件计：同一份转录一轮里读两次只计一次；组记录不计");
    assert.deepEqual(dirs, [dir], "只列了会审记录目录");
    assert.deepEqual(consultOf(model.snapshot({ now: NOW }), "consult_20261124150000001aaaaaa").seats.map((x) => x.q1), ["PASS", "PASS"]);

    // 都没变：一个文件都不读，只列目录；结果沿用。
    reads.length = 0;
    dirs.length = 0;
    await model.refresh();
    assert.equal(reads.length, 0, "记录与席位转录都没变：不重读");
    assert.deepEqual(dirs, [dir]);
    assert.deepEqual(consultOf(model.snapshot({ now: NOW }), "consult_20261124150000001aaaaaa").seats.map((x) => x.q1), ["PASS", "PASS"]);

    // 席位 b 的转录变了（追加了一条最终回答）：只重读 b；a 的最终回答文本按文件身份缓存着。
    await appendFile(b, `${JSON.stringify({
      seq: 99, ts: iso(T0 + 6000), type: "run.event", runId: "run_seat_b", agentId: "run_seat_b",
      kind: "message", role: "assistant", parts: [{ type: "text", text: "## Q1: FIX_FIRST\n\n改主意了，要改。" }],
    })}\n`, "utf8");
    reads.length = 0;
    await model.refresh();
    assert.deepEqual([...new Set(transcriptReads())], [b], "只重读了变化的那一席（b：普查一遍 + 取结论一遍）");
    assert.equal(transcriptReads().length, 2);
    assert.ok(!reads.includes(other) && !reads.includes(a), "没变的席位与别的运行都不读");
    assert.deepEqual(consultOf(model.snapshot({ now: NOW }), "consult_20261124150000001aaaaaa").seats.map((x) => x.q1), ["PASS", "FIX_FIRST"], "席位转录变化后重算");

    // 记录变了（撤掉 Q1 声明）：只重读组记录，重算，不重读任何席位转录。
    const record = JSON.parse(await readFile(recordPath, "utf8"));
    delete record.declaredFields;
    writeFileSync(recordPath, JSON.stringify(record, null, 2), "utf8");
    reads.length = 0;
    await model.refresh();
    assert.deepEqual(reads, [recordPath], "记录变了：只重读组记录");
    const after = consultOf(model.snapshot({ now: NOW }), "consult_20261124150000001aaaaaa");
    assert.equal(after.q1Declared, false);
    assert.deepEqual(after.seats.map((x) => x.q1), [null, null], "记录变化后重算");
  } finally {
    s.cleanup();
  }
});

test("会审：席位回答读失败 → 这一席按 missing 给且不缓存，下一轮重读恢复", async () => {
  const s = makeConsultStore();
  try {
    const dir = s.consultsDir;
    writeConsult(dir, "consult_20261124170000001aaaaaa", {
      createdAt: iso(NOW - 1000),
      seats: [seat("seat_a", "run_seat_a"), seat("seat_b", "run_seat_b")],
    });
    s.write(s.bucket(s.alpha.slug), "run_seat_a", seatRun("run_seat_a", "## Q1: PASS"));
    const b = s.write(s.bucket(s.alpha.slug), "run_seat_b", seatRun("run_seat_b", "## Q1: PASS"));
    // 席位转录的第二次读（取 Q1；第一次是冷普查）瞬时失败。
    let bReads = 0;
    const seatReads = [];
    const { io } = countingIo({
      readFile: async (p) => {
        seatReads.push(p);
        if (p === b) {
          bReads += 1;
          if (bReads === 2) throw Object.assign(new Error("EIO stub"), { code: "EIO" });
        }
        return readFile(p);
      },
    });
    const model = createOwnerReadModel({ runDir: s.runDir, io });
    await model.refresh();
    const during = consultOf(model.snapshot({ now: NOW }), "consult_20261124170000001aaaaaa");
    assert.deepEqual(during.seats, [
      { agentId: "seat_a", runId: "run_seat_a", runState: "completed", q1: "PASS", replied: true },
      { agentId: "seat_b", runId: "run_seat_b", runState: "missing", q1: null, replied: null }, // 读失败：与 rerenderConsultFromRecord 同口径
    ], "席位回答读不出 → 这一席 missing，不缓存");

    // 文件没变：失败没有缓存，下一轮重读并恢复。
    seatReads.length = 0;
    await model.refresh();
    assert.ok(seatReads.includes(b), "读失败的席位下一轮重读");
    assert.deepEqual(
      consultOf(model.snapshot({ now: NOW }), "consult_20261124170000001aaaaaa").seats.map((x) => x.q1),
      ["PASS", "PASS"],
      "下一轮恢复",
    );
  } finally {
    s.cleanup();
  }
});

test("会审：Q1 按（席位转录身份 + 记录声明的候选）缓存——只改候选声明时重算并重读该席转录，都变了才重读", async () => {
  const s = makeConsultStore();
  try {
    const dir = s.consultsDir;
    const consultId = "consult_20261124170000002aaaaaa";
    writeConsult(dir, consultId, { createdAt: iso(NOW - 1000), seats: [seat("seat_a", "run_seat_a")] });
    const a = s.write(s.bucket(s.alpha.slug), "run_seat_a", seatRun("run_seat_a", "## Q1: PASS"));
    const recordPath = join(dir, `${consultId}.json`);

    const { io, reads } = countingIo();
    const model = createOwnerReadModel({ runDir: s.runDir, io });
    await model.refresh();
    assert.deepEqual(consultOf(model.snapshot({ now: NOW }), consultId).seats.map((x) => x.q1), ["PASS"]);

    // 只改记录声明的候选（转录没变）：Q1 必须按新候选重算 → 重读该席转录一次。
    const record = JSON.parse(await readFile(recordPath, "utf8"));
    record.declaredFields = { Q1: ["FIX_FIRST"] };
    writeFileSync(recordPath, JSON.stringify(record, null, 2), "utf8");
    reads.length = 0;
    await model.refresh();
    assert.ok(reads.includes(a), "候选声明变了：缓存键不匹配，重读席位转录");
    assert.deepEqual(consultOf(model.snapshot({ now: NOW }), consultId).seats.map((x) => x.q1), [null],
      "PASS 不在新候选里 → 未填");

    // 都变了：再刷新一轮不重读（Q1 值已按新候选算好并缓存）。
    reads.length = 0;
    await model.refresh();
    assert.ok(!reads.includes(a), "身份与候选都没变：Q1 命中缓存，不重读回答原文");
  } finally {
    s.cleanup();
  }
});

test("会审：目录列不出 → 保留上一轮条目、项目行 consultRecords unknown；记录读取/stat 瞬时失败保留该条；坏记录照旧跳过不保留", async () => {
  const s = makeConsultStore();
  try {
    const dir = s.consultsDir;
    const KEEP = "consult_20261124170000003aaaaaa";
    const READ_FAIL = "consult_20261124170000004bbbbbb";
    const STAT_FAIL = "consult_20261124170000005cccccc";
    const BAD = "consult_20261124170000006dddddd";
    for (const id of [KEEP, READ_FAIL, STAT_FAIL]) writeConsult(dir, id, { seats: [] });

    let failList = false;
    const readFailPaths = new Set();
    const statFailPaths = new Set();
    const io = {
      listDir: async (d) => {
        if (failList && d === dir) throw Object.assign(new Error("EACCES stub"), { code: "EACCES" });
        return readdir(d);
      },
      readFile: async (p) => {
        if (readFailPaths.has(p)) throw Object.assign(new Error("EIO stub"), { code: "EIO" });
        return readFile(p);
      },
      stat: async (p) => {
        if (statFailPaths.has(p)) throw Object.assign(new Error("EACCES stub"), { code: "EACCES" });
        return statSync(p, { bigint: true });
      },
    };
    const model = createOwnerReadModel({ runDir: s.runDir, io });
    await model.refresh();
    assert.deepEqual(
      model.snapshot({ now: NOW }).consults.map((c) => c.consultId).sort(),
      [KEEP, READ_FAIL, STAT_FAIL],
      "夹具前提：三份记录都读出来了",
    );
    assert.equal(projectOf(model.snapshot({ now: NOW }), s.alpha.slug).consultRecords, "available");

    // ① 目录列不出：保留该项目上一轮的全部条目，项目行标 unknown，计入 unreadable。
    failList = true;
    let result = await model.refresh();
    assert.equal(result.unreadable, 1);
    let snap = model.snapshot({ now: NOW });
    assert.deepEqual(snap.consults.map((c) => c.consultId).sort(), [KEEP, READ_FAIL, STAT_FAIL], "列不出：不静默消失");
    assert.equal(projectOf(snap, s.alpha.slug).consultRecords, "unknown");

    // ② 恢复列举，但一份记录读取瞬时失败（先改一下让它重读）：保留该条，项目行标 unknown。
    failList = false;
    const readFailPath = join(dir, `${READ_FAIL}.json`);
    await appendFile(readFailPath, " \n", "utf8");
    readFailPaths.add(readFailPath);
    result = await model.refresh();
    assert.equal(result.unreadable, 1);
    snap = model.snapshot({ now: NOW });
    assert.ok(snap.consults.some((c) => c.consultId === READ_FAIL), "读取瞬时失败：保留上一轮的条目");
    assert.equal(projectOf(snap, s.alpha.slug).consultRecords, "unknown", "读取 I/O 失败 → 项目行会审可用性 unknown");

    // ③ 一份记录 stat 失败（先改一下让它 stat 新身份）：保留该条，项目行标 unknown。
    readFailPaths.clear();
    const statFailPath = join(dir, `${STAT_FAIL}.json`);
    await appendFile(statFailPath, " \n", "utf8");
    statFailPaths.add(statFailPath);
    result = await model.refresh();
    assert.equal(result.unreadable, 1);
    snap = model.snapshot({ now: NOW });
    assert.ok(snap.consults.some((c) => c.consultId === STAT_FAIL), "stat 失败：保留上一轮的条目");
    assert.equal(projectOf(snap, s.alpha.slug).consultRecords, "unknown", "stat I/O 失败 → 项目行会审可用性 unknown");

    // ④ 单份坏记录（JSON 坏）：计 unreadable、跳过、不保留。
    statFailPaths.clear();
    writeConsult(dir, BAD, { seats: [] });
    await model.refresh();
    assert.ok(model.snapshot({ now: NOW }).consults.some((c) => c.consultId === BAD), "夹具前提：坏之前是好记录");
    writeFileSync(join(dir, `${BAD}.json`), "{not json", "utf8");
    result = await model.refresh();
    assert.equal(result.unreadable, 1);
    snap = model.snapshot({ now: NOW });
    assert.ok(!snap.consults.some((c) => c.consultId === BAD), "坏记录：照旧跳过，不保留");
    assert.deepEqual(snap.consults.map((c) => c.consultId).sort(), [KEEP, READ_FAIL, STAT_FAIL]);
  } finally {
    s.cleanup();
  }
});

test("会审（F6）：保留上一轮条目只限同一个 key——slug 改指新 key 后旧 key 的条目不再保留", async () => {
  const s = makeStore("wao-owner-read-model-consult-");
  try {
    const keyA = join(s.base, "key-a");
    const keyB = join(s.base, "key-b");
    mkdirSync(keyA, { recursive: true });
    mkdirSync(keyB, { recursive: true });
    const alpha = { ...ALPHA, key: keyA };
    s.writeProject(alpha);
    const consultId = "consult_20261124170000011aaaaaa";
    writeConsult(consultsDirOf(keyA), consultId, { seats: [] });

    const dirB = consultsDirOf(keyB);
    let failB = false;
    const io = {
      listDir: async (d) => {
        if (failB && d === dirB) throw Object.assign(new Error("EACCES stub"), { code: "EACCES" });
        return readdir(d);
      },
    };
    const model = createOwnerReadModel({ runDir: s.runDir, io });
    await model.refresh();
    assert.deepEqual(model.snapshot({ now: NOW }).consults.map((c) => c.consultId), [consultId], "夹具前提：keyA 下的记录读出来了");

    // 改指 keyB（它的会审目录列不出）：只保留同一个 key 的条目 → 旧 key 的一条都不留。
    s.writeProject({ ...alpha, key: keyB });
    failB = true;
    const result = await model.refresh();
    assert.equal(result.unreadable, 1);
    const snap = model.snapshot({ now: NOW });
    assert.deepEqual(snap.consults, [], "旧 key 的条目不再保留（修复前会沿用 keyA 的记录）");
    assert.equal(projectOf(snap, alpha.slug).consultRecords, "unknown");
  } finally {
    s.cleanup();
  }
});

test("会审：同一个 slug 对应多个 key（定位不了记录目录）→ 项目行 consultRecords unknown，不是 available", async () => {
  const s = makeStore("wao-owner-read-model-consult-");
  try {
    const keyA = join(s.base, "key-a");
    const keyB = join(s.base, "key-b");
    mkdirSync(keyA, { recursive: true });
    mkdirSync(keyB, { recursive: true });
    // 两个桶各有自己的 .project.json，却声明同一个 slug、不同的 key：说不清是哪个仓库。
    s.writeProject({ ...ALPHA, key: keyA });
    const secondDir = join(s.runDir, "projects", "alpha-second");
    mkdirSync(secondDir, { recursive: true });
    writeFileSync(join(secondDir, ".project.json"), JSON.stringify({
      key: keyB, slug: ALPHA.slug, displayName: "alpha second", rulesVersion: "td190-r3", createdAt: iso(T0), aliases: [],
    }), "utf8");
    // 运行与会审记录都在 keyA 下：能读也不该拿它当"目录列得出来"。
    s.write(s.bucket(ALPHA.slug), "run_a", completedEvents("run_a"));
    writeConsult(consultsDirOf(keyA), "consult_20261124170000012aaaaaa", { seats: [] });

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.equal(projectOf(snap, ALPHA.slug).consultRecords, "unknown",
      "多个 key 指向同一个 slug：会审记录目录定位不了，不是 available");
    assert.deepEqual(snap.consults, [], "定位不了目录就没有条目（不猜是哪一个仓库）");
  } finally {
    s.cleanup();
  }
});

test("会审：同一个 consultId 出现在两个项目 → 按 (项目 slug, consultId) 建键，后者不覆盖前者", async () => {
  const s = makeStore("wao-owner-read-model-consult-");
  try {
    const keyAlpha = join(s.base, "alpha-repo");
    const keyBeta = join(s.base, "beta-repo");
    mkdirSync(keyAlpha, { recursive: true });
    mkdirSync(keyBeta, { recursive: true });
    const alpha = { ...ALPHA, key: keyAlpha };
    const beta = { ...BETA, key: keyBeta };
    s.writeProject(alpha);
    s.writeProject(beta);
    const consultId = "consult_20261124170000009aaaaaa";
    writeConsult(consultsDirOf(keyAlpha), consultId, { createdAt: iso(T0), seats: [] });
    writeConsult(consultsDirOf(keyBeta), consultId, { createdAt: iso(T0 + 1000), seats: [] });

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const rows = model.snapshot({ now: NOW }).consults;
    assert.deepEqual(
      rows.map((c) => ({ id: c.consultId, slug: c.projectSlug })),
      [{ id: consultId, slug: alpha.slug }, { id: consultId, slug: beta.slug }],
      "同一 consultId 在两个项目各留一条（按 createdAt 升序）",
    );
  } finally {
    s.cleanup();
  }
});

test("快照：返回的会审对象是这次新建的——改返回值不再污染之后的快照", async () => {
  const s = makeConsultStore();
  try {
    const consultId = "consult_20261124170000010aaaaaa";
    writeConsult(s.consultsDir, consultId, { seats: [seat("seat_a", "run_seat_a")] });
    s.write(s.bucket(s.alpha.slug), "run_seat_a", seatRun("run_seat_a", "## Q1: PASS"));
    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const first = model.snapshot({ now: NOW });
    assert.deepEqual(first.consults[0].seats.map((x) => x.q1), ["PASS"]);
    // 调用方改返回值（含嵌套对象）。
    first.consults[0].seats[0].q1 = "FIX_FIRST";
    first.consults[0].seats.push({ agentId: "injected", runId: null, runState: "completed", q1: "PASS" });
    first.consults[0].consultId = "mutated";
    const second = model.snapshot({ now: NOW });
    assert.deepEqual(second.consults, [{
      consultId,
      projectSlug: s.alpha.slug,
      createdAt: iso(T0),
      reviewedRunId: null,
      q1Declared: true,
      declaredFields: { Q1: [...OWNER_CONSULT_Q1_VALUES] },
      seats: [{ agentId: "seat_a", runId: "run_seat_a", runState: "completed", q1: "PASS", replied: true }],
    }], "改返回值不污染缓存");
    // 嵌套的 declaredFields 也是每次新建的：改返回值不污染之后的快照。
    first.consults[0].declaredFields.Q1.push("INJECTED");
    first.consults[0].declaredFields.Q9 = ["X"];
    assert.deepEqual(model.snapshot({ now: NOW }).consults[0].declaredFields, { Q1: [...OWNER_CONSULT_Q1_VALUES] });
    assert.notEqual(second.consults[0], first.consults[0]);
    assert.notEqual(second.consults[0].seats[0], first.consults[0].seats[0]);
  } finally {
    s.cleanup();
  }
});

// ===== 7. 快照无路径 =====

/** 递归收集快照里的全部键与字符串值。 */
function collect(snapshot) {
  const keys = new Set();
  const strings = [];
  const walk = (value) => {
    if (value === null) return;
    if (typeof value === "string") strings.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (typeof value === "object") {
      for (const [k, v] of Object.entries(value)) {
        keys.add(k);
        walk(v);
      }
    }
  };
  walk(snapshot);
  return { keys: [...keys], strings };
}

test("快照无路径：遍历覆盖全部新增字段——项目 key、工作树、会审记录与任务书路径、诊断证据原文都不出现；嵌套键集是白名单", async () => {
  const s = makeStore("wao-owner-read-model-leak-");
  const repo = makeRepo();
  try {
    // 两个项目：alpha 的仓库是真实临时 Git 仓库（有分支、有会审记录）；beta 的 key 不存在。
    const alpha = { ...ALPHA, slug: "alpha-11111111", name: "alpha", key: repo };
    s.writeProject(alpha);
    s.writeProject(BETA);
    const put = (runId, events, project = alpha) => s.write(s.bucket(project.slug), runId, events);

    // 已采纳的交付（分支还在）。
    const acc = deliveryRun("run_leak_acc");
    created(acc, T0 + 6000, "run_leak_acc");
    outcome(acc, T0 + 7000, "run_leak_acc", "failed");
    reverify(acc, T0 + 8000, T0 + 8500, "run_leak_acc");
    decide(acc, T0 + 9000, "run_leak_acc", "accepted", "passed");
    put("run_leak_acc", acc.events);
    git(["branch", "wao/run_leak_acc"], repo);
    // 额度失败：诊断依据的 run.error 里有秘密形状与私有路径。
    const cap = builder("run_leak_cap");
    head(cap, { deliveryRequested: true });
    working(cap, { at: T0 + 3000 });
    terminal(cap, { at: T0 + 5000, state: "failed", error: `HTTP 429 Too Many Requests token ${SECRET} at ${PRIVATE_ROOT}\\x` });
    put("run_leak_cap", cap.events);
    // 打包失败。
    const pack = deliveryRun("run_leak_pack", { state: "failed", error: "exit code 1" });
    pack.clock(T0 + 6000).add("run.delivery_failed", { deliveryCode: "disallowed_path", errorClass: "git_command_failed" });
    put("run_leak_pack", pack.events);
    // 隔离失败。
    const isoRun = deliveryRun("run_leak_iso", { state: "failed" });
    isoRun.clock(T0 + 6000).add("run.isolation_violation", {
      code: "workdir_escape", reason: "file_written_physical_outside", path: `${PRIVATE_ROOT}\\..\\outside.txt`,
    });
    put("run_leak_iso", isoRun.events);
    // 谱系：父被子取代。用带创建时间的 runId：下面那份"读不出的运行"比它们早创建，
    // 按 140b 修正轮的收窄口径不会波及这两条谱系。
    const LEAK_ROOT = "run_20261110000000000lk0001";
    const LEAK_CHILD = "run_20261110010000000lk0002";
    put(LEAK_ROOT, lineageRun(LEAK_ROOT));
    put(LEAK_CHILD, lineageRun(LEAK_CHILD, { root: LEAK_ROOT, parent: LEAK_ROOT, decision: "accepted" }));
    // 读不出的运行（先读得出、后来读不出）、没请求交付的运行。它比上面两条谱系早创建。
    const bad = put("run_20250101000000000lk0003", completedEvents("run_20250101000000000lk0003"));
    put("run_leak_plain", completedEvents("run_leak_plain"));
    // beta 的一个已采纳交付：仓库不存在。
    const betaRun = deliveryRun("run_leak_beta");
    created(betaRun, T0 + 6000, "run_leak_beta");
    outcome(betaRun, T0 + 7000, "run_leak_beta", "passed");
    decide(betaRun, T0 + 8000, "run_leak_beta", "rejected", "passed");
    put("run_leak_beta", betaRun.events.map((e) => ({
      ...e, project: e.type === "run.background_submitted" ? projectFact(BETA) : undefined,
    })), BETA);
    // 会审：记录里有任务书路径、视角片段；席位转录里有 cwd。
    const dir = consultsDirOf(repo);
    writeConsult(dir, "consult_20261124160000001aaaaaa", {
      seats: [
        seat("seat_a", "run_seat_a"),
        { ...seat("seat_b", "run_seat_b"), perspectiveSnippet: `视角：见 ${PRIVATE_ROOT}\\notes.md` },
      ],
    });
    put("run_seat_a", seatRun("run_seat_a", "## Q1: PASS"));
    put("run_seat_b", seatRun("run_seat_b", "Q1: FIX_FIRST"));

    const model = createOwnerReadModel({ runDir: s.runDir, nowFn: () => NOW });
    await model.refresh();
    writeFileSync(bad, "{\"seq\":1,\"type\":\n", "utf8");
    await model.refresh();
    const snap = model.snapshot({ now: NOW });

    // 夹具前提：新增字段确实都有内容（不是靠 null 蒙混过关）。
    const accRun = runOf(snap, "run_leak_acc");
    assert.equal(accRun.delivery.branchPresent, true);
    assert.equal(accRun.legalDecision, "accepted");
    assert.equal(runOf(snap, LEAK_ROOT).supersededByRunId, LEAK_CHILD);
    assert.equal(runOf(snap, LEAK_ROOT).supersessionUndeterminable, false);
    assert.deepEqual(runOf(snap, "run_leak_cap").failure, { category: "provider_capacity", code: "rate_limited" });
    assert.deepEqual(runOf(snap, "run_leak_cap").capacity, { code: "rate_limited", observedAt: iso(T0 + 5000), observedSeq: seqOfType(cap, "run.error") });
    assert.equal(runOf(snap, "run_leak_pack").failure.category, "delivery_packaging_failed");
    assert.equal(runOf(snap, "run_leak_pack").delivery.packagingFailure, "disallowed_path");
    assert.equal(runOf(snap, "run_leak_iso").delivery.isolationFailure.code, "workdir_escape");
    assert.equal(runOf(snap, "run_leak_beta").delivery.branchPresent, null);
    assert.equal(snap.consults.length, 1);
    assert.equal(snap.consults[0].seats.length, 2);
    assert.deepEqual(snap.consults[0].seats.map((x) => x.q1), ["PASS", "FIX_FIRST"]);

    // 键集白名单（DTO 不整包透传：加键必须过这里）。
    assert.deepEqual(Object.keys(snap).sort(), ["consults", "generatedAt", "projects", "runs"]);
    for (const p of snap.projects) {
      assert.deepEqual(Object.keys(p).sort(), ["branchesObservedAt", "consultRecords", "name", "repo", "slug"],
        "项目条目恰五键，不带 key");
    }
    assert.deepEqual(projectOf(snap, alpha.slug), {
      slug: alpha.slug, name: alpha.name, repo: "available", branchesObservedAt: iso(NOW), consultRecords: "available",
    });
    assert.deepEqual(projectOf(snap, BETA.slug), {
      slug: BETA.slug, name: BETA.name, repo: "unknown", branchesObservedAt: null, consultRecords: "available",
    });
    const RUN_KEYS = [
      "agentId", "availability", "capacity", "delivery", "deliveryRequested", "failure", "lastEffectAt", "lastProcessActiveAt",
      "lastHeartbeatAt", "lastVitalAt", "laneId", "legalDecision", "lineageRootConflict", "lineageRootRunId", "supersessionUndeterminable", "liveness",
      "parentRunId", "project", "quietSince", "quietSinceSeq", "readOnly", "retryOf", "roleId", "runId", "stage", "stageSince", "startedAt",
      "state", "superseded", "supersededByRunId", "taskType", "terminal", "terminalAt", "terminalSeq", "title", "titleBasis", "typeBasis",
      "lineageClosedAt", // 第 238 批：根转录里的 run.lineage_closed 时间
      // 第 255 批：被后续轮取代的布尔事实（看板行要用，不额外带运行 id）。
    ].sort();
    for (const run of snap.runs) {
      assert.deepEqual(Object.keys(run).sort(), RUN_KEYS, `${run.runId} 的运行行键集`);
      if (run.delivery !== null) {
        assert.deepEqual(Object.keys(run.delivery).sort(), [
          "acceptance", "ambiguous", "branchPresent", "branches", "changedCount", "commit", "isolationFailure", "packagingFailure",
          "settledAt", "settledSeq", "settlement", "verification", "verificationPending", "verificationQueued",
        ], `${run.runId} 的 delivery 键集`);
        assert.deepEqual(Object.keys(run.delivery.settlement).sort(), ["reason", "status"]);
        assert.deepEqual(Object.keys(run.delivery.acceptance).sort(), ["decidedAt", "decidedSeq", "status"]);
        if (run.delivery.verification !== null) {
          assert.deepEqual(Object.keys(run.delivery.verification).sort(), ["reverify", "status"]);
          assert.deepEqual(Object.keys(run.delivery.verification.reverify).sort(), ["reason", "status"]);
        }
        if (run.delivery.isolationFailure !== null) {
          assert.deepEqual(Object.keys(run.delivery.isolationFailure).sort(), ["code", "reason"]);
        }
      }
      if (run.failure !== null) assert.deepEqual(Object.keys(run.failure).sort(), ["category", "code"]);
      if (run.capacity !== null) assert.deepEqual(Object.keys(run.capacity).sort(), ["code", "observedAt", "observedSeq"]);
    }
    for (const consult of snap.consults) {
      assert.deepEqual(Object.keys(consult).sort(), ["consultId", "createdAt", "declaredFields", "projectSlug", "q1Declared", "reviewedRunId", "seats"]);
      for (const row of consult.seats) assert.deepEqual(Object.keys(row).sort(), ["agentId", "q1", "replied", "runId", "runState"]);
    }

    const { keys, strings } = collect(snap);
    for (const key of keys) {
      // supersessionUndeterminable 含 "session" 字样但是谱系判定字段，不是路径类键。
      if (key === "supersessionUndeterminable") continue;
      assert.ok(!/path|cwd|dir|file|worktree|tree|pid|session|registry|key\b/i.test(key), `快照里不得出现路径类键名：${key}`);
    }
    const variants = (p) => [p, p.replace(/\\/g, "/")];
    const needles = [
      ...variants(s.base), ...variants(s.runDir), ...variants(s.bucket(alpha.slug)), ...variants(s.bucket(BETA.slug)),
      ...variants(repo), ...variants(dir), ...variants(join(dir, "consult_20261124160000001aaaaaa.json")),
      ...PRIVATE_PATHS.flatMap(variants),
      ".jsonl", "proc_4242", "outside.txt", "notes.md", "briefs", "wao-worktrees", SECRET, "placeholder",
    ];
    assert.ok(strings.length > 40, `夹具前提：快照里有足够多的字符串可供检查（${strings.length}）`);
    for (const str of strings) {
      for (const needle of needles) {
        assert.ok(!str.includes(needle), `快照字符串泄漏了路径/标识：${JSON.stringify(str)} 含 ${JSON.stringify(needle)}`);
      }
    }
    // 通用形状检查（不只靠预置的样本串）：任何字符串都不得出现绝对路径形状。
    const ABSOLUTE_PATH_SHAPE = /[A-Za-z]:[\\/]|\\\\[^\s]|(?:^|\s)\//;
    for (const str of strings) {
      assert.ok(!ABSOLUTE_PATH_SHAPE.test(str), `快照字符串出现了绝对路径形状：${JSON.stringify(str)}`);
    }
    assert.ok(!JSON.stringify(snap).includes("private"), "连转义后的形式也不得出现");
  } finally {
    s.cleanup();
    rmrfRetry(repo);
  }
});

// ===== 9. 第 255 批：看板行要的三个"说法" =====
//
// 被后续轮取代 / 判不出是否被取代：行 DTO 各给一个布尔（不再只有详情页知道）；验证
// 因同机测试闸排队：交付投影给三态 verificationQueued（true 排队中 / false 看见没排
// 队 / null 没观测——闸事实由注入的读者提供，缺省不读机器状态）。

test("第 255 批：行 DTO 带 superseded 布尔；交付带 verificationQueued 三态（闸被别的运行占着才是 true）", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const put = (runId, o) => s.write(s.bucket(ALPHA.slug), runId, lineageRun(runId, o));
    // 被后续轮取代：根有已打包、已收口、未裁决的交付，子轮被采纳。
    put("run_20261201000000000vs001");
    put("run_20261201010000000vs002", { root: "run_20261201000000000vs001", parent: "run_20261201000000000vs001", decision: "accepted" });
    // 没被采纳的续轮：父轮照旧没被取代（Map 里有这一项、值是 null——布尔只能是 false）。
    put("run_20261201020000000vs004");
    put("run_20261201030000000vs005", { root: "run_20261201020000000vs004", parent: "run_20261201020000000vs004" });
    // 判不出：比一份读不出的转录更早创建的根，可能藏着它的成员。
    put("run_20261110100000000vu001");
    const blind = s.write(s.bucket(ALPHA.slug), "run_20261115000000000bad001", []);
    writeFileSync(blind, "{\"seq\":1,\"type\":\n", "utf8");
    // 两轮验证都还没有结果：同一份闸快照，一个被别人占着、一个被自己占着。
    const queueWaiting = deliveryRun("run_20261110110000000vq001");
    created(queueWaiting, T0 + 6000, "run_20261110110000000vq001");
    s.write(s.bucket(ALPHA.slug), "run_20261110110000000vq001", queueWaiting.events);
    const queueMine = deliveryRun("run_20261110110000000vq002");
    created(queueMine, T0 + 6000, "run_20261110110000000vq002");
    s.write(s.bucket(ALPHA.slug), "run_20261110110000000vq002", queueMine.events);
    // 验证还没结果、但已退回的交付：不算排队。
    const rejectedPending = deliveryRun("run_20261110120000000vr001");
    created(rejectedPending, T0 + 6000, "run_20261110120000000vr001");
    rejectedPending.clock(T0 + 7000).add("run.delivery_rejected", {
      delivery: ref("run_20261110120000000vr001", { acceptance: { status: "rejected", reviewerType: "lead_agent" } }),
      deliveryCommit: DELIVERED,
      reason: "验证不会完成，先行有界拒收",
    });
    s.write(s.bucket(ALPHA.slug), "run_20261110120000000vr001", rejectedPending.events);
    // 验证已有结果的运行：交付还在等裁决，但它不在排队。
    put("run_20261201100000000vs003");

    // 没有闸读者（缺省）：排队事实是 null（"没观测"），不是"没排队"。
    const plainModel = createOwnerReadModel({ runDir: s.runDir });
    await plainModel.refresh();
    const plain = plainModel.snapshot({ now: NOW });
    assert.equal(runOf(plain, "run_20261201000000000vs001").superseded, true, "被后续轮取代写入行 DTO 的布尔事实");
    assert.equal(runOf(plain, "run_20261201000000000vs001").supersededByRunId, "run_20261201010000000vs002", "原有的派生事实不动");
    assert.equal(runOf(plain, "run_20261201010000000vs002").superseded, false, "已裁决的子轮不算被取代");
    // 反向：单独一个等收交付、一个没被采纳的续轮——判过关系，但都没被取代。
    assert.equal(runOf(plain, "run_20261201100000000vs003").supersededByRunId, null, "夹具前提：没人取代它");
    assert.equal(runOf(plain, "run_20261201100000000vs003").superseded, false, "单独一个等收交付：superseded 必须是 false（不是'判过就是取代'）");
    assert.equal(runOf(plain, "run_20261201020000000vs004").supersededByRunId, null, "夹具前提：续轮没被采纳");
    assert.equal(runOf(plain, "run_20261201020000000vs004").superseded, false, "没被采纳的续轮不取代父轮");
    assert.equal(runOf(plain, "run_20261201030000000vs005").superseded, false);
    assert.equal(runOf(plain, "run_20261110100000000vu001").supersessionUndeterminable, true, "夹具前提：判不出");
    assert.equal(runOf(plain, "run_20261110100000000vu001").superseded, false);
    assert.equal(runOf(plain, "run_20261110110000000vq001").delivery.verificationQueued, null, "没注入闸读者：排队事实是 null");
    assert.equal(runOf(plain, "run_20261110110000000vq001").delivery.verificationPending, true, "验证还没结果、没裁决：待结果（与闸无关的转录事实）");
    assert.equal(runOf(plain, "run_20261201100000000vs003").delivery.verificationQueued, false, "验证已有结果：本来就不在排队（与闸读者无关）");
    assert.equal(runOf(plain, "run_20261201100000000vs003").delivery.verificationPending, false, "验证已有结果：不是待结果");
    assert.equal(runOf(plain, "run_20261110120000000vr001").delivery.verificationPending, false, "已退回：不算待结果");

    // 注入闸读者：同一个读者服务整个快照，逐运行比对持有者。
    // 第 255 批续修 2：说"排队中"还需要"本轮在等闸"的证据（等待者标记）；这里按运行给证据。
    let gate = { held: true, holderRunId: "run_someone_else" };
    let gateCalls = 0;
    const waiting = new Set(["run_20261110110000000vq001", "run_20261110110000000vq002"]);
    const model = createOwnerReadModel({
      runDir: s.runDir,
      io: {
        verificationGate: async () => {
          gateCalls += 1;
          return gate;
        },
        verificationWaiter: async (runId) => waiting.has(runId),
      },
    });
    await model.refresh();
    let snap = model.snapshot({ now: NOW });
    assert.equal(runOf(snap, "run_20261110110000000vq001").delivery.verificationQueued, true, "验证 pending、闸被别人占着、且有本轮在等闸的证据：排队中");
    assert.equal(runOf(snap, "run_20261110110000000vq002").delivery.verificationQueued, true, "别人的闸挡住每一轮等验证的交付");
    assert.equal(runOf(snap, "run_20261201000000000vs001").delivery.verificationQueued, false, "验证已有结果：不排队");
    assert.equal(runOf(snap, "run_20261110120000000vr001").delivery.verificationQueued, false, "已退回的交付不算排队");
    assert.ok(gateCalls >= 1, "有验证在 pending 才读闸");

    // 闸被这一轮自己占着：在跑，不是排队。
    gate = { held: true, holderRunId: "run_20261110110000000vq002" };
    await model.refresh();
    snap = model.snapshot({ now: NOW });
    assert.deepEqual(
      [runOf(snap, "run_20261110110000000vq001").delivery.verificationQueued, runOf(snap, "run_20261110110000000vq002").delivery.verificationQueued],
      [true, false],
      "闸被自己占着的那一轮不算排队",
    );

    // 无人持闸：看见的是"没排队"（false），不是未知。
    gate = { held: false, holderRunId: null };
    await model.refresh();
    snap = model.snapshot({ now: NOW });
    assert.equal(runOf(snap, "run_20261110110000000vq001").delivery.verificationQueued, false);

    // 闸被别人有效持着、但**没有"本轮在等闸"的证据**（验证器按开关绕过闸的情形）：
    // 不说"排队中"，说"待结果"。
    gate = { held: true, holderRunId: "run_someone_else" };
    const noEvidenceModel = createOwnerReadModel({
      runDir: s.runDir,
      io: {
        verificationGate: async () => gate,
        verificationWaiter: async () => false,
      },
    });
    await noEvidenceModel.refresh();
    const noEvidence = noEvidenceModel.snapshot({ now: NOW });
    assert.equal(runOf(noEvidence, "run_20261110110000000vq001").delivery.verificationQueued, false, "没有在等闸的证据：不说排队");
    assert.equal(runOf(noEvidence, "run_20261110110000000vq001").delivery.verificationPending, true, "但验证确实还没有结果：待结果");

    // 没有任何"在等闸"证据来源（没注入等待者读者）：排队是"没观测"（null），不是"没排队"。
    const noWaiterReaderModel = createOwnerReadModel({
      runDir: s.runDir,
      io: { verificationGate: async () => gate },
    });
    await noWaiterReaderModel.refresh();
    const noWaiterReader = noWaiterReaderModel.snapshot({ now: NOW });
    assert.equal(runOf(noWaiterReader, "run_20261110110000000vq001").delivery.verificationQueued, null, "没有等待者读者：排队没观测");

    // 读闸失败：如实 null，其余事实照常。
    const brokenModel = createOwnerReadModel({
      runDir: s.runDir,
      io: { verificationGate: async () => { throw new Error("gate unreadable"); } },
    });
    await brokenModel.refresh();
    const broken = brokenModel.snapshot({ now: NOW });
    assert.equal(runOf(broken, "run_20261110110000000vq001").delivery.verificationQueued, null, "查不了闸：null，不当作没排队");
    assert.equal(runOf(broken, "run_20261110110000000vq001").delivery.verification.status, "pending", "交付其余事实不受影响");

    // 没有验证在 pending 的运行集合里不读闸（省一次机器状态读取）。
    const settledStore = makeStore();
    try {
      settledStore.writeProject(ALPHA);
      settledStore.write(settledStore.bucket(ALPHA.slug), "run_20261110000000000st001", completedEvents("run_20261110000000000st001"));
      let settledGateCalls = 0;
      const settledModel = createOwnerReadModel({
        runDir: settledStore.runDir,
        io: { verificationGate: async () => { settledGateCalls += 1; return { held: true, holderRunId: "x" }; } },
      });
      await settledModel.refresh();
      assert.equal(settledGateCalls, 0, "没有等验证的交付就不读闸");
    } finally {
      settledStore.cleanup();
    }
  } finally {
    s.cleanup();
  }
});

test("第 255 批续修：排队看的是闸自己的'有效持有'判定（过期/超上限的租约不算），且每轮刷新只读一次闸", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    // 两个验证都没结果的交付：同一轮刷新里，闸最多读一次。
    for (const runId of ["run_20261120100000000qa001", "run_20261120100000000qa002"]) {
      const b = deliveryRun(runId);
      created(b, T0 + 6000, runId);
      s.write(s.bucket(ALPHA.slug), runId, b.events);
    }
    // 原始验证已有结果、重新验证还没结果：同样占这把闸（第 255 批续修）。
    const reverifyRunId = "run_20261120100000000qb001";
    const reverifyRun = deliveryRun(reverifyRunId);
    created(reverifyRun, T0 + 6000, reverifyRunId);
    outcome(reverifyRun, T0 + 7000, reverifyRunId, "passed");
    reverifyRun.clock(T0 + 8000).add("run.delivery_reverification_requested", {
      delivery: ref(reverifyRunId), deliveryCommit: DELIVERED, reason: "tooling_invalid",
    });
    s.write(s.bucket(ALPHA.slug), reverifyRunId, reverifyRun.events);
    const lease = (over = {}) => ({
      free: false,
      holder: { owner: "scripts/canonical-test.mjs", runId: "run_someone_else", startedAt: NOW - 120_000, heartbeatAt: NOW - 5_000, ageMs: 5_000, ...over },
    });
    let current = lease();
    let statusCalls = 0;
    const waiters = new Set(["run_20261120100000000qa001", "run_20261120100000000qa002", reverifyRunId]);
    const model = createOwnerReadModel({
      runDir: s.runDir,
      io: {
        verificationGate: () => readVerificationGateFact({
          createGate: () => ({ status: async () => { statusCalls += 1; return current; } }),
          now: NOW,
        }),
        verificationWaiter: async (runId) => waiters.has(runId),
      },
    });
    await model.refresh();
    let snap = model.snapshot({ now: NOW });
    assert.equal(runOf(snap, "run_20261120100000000qa001").delivery.verificationQueued, true, "心跳新鲜、未到持闸上限：有效持有");
    assert.equal(runOf(snap, reverifyRunId).delivery.verification.status, "passed", "夹具前提：原始验证已有结果");
    assert.equal(runOf(snap, reverifyRunId).delivery.verification.reverify.status, "pending", "夹具前提：重新验证还没有结果");
    assert.equal(runOf(snap, reverifyRunId).delivery.verificationQueued, true, "重新验证同样排在这把闸后面");
    assert.equal(runOf(snap, reverifyRunId).delivery.verificationPending, true, "重新验证还没有结果：待结果");
    assert.equal(statusCalls, 1, "两个待验证交付：这一轮合计只读一次闸");
    await model.refresh();
    assert.equal(statusCalls, 2, "下一轮再读一次（不是每行一次）");

    // 只有重新验证在等：同样要读闸（复验也占这把闸）。
    const onlyReverifyStore = makeStore();
    try {
      onlyReverifyStore.writeProject(ALPHA);
      const runId = "run_20261120100000000qc001";
      const b = deliveryRun(runId);
      created(b, T0 + 6000, runId);
      outcome(b, T0 + 7000, runId, "passed");
      b.clock(T0 + 8000).add("run.delivery_reverification_requested", {
        delivery: ref(runId), deliveryCommit: DELIVERED, reason: "tooling_invalid",
      });
      onlyReverifyStore.write(onlyReverifyStore.bucket(ALPHA.slug), runId, b.events);
      let calls = 0;
      const onlyReverifyModel = createOwnerReadModel({
        runDir: onlyReverifyStore.runDir,
        io: {
          verificationGate: () => readVerificationGateFact({
            createGate: () => ({ status: async () => { calls += 1; return lease(); } }),
            now: NOW,
          }),
          verificationWaiter: async () => true,
        },
      });
      await onlyReverifyModel.refresh();
      assert.equal(calls, 1, "只有复验在等时也读闸");
      assert.equal(runOf(onlyReverifyModel.snapshot({ now: NOW }), runId).delivery.verificationQueued, true);
    } finally {
      onlyReverifyStore.cleanup();
    }

    // 心跳超过闸自己的回收阈值：租约过期，不算有效持有。
    current = lease({ heartbeatAt: NOW - 5 * 60_000, ageMs: 5 * 60_000 });
    await model.refresh();
    snap = model.snapshot({ now: NOW });
    assert.equal(runOf(snap, "run_20261120100000000qa001").delivery.verificationQueued, false, "过期租约：没人有效持闸");

    // 单次持闸硬上限过了：即使心跳新鲜也按弃置处理（与闸自己的 acquire 同一条判定）。
    current = lease({ startedAt: NOW - 200 * 60_000, heartbeatAt: NOW - 1_000, ageMs: 1_000 });
    await model.refresh();
    snap = model.snapshot({ now: NOW });
    assert.equal(runOf(snap, "run_20261120100000000qa001").delivery.verificationQueued, false, "超过 MAX_HOLD_MS：不算有效持有");

    // 租约损坏：读到的内容坏掉 = 这一轮"没读到"（与闸对损坏租约的宽限口径一致），
    // 排队事实给 null（没观测），不给 false。
    current = { free: false, corrupt: true, holder: null };
    await model.refresh();
    snap = model.snapshot({ now: NOW });
    assert.equal(runOf(snap, "run_20261120100000000qa001").delivery.verificationQueued, null, "损坏租约不当作可判定的排队结果");

    // 读文件失败（status 的 unreadable）：同样是"没观测"。
    current = { free: false, unreadable: true, holder: null };
    await model.refresh();
    snap = model.snapshot({ now: NOW });
    assert.equal(runOf(snap, "run_20261120100000000qa001").delivery.verificationQueued, null, "读失败不当作可判定的排队结果");
  } finally {
    s.cleanup();
  }
});

// 第 255 批续修 3：同一运行的**独立提交检查**在等闸 ≠ 交付验证在排队。看板走与 CLI
// 同一个证据读取器：只有交付验证 / 复验的 owner 写的等待者标记才被采信。
test("第 255 批续修 3：等闸标记分检查种类——同一 run 的独立提交检查等闸时不说'验证排队中'", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const runId = "run_20261121000000000qa001";
    const b = deliveryRun(runId);
    created(b, T0 + 6000, runId);
    s.write(s.bucket(ALPHA.slug), runId, b.events);
    const gate = { free: false, holder: { owner: "scripts/canonical-test.mjs", runId: "run_someone_else", startedAt: NOW - 120_000, heartbeatAt: NOW - 5_000 } };
    const markerDir = mkdtempSync(join(tmpdir(), "wao-facts-waiter-"));
    const markerPath = join(markerDir, "verification-waiter.json");
    const writeMarker = (owner) => writeFileSync(markerPath,
      JSON.stringify({ schemaVersion: 1, runId, owner, startedAt: NOW - 60_000, heartbeatAt: NOW - 5_000 }), "utf8");
    const model = createOwnerReadModel({
      runDir: s.runDir,
      io: {
        verificationGate: () => readVerificationGateFact({ createGate: () => ({ status: async () => gate }), now: NOW }),
        // 真实的证据读取器 + 真实文件；只把标记位置指到临时目录。
        verificationWaiter: (id) => readVerificationWaiterFact(id, { markerPath, now: NOW }),
      },
    });
    try {
      // 同一 run 的独立提交检查在等闸：不算交付验证在排队，只说"待结果"。
      writeMarker("runVerifyCommit");
      await model.refresh();
      let snap = model.snapshot({ now: NOW });
      assert.equal(runOf(snap, runId).delivery.verificationQueued, false, "独立提交检查等闸：不报排队");
      assert.equal(runOf(snap, runId).delivery.verificationPending, true, "验证确实还没有结果：待结果");

      // 同一 run 的交付验证在等闸：报排队。
      writeMarker("RunManager._verifyDeliveryResult");
      await model.refresh();
      snap = model.snapshot({ now: NOW });
      assert.equal(runOf(snap, runId).delivery.verificationQueued, true, "交付验证在等闸：排队中");

      // 复验在等闸：同样算。
      writeMarker("runDeliveryReverify");
      await model.refresh();
      snap = model.snapshot({ now: NOW });
      assert.equal(runOf(snap, runId).delivery.verificationQueued, true, "复验在等闸：排队中");
    } finally {
      rmSync(markerDir, { recursive: true, force: true });
    }
  } finally {
    s.cleanup();
  }
});
