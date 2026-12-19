// test/application/ownerReadModel.test.js
//
// 第 140a 批（决定 0131）：Owner 看板的共享读模型 + 标题/任务类型派生 + 派发端
// 类型固化。
//
// 夹具纪律：运行目录、转录、租约文件全部建在 os.tmpdir() 下，绝不读仓库的
// runs/；读模型的真实落盘面一律显式 runDir 注入。续修夹具在 tmpdir 里建一次性
// Git 仓库与链接工作树（与 test/run-lifecycle/runContinueInheritedDelivery.test.js
// 同形）。派发类用例全部是假 backend（零真实 worker、零 token）。
//
// 进程内跑 runner 入口时 stdin / stdout 都走注入缝：node --test 的子进程是拿标准
// 输出给父进程报测试结果的（二进制通道），既不能往真 stdout 写，也不能把它换成
// 空函数——后者会把恰好在这段时间上报的用例整条丢掉（既不算过也不算红）。
//
// 覆盖面（每条声称对应一个能证伪它的用例）：
//   - 冷普查：项目桶 + 旧平铺 + 特殊桶；项目名来自 .project.json
//   - 同 runId 两处：字节相同去重、不同为 conflict、有一份读不到整份不可用
//   - 增量：只重读文件身份（大小、mtime、ctime、ino）有变化的文件；同长改写并恢复
//     mtime 也认得出；新增、删除、移桶；批间让出事件循环
//   - 读不到（完整行里的坏 JSON、空文件、读失败、stat 失败）如实 unknown；未写完的
//     半行尾不算损坏；枚举用严格模式，失败时上一份索引原样保留
//   - terminalAt 与 state 取同一条终态事件；活性四值 + unknown 与两个常量边界；
//     progress 只认实质动作；坏租约不拖垮快照
//   - stage：starting（accepted/spawned）、active、terminal、stage_unknown
//   - 标题：第一个非空行（跳过围栏与分隔线）、取最后一条绑定 prompt.sent、
//     先脱敏后截断、80 字帽、会审拼接后的 prompt 取任务书首行
//   - 类型：判定顺序、非法标签值、auditor、续修与 retry 的传播（含只有标签的旧
//     生图运行）、retryOf、会审席、runner 启动失败
//   - laneId / roleId 必须符合身份字母表；快照对象里没有任何路径

import { test } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync,
} from "node:fs";
import { appendFile, readFile, stat as fsStat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { rmrfRetry } from "../_rmrfHelper.mjs";
import {
  OWNER_LIVENESS_VALUES,
  OWNER_PROCESS_WINDOW_SECONDS,
  OWNER_PROGRESS_WINDOW_SECONDS,
  OWNER_STAGE_VALUES,
  OWNER_TITLE_BASES,
  OWNER_TITLE_MAX_CHARS,
  OWNER_BRANCH_REFRESH_MS,
  createOwnerReadModel,
  deriveOwnerTaskType,
  deriveOwnerTitle,
  foldAbsolutePaths,
  deriveOwnerTitleFacts,
  modelRequestFactsForRun,
} from "../../src/application/ownerReadModel.js";
import { execGitReadOnly } from "../../src/application/runBranches.js";
import { consultSeatsArrived, deriveOwnerAttention, selectOwnerWorkers } from "../../src/application/ownerAttention.js";
// 第 335 批：续接轮提示的写侧——标题派生跳过的前言行的唯一定义在这里（写读同源）。
import { CONSULT_RESUME_PROMPT_FIRST_LINE, buildConsultResumePrompt } from "../../src/application/consultLineage.js";
import { diagnoseFailure } from "../../src/diagnosis.js";
import {
  findState,
  findStateEvidence,
  inheritableOwnerTaskType,
  OWNER_TASK_TYPES,
  parseTags,
  persistedOwnerTaskType,
  readTranscript,
} from "../../src/transcript.js";
import { secondsSinceLastEffect } from "../../src/application/runQuietAdvisory.js";
import { redactSecretShapes } from "../../src/secretRedaction.js";
import { listProjectRecords, listTranscriptsDeep, resolveTranscriptPath } from "../../src/projectBuckets.js";
import { RunManager } from "../fixtures/runManagerWithHandle.js";
import { runBackground, runMain } from "../../src/backgroundRunner.js";
import { dispatchRun as dispatchRunService } from "../../src/application/runDispatch.js";
import { loadLanesConfig } from "../../src/dispatchResolution.js";
import { continueRun as continueRunService } from "../../src/application/runContinue.js";
import { registryFromDoc, makeLaneFactsHandle } from "../../src/registry.js";

// 第 266 批：派发/续接服务接**入口合成的注册表句柄**（服务不再读盘）。测试入口=本
// 包装器：把盘上路径用同一个合成器换成句柄（车道表取本安装表，与改前缺省读法同一份）。
const withRegistryHandle = (input, service) => (input.registryPath && !input.registry
  ? service({ ...input, registry: registryFromDoc(JSON.parse(readFileSync(input.registryPath, "utf8")), loadLanesConfig()) })
  : service(input));
const dispatchRun = (input) => withRegistryHandle(input, dispatchRunService);
const continueRun = (input) => withRegistryHandle(input, continueRunService);
import { runConsult } from "../../src/application/consultService.js";
import { retryCommand } from "../../src/commands/lifecycle.js";

// ===== 夹具 =====

const T0 = Date.parse("2026-11-24T10:00:00.000Z");
const NOW = Date.parse("2026-11-24T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const jsonl = (events) => `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;

const ALPHA = { slug: "alpha-11111111", name: "alpha", key: "D:\\repos\\alpha" };
const BETA = { slug: "beta-22222222", name: "beta project", key: "D:\\repos\\beta" };
const CWD = "D:\\repos\\alpha";
/** 派发事实里的绝对路径全集——任何一个出现在快照字符串里都算泄漏。 */
const PRIVATE_PATHS = [ALPHA.key, BETA.key, CWD];

const projectFact = (p) => ({ kind: "project", rulesVersion: "td190-r3", key: p.key, bucket: p.slug });
const SCRATCH_FACT = { kind: "scratch", rulesVersion: "td190-r3", key: "_scratch" };
const SANDBOX_FACT = {
  kind: "sandbox", rulesVersion: "td190-r3", key: "_sandbox", harness: "codex", worktreeName: "wt", repoHint: "repo",
};

function makeStore() {
  const base = mkdtempSync(join(tmpdir(), "wao-owner-read-model-"));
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
    lease(runId, body) {
      writeFileSync(join(runDir, `.owner-${runId}`), typeof body === "string" ? body : JSON.stringify(body), "utf8");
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

/** 派发头：background_submitted → pending → run.started → prompt.sent（都从 at 起算）。 */
function head(b, o = {}) {
  const at = o.at ?? T0;
  const prompt = o.prompt ?? "# 标准运行\n正文";
  const role = o.role === undefined ? "coder" : o.role;
  b.clock(at).add("run.background_submitted", {
    background: true,
    cwd: o.cwd ?? CWD,
    deliveryRequested: o.deliveryRequested ?? false,
    ...(o.project === null ? {} : { project: o.project ?? projectFact(ALPHA) }),
    ...(o.parentRunId ? { continuation: true, parentRunId: o.parentRunId, rootRunId: o.parentRunId } : {}),
  });
  b.add("run.state_change", { from: null, to: "pending", reason: "background_spawned" });
  if (o.noStarted) return b;
  b.clock(at + 1000).add("run.started", {
    backend: "claude-code",
    cwd: o.cwd ?? CWD,
    model: { id: "glm-5.3" },
    providerKey: null,
    ...(o.worktreePath ? { worktreePath: o.worktreePath, worktreeBranch: `wao/${b.runId}` } : {}),
    ...(role ? {
      laneId: o.laneId ?? "glm-pro", roleId: role, resolvedFrom: "explicit",
      rolePin: { systemPrompt: `config/roles/${role}.md`, sha256: "a".repeat(64) },
    } : {}),
    ...(o.tags ? { tags: o.tags } : {}),
    ...(o.taskType !== undefined ? { taskType: o.taskType } : {}),
    ...(o.retryOf !== undefined ? { retryOf: o.retryOf } : {}),
  });
  if (o.noPrompt) return b;
  b.clock(at + 2000).add("prompt.sent", { prompt });
  return b;
}

/** worker 起跑：session.created → run.submitted → submitted → running（都不是实质动作）。 */
function working(b, { at }) {
  b.clock(at).add("session.created", { backend: "claude-code", backendSessionId: "proc_4242", serveUrl: null });
  b.add("run.submitted", {});
  b.add("run.state_change", { from: "pending", to: "submitted", reason: "spawned" });
  b.clock(at + 10).add("run.state_change", { from: "submitted", to: "running", reason: "first_event" });
}

function effect(b, { at }) {
  b.clock(at).add("run.event", { kind: "message", role: "assistant", parts: [{ type: "text", text: "done work" }] });
}

function runtimeActivity(b, { at, status = "process_active" }) {
  b.clock(at).add("run.event", { kind: "runtime_activity", status });
}

function terminal(b, { at, state = "completed" }) {
  const fact = { completed: "run.completed", failed: "run.error", aborted: "run.aborted" }[state];
  b.clock(at).add(fact, state === "failed" ? { phase: "wait", error: "boom" } : {});
  b.add("run.state_change", { from: "running", to: state, reason: state });
}

/** 一个 completed 的后台派发运行（项目桶内）。 */
function completedEvents(runId, o = {}) {
  const at = o.at ?? T0;
  const b = builder(runId);
  head(b, { at, ...o });
  working(b, { at: at + 3000 });
  effect(b, { at: at + 4000 });
  terminal(b, { at: at + 5000 });
  return b.events;
}

/** 一个在跑的运行：实质动作与 runtime_activity 的时刻由用例指定。 */
function runningEvents(runId, { submittedAt = NOW - 10 * 60_000, effectAt, activityAt, activityStatus } = {}) {
  const b = builder(runId);
  head(b, { at: submittedAt, prompt: "# 在跑" });
  working(b, { at: submittedAt + 1000 });
  if (effectAt !== undefined) effect(b, { at: effectAt });
  if (activityAt !== undefined) runtimeActivity(b, { at: activityAt, status: activityStatus });
  return b.events;
}

const runOf = (snapshot, runId) => {
  const run = snapshot.runs.find((r) => r.runId === runId);
  assert.ok(run, `快照里应有 ${runId}`);
  return run;
};

/** 计数的读模型 IO：readFile 逐路径记账，返回原始字节（与生产读法同形）。 */
function countingIo(extra = {}) {
  const reads = [];
  const io = {
    readFile: async (p) => {
      reads.push(p);
      return readFile(p);
    },
    ...extra,
  };
  return { io, reads };
}

// ===== 1. 冷普查与项目列表 =====

test("listProjectRecords：每个桶一条 { slug, displayName, reserved }，不带 key；特殊桶 reserved；记录损坏不抛", () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    mkdirSync(s.bucket("_sandbox"), { recursive: true });
    mkdirSync(s.bucket("broken-00000000"), { recursive: true });
    writeFileSync(join(s.bucket("broken-00000000"), ".project.json"), "{not json", "utf8");
    const records = listProjectRecords(s.runDir);
    assert.deepEqual(records, [
      { slug: "_sandbox", displayName: null, reserved: true },
      { slug: ALPHA.slug, displayName: ALPHA.name, reserved: false },
      { slug: "broken-00000000", displayName: null, reserved: false },
    ]);
    assert.ok(!JSON.stringify(records).includes("repos"), "项目记录里的 key 是绝对路径，不得外泄");
    // 空存储：没有桶就没有记录。
    assert.deepEqual(listProjectRecords(join(s.base, "nope")), []);
  } finally {
    s.cleanup();
  }
});

test("冷普查：项目桶、旧平铺、特殊桶全部入册；项目名来自 .project.json；快照只给 slug 与 name", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    s.writeProject(BETA);
    s.write(s.bucket(ALPHA.slug), "run_a1", completedEvents("run_a1"));
    s.write(s.bucket(BETA.slug), "run_b1", completedEvents("run_b1", { project: BETA }));
    s.write(s.bucket("_scratch"), "run_s1", completedEvents("run_s1", { project: SCRATCH_FACT }));
    s.write(s.bucket("_sandbox"), "run_x1", completedEvents("run_x1", { project: SANDBOX_FACT }));
    // 旧平铺：位置没有桶，归属只看运行自己的第一个项目事实。
    s.write(s.runDir, "run_flat1", completedEvents("run_flat1"));

    const model = createOwnerReadModel({ runDir: s.runDir });
    assert.deepEqual(model.snapshot({ now: NOW }), { generatedAt: iso(NOW), projects: [], runs: [], consults: [] }, "未 refresh 前是空快照");
    assert.equal(model.resolveRun("run_a1"), null, "首次 refresh 完成前一律 null（服务端要先等冷普查）");
    const result = await model.refresh();
    assert.deepEqual(result, { scanned: 5, reread: 5, added: 5, removed: 0, moved: 0, unreadable: 0 });
    const snap = model.snapshot({ now: NOW });
    assert.equal(snap.generatedAt, iso(NOW));
    assert.deepEqual(snap.consults, [], "没有会审组记录就没有会审");
    // 第 140b 批：项目多两键——仓库是否可观测、分支观测时刻；140b 修正轮再加会审目录
    // 是否可列。这些项目没有请求交付的运行，不枚举分支，所以是 unknown / 未观测。
    assert.deepEqual(snap.projects, [
      { slug: "_sandbox", name: null, repo: "unknown", branchesObservedAt: null, consultRecords: "available" },
      { slug: "_scratch", name: null, repo: "unknown", branchesObservedAt: null, consultRecords: "available" },
      { slug: ALPHA.slug, name: ALPHA.name, repo: "unknown", branchesObservedAt: null, consultRecords: "available" },
      { slug: BETA.slug, name: BETA.name, repo: "unknown", branchesObservedAt: null, consultRecords: "available" },
    ]);
    assert.deepEqual(snap.runs.map((r) => r.runId), ["run_a1", "run_b1", "run_flat1", "run_s1", "run_x1"], "按 runId 稳定排序");
    assert.deepEqual(runOf(snap, "run_a1").project, { slug: ALPHA.slug, name: ALPHA.name });
    assert.deepEqual(runOf(snap, "run_flat1").project, { slug: ALPHA.slug, name: ALPHA.name }, "平铺运行的项目来自事实里的 bucket");
    assert.deepEqual(runOf(snap, "run_b1").project, { slug: BETA.slug, name: BETA.name });
    assert.deepEqual(runOf(snap, "run_s1").project, { slug: "_scratch", name: null });
    assert.deepEqual(runOf(snap, "run_x1").project, { slug: "_sandbox", name: null });

    const a1 = runOf(snap, "run_a1");
    assert.equal(a1.availability, "ok");
    assert.equal(a1.agentId, "coder_hq");
    assert.equal(a1.laneId, "glm-pro");
    assert.equal(a1.roleId, "coder");
    assert.equal(a1.readOnly, false);
    assert.equal(a1.deliveryRequested, false);
    assert.equal(a1.state, "completed");
    assert.equal(a1.terminal, true);
    assert.equal(a1.startedAt, iso(T0 + 1000), "startedAt 取 run.started 自己的时间");
    assert.equal(a1.terminalAt, iso(T0 + 5000));
    assert.equal(a1.title, "标准运行");
    assert.equal(a1.titleBasis, "heading");
    assert.equal(a1.taskType, "code");
    assert.equal(a1.typeBasis, "role");
    assert.equal(a1.liveness, "terminal");
    assert.equal(a1.stage, "terminal");
    assert.equal(a1.lastEffectAt, iso(T0 + 4000));
    assert.equal(a1.quietSince, iso(T0 + 4000), "有过实质动作：静默起点就是最后一次动作");
    assert.equal(a1.retryOf, null);
    assert.equal(a1.parentRunId, null);

    // resolveRun：内部定位只给服务端，并带上 availability；特殊桶与平铺都定位得到。
    assert.deepEqual(model.resolveRun("run_a1"), {
      runId: "run_a1", availability: "ok", transcriptPath: join(s.bucket(ALPHA.slug), "run_a1.jsonl"), bucket: ALPHA.slug,
    });
    assert.deepEqual(model.resolveRun("run_flat1"), {
      runId: "run_flat1", availability: "ok", transcriptPath: join(s.runDir, "run_flat1.jsonl"), bucket: null,
    });
    assert.equal(model.resolveRun("run_nope"), null, "不在这个运行目录的枚举结果里 → null");
    assert.equal(model.resolveRun("../escape"), null, "非法 runId → null");
    assert.equal(model.resolveRun(42), null);
  } finally {
    s.cleanup();
  }
});

test("项目事实与位置不一致时以运行自己的事实为准；名字查不到就是 null，不编造", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    // 文件躺在 beta 目录，但事实说它属于 alpha；beta 桶没有 .project.json。
    mkdirSync(s.bucket(BETA.slug), { recursive: true });
    s.write(s.bucket(BETA.slug), "run_fact", completedEvents("run_fact"));
    // 平铺且第一个事件没有项目事实（更老的转录）。
    const b = builder("run_nofact");
    head(b, { project: null });
    terminal(b, { at: T0 + 3000 });
    s.write(s.runDir, "run_nofact", b.events);
    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.deepEqual(runOf(snap, "run_fact").project, { slug: ALPHA.slug, name: ALPHA.name });
    assert.deepEqual(runOf(snap, "run_nofact").project, null, "没有任何归属事实 → 不猜");
  } finally {
    s.cleanup();
  }
});

test("项目名进快照前过同一条安全链：脱敏、清控制字符、换行与制表符折成一个空格、限 80 字（.project.json 可手改）", async () => {
  const s = makeStore();
  try {
    const DIRTY = { slug: "dirty-66666666", name: "proj\u0007 ghp_abcdefghijklmnopqrstuvwxyz \u007f", key: "D:\\repos\\dirty" };
    const LONG = { slug: "long-77777777", name: "名".repeat(100), key: "D:\\repos\\long" };
    const FOLDED = { slug: "fold-99999999", name: "  my\t\tproject\n\n name \t", key: "D:\\repos\\fold" };
    // 两段"换行/制表符"被空格隔开：整个空白段只折成一个空格，不是两个。
    const SEGMENTS = { slug: "seg-aaaaaaaaaa", name: "alpha\r\n \t\r\nbeta", key: "D:\\repos\\seg" };
    // 项目显示名里带绝对路径（.project.json 可手改）：进快照前折成 …/最后一段。
    const PATHY = { slug: "pathy-cccccccccc", name: "D:\\private\\repos\\gamma", key: "D:\\repos\\gamma" };
    // 目录段含空格：后面还跟着分隔符就算目录的一部分（同一条安全链）。
    const PATHY2 = { slug: "pathy2-dddddddddd", name: "E:\\Acme Agent\\Temp\\notes.md", key: "D:\\repos\\pathy2" };
    s.writeProject(DIRTY);
    s.writeProject(LONG);
    s.writeProject(FOLDED);
    s.writeProject(SEGMENTS);
    s.writeProject(PATHY);
    s.writeProject(PATHY2);
    s.write(s.bucket(DIRTY.slug), "run_d1", completedEvents("run_d1", { project: DIRTY }));
    s.write(s.bucket(LONG.slug), "run_l1", completedEvents("run_l1", { project: LONG }));
    s.write(s.bucket(FOLDED.slug), "run_f1", completedEvents("run_f1", { project: FOLDED }));
    s.write(s.bucket(SEGMENTS.slug), "run_seg", completedEvents("run_seg", { project: SEGMENTS }));
    s.write(s.bucket(PATHY.slug), "run_pathy", completedEvents("run_pathy", { project: PATHY }));
    s.write(s.bucket(PATHY2.slug), "run_pathy2", completedEvents("run_pathy2", { project: PATHY2 }));
    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    const names = Object.fromEntries(snap.projects.map((p) => [p.slug, p.name]));
    assert.equal(names[DIRTY.slug], "proj\uFFFD [REDACTED] \uFFFD", "秘密形状整段替换、控制字符替换");
    assert.equal(names[LONG.slug], `${"名".repeat(79)}…`);
    assert.equal(names[FOLDED.slug], "my project name", "换行、制表符连同两侧空白折成一个空格");
    assert.equal(runOf(snap, "run_d1").project.name, "proj\uFFFD [REDACTED] \uFFFD", "运行条目里的项目名同样加工过");
    assert.equal(runOf(snap, "run_f1").project.name, "my project name");
    assert.equal(names[SEGMENTS.slug], "alpha beta", "alpha\\r\\n \\t\\r\\nbeta：整个空白段折成一个空格");
    assert.equal(runOf(snap, "run_seg").project.name, "alpha beta");
    assert.equal(names[PATHY.slug], "…/gamma", "项目显示名里的盘符绝对路径折成 …/最后一段");
    assert.equal(runOf(snap, "run_pathy").project.name, "…/gamma", "运行条目里的项目名同样折过");
    assert.equal(names[PATHY2.slug], "…/notes.md", "目录段含空格的盘符路径也整段折掉");
    assert.equal(runOf(snap, "run_pathy2").project.name, "…/notes.md");
    // 记录里没有名字 → null（listProjectRecords 原样给记录值；加工与"不编造"在读模型这层）。
    mkdirSync(s.bucket("noname-88888888"), { recursive: true });
    writeFileSync(join(s.bucket("noname-88888888"), ".project.json"), JSON.stringify({ key: "D:\\repos\\x", slug: "noname-88888888" }), "utf8");
    const again = createOwnerReadModel({ runDir: s.runDir });
    await again.refresh();
    assert.equal(again.snapshot({ now: NOW }).projects.find((p) => p.slug === "noname-88888888").name, null);
  } finally {
    s.cleanup();
  }
});

// ===== 2. 同一 runId 出现在两处 =====

test("同一 runId 两处且内容相同：去重为一个运行，定位取桶优先、字典序最小；不计 added 两次", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    s.writeProject(BETA);
    const events = completedEvents("run_dup");
    s.write(s.bucket(BETA.slug), "run_dup", events);
    s.write(s.bucket(ALPHA.slug), "run_dup", events);
    s.write(s.runDir, "run_dup", events);
    const model = createOwnerReadModel({ runDir: s.runDir });
    const result = await model.refresh();
    assert.equal(result.added, 1, "一个运行，不是三个");
    assert.equal(result.scanned, 3);
    assert.equal(result.reread, 3);
    const snap = model.snapshot({ now: NOW });
    assert.equal(snap.runs.length, 1);
    assert.equal(runOf(snap, "run_dup").availability, "ok");
    assert.deepEqual(model.resolveRun("run_dup"), {
      runId: "run_dup", availability: "ok",
      transcriptPath: join(s.bucket(ALPHA.slug), "run_dup.jsonl"), bucket: ALPHA.slug,
    }, "桶优先于平铺，桶之间取字典序最小");
  } finally {
    s.cleanup();
  }
});

test("同一 runId 两处且内容不同：conflict——快照里不可用、不选其一；conflict 消失后恢复", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    s.writeProject(BETA);
    s.write(s.bucket(ALPHA.slug), "run_tw", completedEvents("run_tw"));
    s.write(s.bucket(BETA.slug), "run_tw", completedEvents("run_tw", { project: BETA, prompt: "# 另一份内容" }));
    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    let snap = model.snapshot({ now: NOW });
    const tw = runOf(snap, "run_tw");
    assert.equal(tw.availability, "conflict");
    assert.equal(tw.project, null, "两处可能属于不同项目 → 不选");
    assert.equal(tw.liveness, "unknown");
    assert.equal(tw.stage, "stage_unknown");
    assert.equal(tw.title, null);
    assert.equal(tw.state, null);
    assert.equal(model.resolveRun("run_tw"), null, "conflict 不给定位");

    // 两份改回相同 → 恢复可用（只重读改过的那一份）。
    const { io, reads } = countingIo();
    const model2 = createOwnerReadModel({ runDir: s.runDir, io });
    await model2.refresh();
    reads.length = 0;
    s.write(s.bucket(BETA.slug), "run_tw", completedEvents("run_tw"));
    await model2.refresh();
    assert.equal(reads.length, 1, "只有被改写的那一份重读");
    snap = model2.snapshot({ now: NOW });
    assert.equal(runOf(snap, "run_tw").availability, "ok");
    assert.deepEqual(model2.resolveRun("run_tw"), {
      runId: "run_tw", availability: "ok",
      transcriptPath: join(s.bucket(ALPHA.slug), "run_tw.jsonl"), bucket: ALPHA.slug,
    });

    // 删掉主位置那一份（alpha）：只剩 beta 那份——它上一轮刚被读过、内容与 alpha 相同，
    // 事实已经在索引里，所以这一轮不读任何文件也仍然可用。
    rmSync(join(s.bucket(ALPHA.slug), "run_tw.jsonl"));
    reads.length = 0;
    const again = await model2.refresh();
    assert.deepEqual(
      { added: again.added, removed: again.removed, moved: again.moved },
      { added: 0, removed: 0, moved: 0 },
      "少了一个孪生副本不算运行被删或被移",
    );
    assert.equal(reads.length, 0, "剩下的那份没变：不重读");
    snap = model2.snapshot({ now: NOW });
    assert.equal(runOf(snap, "run_tw").availability, "ok");
    assert.equal(model2.resolveRun("run_tw").bucket, BETA.slug);
  } finally {
    s.cleanup();
  }
});

test("同一 runId 两处、其中一份读不出：整份按读不到处理（不比内容就不择一），也不算 conflict；resolveRun 不给定位", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    s.writeProject(BETA);
    s.write(s.bucket(ALPHA.slug), "run_tu", completedEvents("run_tu"));
    mkdirSync(s.bucket(BETA.slug), { recursive: true });
    writeFileSync(join(s.bucket(BETA.slug), "run_tu.jsonl"), "{\"seq\":1,\"type\":\n", "utf8");
    const model = createOwnerReadModel({ runDir: s.runDir });
    const result = await model.refresh();
    assert.equal(result.unreadable, 1);
    const tu = runOf(model.snapshot({ now: NOW }), "run_tu");
    assert.equal(tu.availability, "unreadable");
    assert.equal(tu.liveness, "unknown");
    // 多个位置里有一份读不到：不给定位——服务端若只读那可读的一份，等于替它选了一边。
    assert.equal(model.resolveRun("run_tu"), null, "多副本里有一份读不到 → null");
  } finally {
    s.cleanup();
  }
});

test("按原始字节比内容：两份只在非法 UTF-8 字节上不同的副本是 conflict，不是同一份", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    mkdirSync(s.bucket(BETA.slug), { recursive: true });
    // 把标题里那个 "@" 换成一个非法的 UTF-8 字节：解码后都是 U+FFFD，字节不同。
    const text = jsonl(completedEvents("run_b1", { prompt: "# 标@题\n正文" }));
    const at = text.indexOf("@");
    assert.equal(at, text.lastIndexOf("@"), "夹具前提：@ 只出现一次");
    assert.ok(at > 0, "夹具前提：标题里确实有这个占位字符");
    const withByte = (byte) => Buffer.concat([
      Buffer.from(text.slice(0, at), "utf8"),
      Buffer.from([byte]),
      Buffer.from(text.slice(at + 1), "utf8"),
    ]);
    const a = join(s.bucket(ALPHA.slug), "run_b1.jsonl");
    const b = join(s.bucket(BETA.slug), "run_b1.jsonl");
    writeFileSync(a, withByte(0xff));
    writeFileSync(b, withByte(0xfe));
    assert.equal(withByte(0xff).length, withByte(0xfe).length, "夹具前提：两份字节数相同");
    assert.equal(withByte(0xff).toString("utf8"), withByte(0xfe).toString("utf8"), "夹具前提：解码成文本后逐字相同");

    const model = createOwnerReadModel({ runDir: s.runDir });
    const result = await model.refresh();
    assert.equal(result.unreadable, 0, "两份各自都读得出（只是内容不同）");
    const run = runOf(model.snapshot({ now: NOW }), "run_b1");
    assert.equal(run.availability, "conflict", "字节不同就是不同的两份");
    assert.equal(run.title, null);

    // 非法字节相同的两份 → 同一份（去重）。
    writeFileSync(b, withByte(0xff));
    await model.refresh();
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_b1").availability, "ok");
  } finally {
    s.cleanup();
  }
});

// ===== 3. 增量 =====

test("增量：只重读文件身份（大小、mtime、ctime、ino）有变化的文件；新增与删除各自计数", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const f1 = s.write(s.bucket(ALPHA.slug), "run_i1", completedEvents("run_i1"));
    const f2 = s.write(s.bucket(ALPHA.slug), "run_i2", completedEvents("run_i2"));
    const f3 = s.write(s.bucket(ALPHA.slug), "run_i3", completedEvents("run_i3"));
    const { io, reads } = countingIo();
    const model = createOwnerReadModel({ runDir: s.runDir, io });
    await model.refresh();
    assert.equal(reads.length, 3, "冷普查全读");

    // 什么都没变：一个都不重读。
    reads.length = 0;
    assert.deepEqual(await model.refresh(), { scanned: 3, reread: 0, added: 0, removed: 0, moved: 0, unreadable: 0 });
    assert.equal(reads.length, 0);

    // 追加一行（大小变）：只重读它，事实随之更新。
    await appendFile(f1, `${JSON.stringify({ seq: 99, ts: iso(T0 + 9000), type: "run.cleanup_done", runId: "run_i1", agentId: "coder_hq" })}\n`, "utf8");
    reads.length = 0;
    let result = await model.refresh();
    assert.equal(result.reread, 1);
    assert.deepEqual(reads, [f1]);
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_i1").terminalAt, iso(T0 + 5000), "终态之后追加的事件不改 terminalAt");

    // 同长度改写（大小不变，只动 mtime）：仍要重读，标题跟着变。
    const before = readFileSync(f2, "utf8");
    const after = before.replace("标准运行", "标准运走");
    assert.equal(Buffer.byteLength(after), Buffer.byteLength(before), "夹具前提：改写前后字节数相同");
    assert.notEqual(after, before);
    writeFileSync(f2, after, "utf8");
    utimesSync(f2, new Date(T0), new Date(NOW + 3_600_000));
    reads.length = 0;
    result = await model.refresh();
    assert.equal(result.reread, 1, "大小相同但 mtime 变了 → 重读");
    assert.deepEqual(reads, [f2]);
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_i2").title, "标准运走");

    // 新增一个运行。
    const f4 = s.write(s.bucket(ALPHA.slug), "run_i4", completedEvents("run_i4"));
    reads.length = 0;
    result = await model.refresh();
    assert.equal(result.added, 1);
    assert.equal(result.reread, 1);
    assert.deepEqual(reads, [f4]);
    assert.equal(model.snapshot({ now: NOW }).runs.length, 4);

    // 删除一个运行。
    rmSync(f3);
    result = await model.refresh();
    assert.equal(result.removed, 1);
    assert.equal(result.scanned, 3);
    assert.equal(model.snapshot({ now: NOW }).runs.length, 3);
    assert.equal(model.resolveRun("run_i3"), null);
  } finally {
    s.cleanup();
  }
});

test("增量：同长度改写后把 mtime 恢复成原值 → 下一轮仍然重读（文件身份含 ctime）", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const f1 = s.write(s.bucket(ALPHA.slug), "run_m1", completedEvents("run_m1"));
    // 先把 mtime 定成一个整数秒，后面才能逐纳秒恢复原值。
    const FIXED_SEC = Math.floor(T0 / 1000);
    utimesSync(f1, FIXED_SEC, FIXED_SEC);
    const fixed = statSync(f1, { bigint: true });
    assert.equal(fixed.mtimeNs, BigInt(FIXED_SEC) * 1_000_000_000n, "夹具前提：mtime 是整数秒");
    const { io, reads } = countingIo();
    const model = createOwnerReadModel({ runDir: s.runDir, io });
    await model.refresh();
    assert.equal(reads.length, 1);

    const before = readFileSync(f1, "utf8");
    const after = before.replace("标准运行", "标准运走");
    assert.equal(Buffer.byteLength(after), Buffer.byteLength(before), "夹具前提：改写前后字节数相同");
    writeFileSync(f1, after, "utf8");
    utimesSync(f1, FIXED_SEC, FIXED_SEC); // 把 mtime 恢复成原值
    const restored = statSync(f1, { bigint: true });
    assert.equal(restored.size, fixed.size, "夹具前提：大小没变");
    assert.equal(restored.mtimeNs, fixed.mtimeNs, "夹具前提：mtime 已逐纳秒恢复");
    assert.equal(restored.ino, fixed.ino, "夹具前提：还是同一个文件（ino 没变）");
    assert.notEqual(restored.ctimeNs, fixed.ctimeNs, "夹具前提：NTFS 的变更时间记下了这次改写");

    reads.length = 0;
    const result = await model.refresh();
    assert.equal(result.reread, 1, "大小、mtime、ino 都没变，靠 ctime 认出这次改写");
    assert.deepEqual(reads, [f1]);
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_m1").title, "标准运走", "事实跟着更新");
  } finally {
    s.cleanup();
  }
});

test("增量：移桶——同一 runId 换了位置算 moved，不算一删一增，项目与定位跟着变", async () => {
  const s = makeStore();
  try {
    s.writeProject(BETA);
    const b = builder("run_mv");
    head(b, { project: { ...projectFact(BETA), bucket: ALPHA.slug } });
    terminal(b, { at: T0 + 3000 });
    const flat = s.write(s.runDir, "run_mv", b.events);
    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    assert.equal(model.resolveRun("run_mv").bucket, null);

    const moved = join(s.bucket(BETA.slug), "run_mv.jsonl");
    renameSync(flat, moved);
    const result = await model.refresh();
    assert.deepEqual(result, { scanned: 1, reread: 1, added: 0, removed: 0, moved: 1, unreadable: 0 });
    const snap = model.snapshot({ now: NOW });
    assert.equal(snap.runs.length, 1);
    assert.equal(runOf(snap, "run_mv").availability, "ok");
    assert.deepEqual(model.resolveRun("run_mv"), { runId: "run_mv", availability: "ok", transcriptPath: moved, bucket: BETA.slug });
  } finally {
    s.cleanup();
  }
});

test("增量：按批读取，批与批之间让出事件循环", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    for (let i = 1; i <= 5; i += 1) s.write(s.bucket(ALPHA.slug), `run_y${i}`, completedEvents(`run_y${i}`));
    // 全部同步兑现的 IO：没有显式让出，宏任务一次都轮不到。stat 桩与生产同形（bigint）。
    const io = { readFile: async (p) => readFileSync(p), stat: async (p) => statSync(p, { bigint: true }) };
    const model = createOwnerReadModel({ runDir: s.runDir, batchSize: 2, io });
    // 探针：每次事件循环转到 check 阶段记一次；refresh 结束后停，免得它自己把进程吊住。
    let turns = 0;
    let probing = true;
    const probe = () => {
      if (!probing) return;
      turns += 1;
      setImmediate(probe);
    };
    setImmediate(probe);
    assert.equal(turns, 0);
    try {
      await model.refresh();
    } finally {
      probing = false;
    }
    // 5 个文件、每批 2 个：stat 与读取各 3 批，共 6 次让出。
    assert.ok(turns >= 6, `批间应让出事件循环（观察到 ${turns} 次）`);
  } finally {
    s.cleanup();
  }
});

test("并发 refresh 共用同一次普查：每个文件只读一次，两个调用方拿到同一份结果", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    s.write(s.bucket(ALPHA.slug), "run_c1", completedEvents("run_c1"));
    s.write(s.bucket(ALPHA.slug), "run_c2", completedEvents("run_c2"));
    const { io, reads } = countingIo();
    const model = createOwnerReadModel({ runDir: s.runDir, io });
    const [first, second] = await Promise.all([model.refresh(), model.refresh()]);
    assert.equal(first, second);
    assert.equal(reads.length, 2, "重叠的 refresh 不重复读文件");
    assert.equal(first.added, 2);
  } finally {
    s.cleanup();
  }
});

// ===== 4. 读不到 =====

test("读不到如实 unknown：完整行里的坏 JSON、空文件、非对象行、读失败各算一个 unreadable；修好后自愈", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const fBad = s.write(s.bucket(ALPHA.slug), "run_bad", completedEvents("run_bad"));
    writeFileSync(fBad, `${readFileSync(fBad, "utf8")}{"seq":99,"type":\n`, "utf8");
    const fEmpty = s.write(s.bucket(ALPHA.slug), "run_empty", []);
    const fNull = s.write(s.bucket(ALPHA.slug), "run_null", [null]);
    const fBusy = s.write(s.bucket(ALPHA.slug), "run_busy", completedEvents("run_busy"));
    s.write(s.bucket(ALPHA.slug), "run_ok", completedEvents("run_ok"));
    let failBusy = true;
    const { io } = countingIo({
      readFile: async (p) => {
        if (p === fBusy && failBusy) throw Object.assign(new Error("EBUSY stub"), { code: "EBUSY" });
        return readFile(p);
      },
    });
    const model = createOwnerReadModel({ runDir: s.runDir, io });
    let result = await model.refresh();
    assert.equal(result.unreadable, 4);
    assert.equal(result.added, 5, "读不到的运行同样入册（它在枚举结果里）");
    let snap = model.snapshot({ now: NOW });
    for (const [runId, file] of [["run_bad", fBad], ["run_empty", fEmpty], ["run_null", fNull], ["run_busy", fBusy]]) {
      const run = runOf(snap, runId);
      assert.equal(run.availability, "unreadable", runId);
      assert.equal(run.liveness, "unknown", runId);
      assert.equal(run.stage, "stage_unknown", runId);
      assert.equal(run.stageSince, null, runId);
      assert.equal(run.state, null, runId);
      assert.equal(run.terminal, null, runId);
      assert.equal(run.title, null, runId);
      assert.equal(run.titleBasis, null, runId);
      assert.equal(run.taskType, null, runId);
      assert.equal(run.typeBasis, null, runId);
      assert.equal(run.quietSince, null, runId);
      assert.deepEqual(run.project, { slug: ALPHA.slug, name: ALPHA.name }, `${runId}：位置事实仍可用`);
      // 只有一个位置、读不到：定位照给并标明 availability（不是 conflict，服务端读它时自行得到读失败）。
      assert.deepEqual(model.resolveRun(runId), { runId, availability: "unreadable", transcriptPath: file, bucket: ALPHA.slug }, runId);
    }
    assert.equal(runOf(snap, "run_ok").availability, "ok");

    // 共享读失败过去后（stat 没变也要重试）：只重读它，恢复可用。
    failBusy = false;
    result = await model.refresh();
    assert.equal(result.unreadable, 3);
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_busy").availability, "ok");
  } finally {
    s.cleanup();
  }
});

test("未写完的尾行不算损坏：只解析到最后一个换行；写完后下一轮重读；完整行里的坏 JSON 仍按读不到", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const complete = jsonl(runningEvents("run_h1", { effectAt: NOW - 1000 }));
    const tail = JSON.stringify({
      seq: 99, ts: iso(NOW - 500), type: "run.event", runId: "run_h1", agentId: "coder_hq",
      kind: "message", role: "assistant", parts: [{ type: "text", text: "second effect" }],
    });
    const half = tail.slice(0, Math.floor(tail.length / 2));
    const f1 = join(s.bucket(ALPHA.slug), "run_h1.jsonl");
    mkdirSync(s.bucket(ALPHA.slug), { recursive: true });
    writeFileSync(f1, `${complete}${half}`, "utf8"); // 追加到一半就被读到：末尾是没有换行的半行
    // 对照：坏 JSON 在一个完整行里（有换行结尾）。
    const f2 = join(s.bucket(ALPHA.slug), "run_h2.jsonl");
    writeFileSync(f2, `${complete.replace(/run_h1/g, "run_h2")}{"seq":99,"type":\n`, "utf8");
    // 对照：整个文件只有半行、一个换行都没有。
    const f3 = join(s.bucket(ALPHA.slug), "run_h3.jsonl");
    writeFileSync(f3, tail.slice(0, 20), "utf8");

    const model = createOwnerReadModel({ runDir: s.runDir });
    let result = await model.refresh();
    assert.equal(result.unreadable, 2, "只有两条对照读不到；半行尾的那份可用");
    const h1 = runOf(model.snapshot({ now: NOW }), "run_h1");
    assert.equal(h1.availability, "ok");
    assert.equal(h1.lastEffectAt, iso(NOW - 1000), "事实只到完整行为止");
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_h2").availability, "unreadable");
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_h3").availability, "unreadable");

    // 那一行写完（文件身份随之变化）→ 重读，新事件生效。
    await appendFile(f1, `${tail.slice(Math.floor(tail.length / 2))}\n`, "utf8");
    result = await model.refresh();
    assert.equal(result.unreadable, 2, "两条对照仍然读不到");
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_h1").lastEffectAt, iso(NOW - 500));
  } finally {
    s.cleanup();
  }
});

test("CRLF 转录：截到最后一个换行（含）再解析，完整前缀不因孤立的 \\r 被判读不到", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const events = completedEvents("run_cr");
    // CRLF 行尾，末尾再跟一个空行，然后是追加到一半的半行。
    const complete = `${events.map((e) => JSON.stringify(e)).join("\r\n")}\r\n\r\n`;
    const half = JSON.stringify({
      seq: 99, ts: iso(T0 + 9000), type: "run.cleanup_done", runId: "run_cr", agentId: "coder_hq",
    }).slice(0, 12);
    writeFileSync(join(s.bucket(ALPHA.slug), "run_cr.jsonl"), `${complete}${half}`, "utf8");
    // 对照：同一组事件用 LF 落盘（只有 runId 不同）。
    s.write(s.bucket(ALPHA.slug), "run_cr_lf", events.map((e) => ({ ...e, runId: "run_cr_lf" })));
    // 夹具前提：readTranscript 读同一份完整前缀，每条都是事件，没有多出来的孤立行。
    const prefixFile = join(s.base, "prefix.jsonl");
    writeFileSync(prefixFile, complete, "utf8");
    assert.equal((await readTranscript(prefixFile)).length, events.length);

    const model = createOwnerReadModel({ runDir: s.runDir });
    const result = await model.refresh();
    assert.equal(result.unreadable, 0);
    const snap = model.snapshot({ now: NOW });
    const strip = (runId) => {
      // lineageRootRunId 是"自己的 runId"（普通运行自成一根），随 runId 走，一并剔掉。
      const { runId: omitted, lineageRootRunId: omittedRoot, ...rest } = runOf(snap, runId);
      assert.equal(omittedRoot, runId, `${runId}：普通运行的谱系根就是自己`);
      return rest;
    };
    assert.equal(runOf(snap, "run_cr").availability, "ok");
    assert.deepEqual(strip("run_cr"), strip("run_cr_lf"), "CRLF + 半行尾 与 同一组事件的 LF 版本得到同样的事实");
  } finally {
    s.cleanup();
  }
});

test("stat 失败（非 ENOENT）：计入 unreadable 且不去读内容；同一运行的另一份不会被当成唯一可用档", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    s.writeProject(BETA);
    const events = completedEvents("run_s1");
    const f1 = s.write(s.bucket(ALPHA.slug), "run_s1", events);
    const f2 = s.write(s.bucket(BETA.slug), "run_s1", events);
    const denied = new Set();
    const { io, reads } = countingIo({
      stat: async (p) => {
        if (denied.has(p)) throw Object.assign(new Error("EACCES stub"), { code: "EACCES" });
        return statSync(p, { bigint: true });
      },
    });
    const model = createOwnerReadModel({ runDir: s.runDir, io });
    denied.add(f1);
    let result = await model.refresh();
    assert.equal(result.unreadable, 1);
    assert.deepEqual(reads, [f2], "只读了 stat 成功的那一份；stat 失败的文件不去读内容");
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_s1").availability, "unreadable", "两处里有一处 stat 失败 → 不择一");
    assert.equal(model.resolveRun("run_s1"), null, "多副本里有一份读不到 → null");

    denied.clear();
    reads.length = 0;
    result = await model.refresh();
    assert.equal(result.unreadable, 0);
    assert.deepEqual(reads, [f1], "stat 恢复后只补读它");
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_s1").availability, "ok");
  } finally {
    s.cleanup();
  }
});

test("枚举失败：refresh 拒绝，上一份索引与快照原样保留，下一次 refresh 照常", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    s.write(s.bucket(ALPHA.slug), "run_keep", completedEvents("run_keep"));
    let broken = false;
    let sawStrict;
    const model = createOwnerReadModel({
      runDir: s.runDir,
      io: {
        listFiles: (dir, options) => {
          sawStrict = options?.strict;
          if (broken) throw Object.assign(new Error("EACCES stub"), { code: "EACCES" });
          return listTranscriptsDeep(dir, options);
        },
      },
    });
    await model.refresh();
    assert.equal(sawStrict, true, "读模型必须以严格模式枚举");
    const before = model.snapshot({ now: NOW });
    broken = true;
    await assert.rejects(() => model.refresh(), /EACCES stub/);
    assert.deepEqual(model.snapshot({ now: NOW }), before, "失败的刷新不改已有快照（任何字段都不动）");
    assert.deepEqual(model.resolveRun("run_keep").bucket, ALPHA.slug);
    broken = false;
    const result = await model.refresh();
    assert.deepEqual(result, { scanned: 1, reread: 0, added: 0, removed: 0, moved: 0, unreadable: 0 });
    assert.deepEqual(model.snapshot({ now: NOW }), before, "下一次刷新成功后快照完全恢复");
  } finally {
    s.cleanup();
  }
});

test("枚举用严格模式：一个桶 stat 失败时 refresh 拒绝、已有索引保留（宽举会漏掉这个桶，把剩下的副本当成唯一可用档）", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    s.writeProject(BETA);
    const events = completedEvents("run_st");
    const alphaCopy = s.write(s.bucket(ALPHA.slug), "run_st", events);
    s.write(s.bucket(BETA.slug), "run_st", events);
    // 让 BETA 桶的 stat 报权限错误——走 listTranscriptsDeep 自己的严格路径，不是桩出来的一次抛错。
    let denyBeta = false;
    const io = {
      listFiles: (dir, options) => listTranscriptsDeep(dir, {
        ...options,
        io: {
          statSync: (p, ...rest) => {
            if (denyBeta && p === s.bucket(BETA.slug)) throw Object.assign(new Error("EACCES stub"), { code: "EACCES" });
            return statSync(p, ...rest);
          },
        },
      }),
    };
    const model = createOwnerReadModel({ runDir: s.runDir, io });
    const first = await model.refresh();
    assert.equal(first.scanned, 2, "两处都枚举到");
    const before = model.snapshot({ now: NOW });
    assert.equal(runOf(before, "run_st").availability, "ok");
    assert.deepEqual(model.resolveRun("run_st"), { runId: "run_st", availability: "ok", transcriptPath: alphaCopy, bucket: ALPHA.slug });

    // BETA 那份被改得与 ALPHA 不同，同时 BETA 桶读不了。宽举会只看见 ALPHA（没变）→ 维持 ok；
    // 严格模式：枚举失败就拒绝，不拿看不全的结果下结论。
    s.write(s.bucket(BETA.slug), "run_st", completedEvents("run_st", { prompt: "# 被改过的副本" }));
    denyBeta = true;
    await assert.rejects(() => model.refresh(), /EACCES stub/);
    assert.deepEqual(model.snapshot({ now: NOW }), before, "失败的刷新不改已有快照（任何字段都不动）");

    denyBeta = false;
    const after = await model.refresh();
    assert.equal(after.reread, 1, "只重读被改过的那一份");
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_st").availability, "conflict");
    assert.equal(model.resolveRun("run_st"), null);
  } finally {
    s.cleanup();
  }
});

test("严格枚举不漏根层平铺档：根层读不出时 refresh 拒绝、旧索引保留（否则只剩桶里那份，conflict 会被看成 ok）", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    // 平铺档与桶档内容冲突：两处都看得见时是 conflict。
    s.write(s.runDir, "run_rf", completedEvents("run_rf"));
    s.write(s.bucket(ALPHA.slug), "run_rf", completedEvents("run_rf", { prompt: "# 桶里那份" }));
    // 复核席的探针形状：existsSync 对存储根返回 false（它对任何错误都如此），其余路径照常；
    // 根层 readdirSync 报权限错误。
    const deniedRootIo = () => ({
      existsSync: (p) => p !== s.runDir && existsSync(p),
      readdirSync: (p, ...rest) => {
        if (p === s.runDir) throw Object.assign(new Error("EACCES stub"), { code: "EACCES" });
        return readdirSync(p, ...rest);
      },
    });
    let rootDenied = false;
    const model = createOwnerReadModel({
      runDir: s.runDir,
      io: {
        listFiles: (dir, options) => listTranscriptsDeep(dir, { ...options, io: rootDenied ? deniedRootIo() : {} }),
      },
    });
    const first = await model.refresh();
    assert.equal(first.scanned, 2, "夹具前提：健康时平铺档与桶档都枚举到");
    const before = model.snapshot({ now: NOW });
    assert.equal(runOf(before, "run_rf").availability, "conflict", "夹具前提：内容冲突是 conflict");
    assert.equal(model.resolveRun("run_rf"), null);

    rootDenied = true;
    await assert.rejects(() => model.refresh(), /EACCES stub/);
    assert.deepEqual(model.snapshot({ now: NOW }), before, "失败的刷新不改已有快照：仍是 conflict");
    assert.equal(model.resolveRun("run_rf"), null, "没有把桶里那份当成唯一可用档");

    // 对照：同一个故障下，吞掉根层错误的枚举只看得到桶里那份（而且它没变）——
    // 读模型若照此下结论，就会从 conflict 变成 ok 并给出定位。所以严格模式必须拒绝。
    const swallowed = listTranscriptsDeep(s.runDir, { io: deniedRootIo() });
    assert.deepEqual(swallowed.map((e) => e.name), ["run_rf.jsonl"]);
  } finally {
    s.cleanup();
  }
});

test("运行目录不存在：按空存储处理（零个运行）；只枚举 run_ 转录", async () => {
  const s = makeStore();
  try {
    const model = createOwnerReadModel({ runDir: s.runDir });
    assert.deepEqual(await model.refresh(), { scanned: 0, reread: 0, added: 0, removed: 0, moved: 0, unreadable: 0 });
    assert.deepEqual(model.snapshot({ now: NOW }), { generatedAt: iso(NOW), projects: [], runs: [], consults: [] });
    // 非 run_ 前缀（legacy wf_* 工作流转录）与非法形状的文件名都不是运行。
    mkdirSync(s.runDir, { recursive: true });
    writeFileSync(join(s.runDir, "wf_legacy.jsonl"), "{}\n", "utf8");
    writeFileSync(join(s.runDir, "run_bad name.jsonl"), "{}\n", "utf8");
    writeFileSync(join(s.runDir, "notes.txt"), "x", "utf8");
    assert.deepEqual(await model.refresh(), { scanned: 0, reread: 0, added: 0, removed: 0, moved: 0, unreadable: 0 });
  } finally {
    s.cleanup();
  }
});

test("构造参数：缺 runDir 拒绝；snapshot 的 now 不是可表示的时刻抛 TypeError", async () => {
  assert.throws(() => createOwnerReadModel({}), /runDir/);
  assert.throws(() => createOwnerReadModel({ runDir: 42 }), /runDir/);
  const s = makeStore();
  try {
    const model = createOwnerReadModel({ runDir: s.runDir, nowFn: () => NOW });
    assert.equal(model.snapshot().generatedAt, iso(NOW), "不给 now 用注入的 nowFn");
    // now 不是可表示的时刻（非有限、超出 Date 范围、不是数）→ 调用方的错误，抛 TypeError。
    for (const bad of [NaN, Infinity, -Infinity, 1e20, -1e20, "2026-11-24", null]) {
      assert.throws(() => model.snapshot({ now: bad }), TypeError, `now=${String(bad)}`);
    }
    const brokenClock = createOwnerReadModel({ runDir: s.runDir, nowFn: () => 1e20 });
    assert.throws(() => brokenClock.snapshot(), TypeError, "注入的时钟返回表示不了的时刻同样拒绝");
    // 合法的 now：generatedAt 恒是字符串（包括 Date 范围的两端）。
    assert.equal(model.snapshot({ now: 0 }).generatedAt, "1970-01-01T00:00:00.000Z");
    assert.equal(typeof model.snapshot({ now: -8.64e15 }).generatedAt, "string");
    assert.equal(typeof model.snapshot({ now: 8.64e15 }).generatedAt, "string");
    assert.equal(typeof model.snapshot().generatedAt, "string");
  } finally {
    s.cleanup();
  }
});

// ===== 5. terminalAt =====

test("terminalAt 取终态事件自己的时间：终态之后再追加事件也不变；未终态为 null", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const b = builder("run_t1");
    head(b);
    working(b, { at: T0 + 3000 });
    effect(b, { at: T0 + 4000 });
    terminal(b, { at: T0 + 5000 });
    b.clock(T0 + 60_000).add("run.cleanup_done", {});
    b.clock(T0 + 120_000).add("acceptance.recorded", { decision: "accepted", reason: "ok", recordedBy: "lead", recordedAt: iso(T0 + 120_000), source: "lead" });
    s.write(s.bucket(ALPHA.slug), "run_t1", b.events);
    s.write(s.bucket(ALPHA.slug), "run_t2", runningEvents("run_t2", { effectAt: T0 + 4000 }));
    // 旧无信封转录：没有 state_change，状态由末事件推断。
    const legacy = builder("run_t3", { agentId: "coder_hq" });
    legacy.events.push(
      { seq: 1, ts: iso(T0), type: "run.started", agentId: "coder_hq", backend: "claude-code", cwd: CWD },
      { seq: 2, ts: iso(T0 + 4000), type: "run.completed", agentId: "coder_hq" },
    );
    s.write(s.runDir, "run_t3", legacy.events);
    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.equal(runOf(snap, "run_t1").terminalAt, iso(T0 + 5000), "不是最后一条事件的时间");
    assert.equal(runOf(snap, "run_t1").state, "completed");
    assert.equal(runOf(snap, "run_t2").terminalAt, null);
    assert.equal(runOf(snap, "run_t2").terminal, false);
    assert.equal(runOf(snap, "run_t3").state, "completed");
    assert.equal(runOf(snap, "run_t3").terminalAt, iso(T0 + 4000));
    assert.equal(runOf(snap, "run_t3").startedAt, iso(T0));
  } finally {
    s.cleanup();
  }
});

test("terminalAt 与 state 取同一条终态事件；终态之后出现的 run.state_change_rejected 不改 terminalAt", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const put = (runId, build) => {
      const b = builder(runId);
      build(b);
      return s.write(s.bucket(ALPHA.slug), runId, b.events);
    };
    // A：… → run.error@t1 → state_change(completed)@t2 → state_change_rejected@t3（前面还有 head()
    //    写下的受理与起跑事实，含一条 pending 转移）。state 是 completed，依据事件是 t2 那条
    //    转移，不是更早的 run.error。
    const fA = put("run_ta", (b) => {
      head(b);
      b.clock(T0 + 1000).add("run.error", { phase: "wait", error: "boom" });
      b.clock(T0 + 2000).add("run.state_change", { from: "running", to: "completed", reason: "completed" });
      b.clock(T0 + 3000).add("run.state_change_rejected", { attemptedTo: "failed", attemptedReason: "failed", existingTerminal: "completed" });
    });
    // B（旧档）：run.started → prompt.sent → run.error@t1 → run.completed@t2，全程没有任何
    // run.state_change（不经 head()——它会插进一条 pending 转移，测不到这个分支）。状态由
    // 末事件推断，依据事件就是末尾的 run.completed。
    const fB = put("run_tb", (b) => {
      b.add("run.started", { backend: "claude-code", cwd: CWD });
      b.add("prompt.sent", { prompt: "# 旧档" });
      b.clock(T0 + 1000).add("run.error", { phase: "wait", error: "boom" });
      b.clock(T0 + 2000).add("run.completed", {});
    });
    assert.equal(
      (await readTranscript(fB)).some((e) => e.type === "run.state_change"),
      false,
      "夹具前提：这条序列里没有任何状态转移",
    );
    // C：completed 之后又 failed（终态自相矛盾）。state 取最后一条转移（failed），时间也取它。
    put("run_tc", (b) => {
      head(b);
      terminal(b, { at: T0 + 3000 });
      b.clock(T0 + 4000).add("run.error", { phase: "wait", error: "boom" });
      b.add("run.state_change", { from: "running", to: "failed", reason: "failed" });
    });
    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const pick = (snap, runId) => {
      const r = runOf(snap, runId);
      return { state: r.state, terminal: r.terminal, terminalAt: r.terminalAt };
    };
    let snap = model.snapshot({ now: NOW });
    assert.deepEqual(pick(snap, "run_ta"), { state: "completed", terminal: true, terminalAt: iso(T0 + 2000) });
    assert.deepEqual(pick(snap, "run_tb"), { state: "completed", terminal: true, terminalAt: iso(T0 + 2000) }, "没有状态转移的旧档：state 与 terminalAt 都取末尾的 run.completed");
    assert.deepEqual(pick(snap, "run_tc"), { state: "failed", terminal: true, terminalAt: iso(T0 + 4000) });

    // 终态之后再被拒绝的迟到转移：terminalAt 不变。
    await appendFile(fA, `${JSON.stringify({
      seq: 99, ts: iso(T0 + 9000), type: "run.state_change_rejected", runId: "run_ta", agentId: "coder_hq",
      attemptedTo: "aborted", attemptedReason: "user", existingTerminal: "completed",
    })}\n`, "utf8");
    await model.refresh();
    snap = model.snapshot({ now: NOW });
    assert.deepEqual(pick(snap, "run_ta"), { state: "completed", terminal: true, terminalAt: iso(T0 + 2000) });
  } finally {
    s.cleanup();
  }
});

test("findStateEvidence：状态与它依据的那条事件（findState 的判定正文，同源）", () => {
  const sc = (to) => ({ type: "run.state_change", to });
  const withTs = [sc("pending"), sc("completed")];
  const laterFact = [sc("pending"), sc("running"), { type: "run.stop_requested" }, { type: "run.completed" }];
  const noTransition = [{ type: "run.started" }, { type: "run.aborted" }];
  assert.deepEqual(findStateEvidence([]), { state: "pending", index: -1 }, "空序列：pending，没有依据事件");
  assert.deepEqual(findStateEvidence(withTs), { state: "completed", index: 1 }, "终态转移自己是依据");
  assert.deepEqual(findStateEvidence([sc("running")]), { state: "running", index: 0 });
  assert.deepEqual(findStateEvidence(laterFact), { state: "completed", index: 3 }, "非终态转移之后的终态事实是依据；stop_requested 只是意图，跳过");
  assert.deepEqual(findStateEvidence(noTransition), { state: "aborted", index: 1 }, "没有 state_change → 末事件");
  assert.deepEqual(findStateEvidence([{ type: "workflow.completed", completed: false }]), { state: "failed", index: 0 });
  for (const events of [withTs, laterFact, noTransition, []]) {
    assert.equal(findState(events), findStateEvidence(events).state, "findState 与 findStateEvidence 同源");
  }
});

// ===== 6. 活性 =====

test("活性常量导出且值固定；闭集导出", () => {
  assert.equal(OWNER_PROGRESS_WINDOW_SECONDS, 300);
  assert.equal(OWNER_PROCESS_WINDOW_SECONDS, 120);
  assert.equal(OWNER_TITLE_MAX_CHARS, 80);
  assert.deepEqual(OWNER_LIVENESS_VALUES, ["terminal", "progress", "process_only", "silent", "unknown"]);
  assert.deepEqual(OWNER_STAGE_VALUES, ["starting", "active", "terminal", "stage_unknown"]);
  assert.deepEqual(OWNER_TASK_TYPES, ["research", "code", "test", "plan_review", "delivery_review", "image", "untyped"]);
});

test("活性：terminal / progress / process_only / silent 四值与两个窗口的边界（同一个注入 now）", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const P = OWNER_PROGRESS_WINDOW_SECONDS * 1000;
    const Q = OWNER_PROCESS_WINDOW_SECONDS * 1000;
    const seed = (runId, opts) => s.write(s.bucket(ALPHA.slug), runId, runningEvents(runId, opts));
    seed("run_fresh", { effectAt: NOW - P });
    seed("run_edge", { effectAt: NOW - P - 1 });
    seed("run_proc", { effectAt: NOW - 400_000, activityAt: NOW - Q });
    seed("run_proc_edge", { effectAt: NOW - 400_000, activityAt: NOW - Q - 1 });
    seed("run_quiet", { effectAt: NOW - 400_000 });
    // 实质动作在窗口内时，进程体征无关紧要：progress 优先。
    seed("run_both", { effectAt: NOW - 1000, activityAt: NOW - 1000 });
    const done = builder("run_done");
    head(done);
    working(done, { at: T0 + 1000 });
    effect(done, { at: T0 + 2000 });
    terminal(done, { at: T0 + 3000 });
    s.write(s.bucket(ALPHA.slug), "run_done", done.events);

    const model = createOwnerReadModel({ runDir: s.runDir, nowFn: () => NOW });
    await model.refresh();
    const snap = model.snapshot();
    const liveness = Object.fromEntries(snap.runs.map((r) => [r.runId, r.liveness]));
    assert.deepEqual(liveness, {
      run_done: "terminal",
      run_fresh: "progress",
      run_edge: "silent",
      run_proc: "process_only",
      run_proc_edge: "silent",
      run_quiet: "silent",
      run_both: "progress",
    });
    assert.equal(runOf(snap, "run_fresh").lastEffectAt, iso(NOW - P));
    assert.equal(runOf(snap, "run_proc").lastEffectAt, iso(NOW - 400_000));
    assert.equal(runOf(snap, "run_proc").lastProcessActiveAt, iso(NOW - Q));
    assert.equal(runOf(snap, "run_quiet").lastProcessActiveAt, null, "没有 runtime_activity 就是 null");

    // 换一个 now 重算：时效结论不进缓存。
    const later = model.snapshot({ now: NOW + P + 1 });
    assert.equal(runOf(later, "run_fresh").liveness, "silent");
    assert.equal(later.generatedAt, iso(NOW + P + 1));
    // 时钟回拨（事件时间在未来）钳成 0，不因此判静默。
    const earlier = model.snapshot({ now: NOW - P - 60_000 });
    assert.equal(runOf(earlier, "run_edge").liveness, "progress");
  } finally {
    s.cleanup();
  }
});

test("活性：心跳租约恰好 120 秒仍算 process_only、120 秒加 1 毫秒不算；坏租约、没有租约都不算", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const Q = OWNER_PROCESS_WINDOW_SECONDS * 1000;
    const seed = (runId, opts) => s.write(s.bucket(ALPHA.slug), runId, runningEvents(runId, opts));
    seed("run_lease", { effectAt: NOW - 400_000 });
    seed("run_lease_120s", { effectAt: NOW - 400_000 });
    seed("run_lease_over", { effectAt: NOW - 400_000 });
    seed("run_lease_bad", { effectAt: NOW - 400_000 });
    seed("run_no_lease", { effectAt: NOW - 400_000 });
    const lease = (runId, heartbeatAt) => s.lease(runId, { pid: 4242, heartbeatAt, claimedAt: iso(NOW), nonce: "n" });
    lease("run_lease", NOW - 60_000);
    lease("run_lease_120s", NOW - Q);
    lease("run_lease_over", NOW - Q - 1);
    s.lease("run_lease_bad", "{not json");
    // 终态运行即使留着新鲜租约也是 terminal。
    lease("run_done", NOW);
    s.write(s.bucket(ALPHA.slug), "run_done", completedEvents("run_done", { at: T0 }));

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    const liveness = Object.fromEntries(snap.runs.map((r) => [r.runId, r.liveness]));
    assert.deepEqual(liveness, {
      run_lease: "process_only",
      run_lease_120s: "process_only",
      run_lease_over: "silent",
      run_lease_bad: "silent",
      run_no_lease: "silent",
      run_done: "terminal",
    });
    assert.equal(runOf(snap, "run_lease").lastVitalAt, iso(NOW - 60_000), "lastVitalAt 取事件与心跳里较晚的");
    assert.equal(runOf(snap, "run_lease_over").lastVitalAt, iso(NOW - Q - 1), "过期心跳仍是最后一次体征，照实给");
    assert.equal(runOf(snap, "run_lease_bad").lastVitalAt, iso(NOW - 400_000), "坏租约不提供体征，只剩事件");
    // lastHeartbeatAt 单独投影：只取租约心跳（不混入事件体征），没有心跳证据就是 null；终态运行不读租约。
    assert.equal(runOf(snap, "run_lease").lastHeartbeatAt, iso(NOW - 60_000));
    assert.equal(runOf(snap, "run_lease_over").lastHeartbeatAt, iso(NOW - Q - 1), "过期心跳照实给");
    for (const runId of ["run_lease_bad", "run_no_lease", "run_done"]) {
      assert.equal(runOf(snap, runId).lastHeartbeatAt, null, `${runId}：没有心跳证据`);
    }
    assert.notEqual(runOf(snap, "run_no_lease").lastVitalAt, null, "没有心跳也有事件里的体征：两项不是一回事");

    // 租约是活的：不 refresh、只换 now 也按当下读数算。
    lease("run_lease", NOW + 500_000);
    const again = model.snapshot({ now: NOW + 500_001 });
    assert.equal(runOf(again, "run_lease").liveness, "process_only");
    assert.equal(runOf(again, "run_lease").lastVitalAt, iso(NOW + 500_000));
  } finally {
    s.cleanup();
  }
});

test("坏租约不能让整个快照抛错：超出可表示范围的心跳按“没有这项体征”处理", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const seed = (runId) => s.write(s.bucket(ALPHA.slug), runId, runningEvents(runId, { effectAt: NOW - 400_000 }));
    seed("run_huge");
    seed("run_huge_neg");
    seed("run_inf");
    seed("run_ok_lease");
    s.lease("run_huge", { pid: 4242, heartbeatAt: 1e20, claimedAt: iso(NOW), nonce: "n" });
    s.lease("run_huge_neg", { pid: 4242, heartbeatAt: -1e20, claimedAt: iso(NOW), nonce: "n" });
    // JSON 文本里的 1e400 解析成 Infinity：readOwnerLease 判它不是合法租约。
    s.lease("run_inf", `{"pid":4242,"heartbeatAt":1e400,"claimedAt":"${iso(NOW)}","nonce":"n"}`);
    s.lease("run_ok_lease", { pid: 4242, heartbeatAt: NOW - 1000, claimedAt: iso(NOW), nonce: "n" });

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW }); // 旧实现在这里抛 RangeError
    for (const runId of ["run_huge", "run_huge_neg", "run_inf"]) {
      const run = runOf(snap, runId);
      assert.equal(run.liveness, "silent", `${runId}：表示不了的心跳不算体征`);
      assert.equal(run.lastVitalAt, iso(NOW - 400_000), `${runId}：只剩事件里的体征`);
    }
    assert.equal(runOf(snap, "run_ok_lease").liveness, "process_only", "同一份快照里合法心跳照常生效");
    assert.equal(runOf(snap, "run_ok_lease").lastVitalAt, iso(NOW - 1000));
  } finally {
    s.cleanup();
  }
});

test("活性口径：progress 只认实质动作——从未有动作时 lastEffectAt 为 null、quietSince 从 run.submitted 起算；thinking 只算体征", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const fresh = runningEvents("run_new", { submittedAt: NOW - 10_000 });
    s.write(s.bucket(ALPHA.slug), "run_new", fresh);
    const b = builder("run_think");
    head(b, { at: NOW - 700_000, prompt: "# 思考" });
    working(b, { at: NOW - 700_000 + 1000 });
    effect(b, { at: NOW - 600_000 });
    b.clock(NOW - 30_000).add("run.event", { kind: "thinking" });
    s.write(s.bucket(ALPHA.slug), "run_think", b.events);
    // 连 run.submitted 都没有（卡在 pending、从未派出去）：从第一条带 ts 的事件起算。
    const pending = builder("run_pending");
    head(pending, { at: NOW - 5000 });
    s.write(s.bucket(ALPHA.slug), "run_pending", pending.events);

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    let snap = model.snapshot({ now: NOW });
    const freshRun = runOf(snap, "run_new");
    assert.equal(freshRun.liveness, "silent", "刚派出去 10 秒、什么都没做、又没有进程体征或租约：不算有进展");
    assert.equal(freshRun.lastEffectAt, null, "没有实质动作就是 null，不拿 run.submitted 冒充");
    assert.equal(freshRun.quietSince, iso(NOW - 10_000 + 1000), "静默起点 = run.submitted 的时刻");
    const pendingRun = runOf(snap, "run_pending");
    assert.equal(pendingRun.lastEffectAt, null);
    assert.equal(pendingRun.quietSince, iso(NOW - 5000), "没有 run.submitted → 第一条带 ts 的事件");
    const think = runOf(snap, "run_think");
    assert.equal(think.liveness, "silent", "thinking 不是实质动作，也不是进程在动的观测，又没有租约");
    assert.equal(think.lastEffectAt, iso(NOW - 600_000));
    assert.equal(think.quietSince, iso(NOW - 600_000), "有过实质动作：静默起点就是它");
    assert.equal(think.lastVitalAt, iso(NOW - 30_000), "任何一条 run.event 都算体征");
    assert.equal(think.lastProcessActiveAt, null);

    // 没有实质动作但有新鲜租约 → process_only（"其余判定不变"）；一旦有了动作 → progress。
    s.lease("run_new", { pid: 4242, heartbeatAt: NOW - 1000, claimedAt: iso(NOW), nonce: "n" });
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_new").liveness, "process_only");
    await appendFile(join(s.bucket(ALPHA.slug), "run_new.jsonl"), `${JSON.stringify({
      seq: 99, ts: iso(NOW - 500), type: "run.event", runId: "run_new", agentId: "coder_hq", kind: "command", command: "npm test", exitCode: 0,
    })}\n`, "utf8");
    await model.refresh();
    snap = model.snapshot({ now: NOW });
    assert.equal(runOf(snap, "run_new").liveness, "progress");
    assert.equal(runOf(snap, "run_new").lastEffectAt, iso(NOW - 500));
  } finally {
    s.cleanup();
  }
});

test("secondsSinceLastEffect 的回退口径：末条实质动作的 ts 为 null / 缺席 → 回退到 run.submitted（或首个字符串时间戳）；不可解析的非空值 → null", () => {
  const now = T0 + 100_000;
  const submittedAt = iso(T0 + 1000);
  const effectWith = (extra) => [
    { type: "run.submitted", ts: submittedAt },
    { type: "run.event", kind: "command", ...extra },
  ];
  // ts: null 与缺席：和"没有动作"一样，从 run.submitted 起算 → (100000 - 1000) / 1000 = 99 秒。
  assert.equal(secondsSinceLastEffect(effectWith({ ts: null }), now), 99, "ts: null → 回退到 run.submitted");
  assert.equal(secondsSinceLastEffect(effectWith({}), now), 99, "ts 缺席 → 回退到 run.submitted");
  // 不可解析的非空值：不回退，无法观测 → null。
  assert.equal(secondsSinceLastEffect(effectWith({ ts: "not-a-date" }), now), null, "不可解析 → null");
  // 连 run.submitted 都没有：从首条带字符串 ts 的事件起算 → (100000 - 2000) / 1000 = 98 秒。
  assert.equal(secondsSinceLastEffect([
    { type: "run.started", ts: iso(T0 + 2000) },
    { type: "run.event", kind: "message", ts: null },
  ], now), 98, "没有 run.submitted → 首个字符串时间戳");
  // 对照：正常的动作时间戳直接用它 → (100000 - 60000) / 1000 = 40 秒。
  assert.equal(secondsSinceLastEffect(effectWith({ ts: iso(T0 + 60_000) }), now), 40);
});

// ===== 7. 阶段 =====

test("stage：accepted 与 spawned 显示 starting；active、terminal 照实；没有绑定的阶段依据时 stage_unknown 且不给起点", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const accepted = builder("run_acc");
    head(accepted, { at: NOW - 5000, noStarted: true, noPrompt: true });
    s.write(s.bucket(ALPHA.slug), "run_acc", accepted.events);
    const spawned = builder("run_spw");
    head(spawned, { at: NOW - 5000 });
    s.write(s.bucket(ALPHA.slug), "run_spw", spawned.events);
    const active = builder("run_act");
    head(active, { at: NOW - 5000 });
    working(active, { at: NOW - 4000 });
    runtimeActivity(active, { at: NOW - 3000, status: "streaming" });
    s.write(s.bucket(ALPHA.slug), "run_act", active.events);
    s.write(s.bucket(ALPHA.slug), "run_fin", completedEvents("run_fin"));
    // pending 且没有任何绑定的阶段依据：文件里的阶段事实全属于别的 run。
    const foreign = builder("run_nb1");
    head(foreign);
    for (const event of foreign.events) event.runId = "run_other";
    s.write(s.bucket(ALPHA.slug), "run_nb1", foreign.events);
    // pending 且只有状态转移与 prompt（没有受理/起跑事实）。
    const bare = builder("run_nb2");
    bare.add("run.state_change", { from: null, to: "pending", reason: "created" });
    bare.add("prompt.sent", { prompt: "# 没有阶段依据" });
    s.write(s.bucket(ALPHA.slug), "run_nb2", bare.events);
    // 终态自相矛盾（completed 之后又 failed）：阶段不选边。
    const clash = builder("run_nb3");
    head(clash);
    terminal(clash, { at: T0 + 3000 });
    clash.clock(T0 + 4000).add("run.error", { phase: "wait", error: "boom" });
    clash.add("run.state_change", { from: "running", to: "failed", reason: "failed" });
    s.write(s.bucket(ALPHA.slug), "run_nb3", clash.events);

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    const pick = (runId) => {
      const r = runOf(snap, runId);
      return { state: r.state, stage: r.stage, stageSince: r.stageSince };
    };
    assert.deepEqual(pick("run_acc"), { state: "pending", stage: "starting", stageSince: iso(NOW - 5000) });
    assert.deepEqual(pick("run_spw"), { state: "pending", stage: "starting", stageSince: iso(NOW - 5000 + 1000) });
    assert.deepEqual(pick("run_act"), { state: "running", stage: "active", stageSince: iso(NOW - 3000) });
    assert.deepEqual(pick("run_fin"), { state: "completed", stage: "terminal", stageSince: iso(T0 + 5000) });
    assert.deepEqual(pick("run_nb1"), { state: "pending", stage: "stage_unknown", stageSince: null });
    assert.deepEqual(pick("run_nb2"), { state: "pending", stage: "stage_unknown", stageSince: null });
    assert.deepEqual(pick("run_nb3"), { state: "failed", stage: "stage_unknown", stageSince: null });
    // 阶段不选边，但 state 与 terminalAt 照 findState 的口径如实给（最后一条转移）。
    assert.equal(runOf(snap, "run_nb3").terminalAt, iso(T0 + 4000));
    assert.equal(runOf(snap, "run_nb1").title, null, "别的事件同样不采信");
  } finally {
    s.cleanup();
  }
});

// ===== 8. 标题 =====

test("标题：取第一个非空行（跳过代码围栏与分隔线）；这一行是 ATX 标题就去掉 # 记号，否则原样；都没有为 null", () => {
  const facts = deriveOwnerTitleFacts;
  assert.deepEqual(facts("# 修登录崩溃\n\n正文"), { title: "修登录崩溃", titleBasis: "heading" });
  assert.deepEqual(facts("## 二级标题 ##"), { title: "二级标题", titleBasis: "heading" });
  assert.deepEqual(facts("   ### 前面有三个空格   \n正文"), { title: "前面有三个空格", titleBasis: "heading" });
  // 第一个非空行不是标题：就取它；后面的标题不抢。
  assert.deepEqual(facts("交付合同第一行\n\n# 才是标题\n\n## 后面的标题"), { title: "交付合同第一行", titleBasis: "first_line" });
  assert.deepEqual(facts("修登录崩溃\n\n## 背景\n\n### 细节"), { title: "修登录崩溃", titleBasis: "first_line" });
  // 跳过：空行、代码围栏（``` / ~~~，带不带信息串）、分隔线（--- *** ___，含中间带空格的写法）。
  for (const structural of ["```", "````", "~~~", "```js", "---", "***", "___", "- - -", "*  *  *", "   ---   "]) {
    assert.deepEqual(facts(`\n${structural}\n\n真正的第一行\n`), { title: "真正的第一行", titleBasis: "first_line" }, JSON.stringify(structural));
  }
  assert.deepEqual(facts("---\n\n# 分隔线之后的标题\n"), { title: "分隔线之后的标题", titleBasis: "heading" });
  // 不是标题的 # 行：井号后没有空白、七个井号、缩进四格（代码块）。
  for (const text of ["####没有空格", "#5 螺栓松了", "####### 七个井号", "    # 缩进代码块"]) {
    assert.deepEqual(facts(`${text}\n正文`), { title: text.trim(), titleBasis: "first_line" }, text);
  }
  // 只有 # 记号的空标题不出标题，继续往下取。
  assert.deepEqual(facts("##\n正文第一行\n"), { title: "正文第一行", titleBasis: "first_line" });
  // 单独的 \r 也是行界（与 \r\n、\n 一视同仁）。
  assert.deepEqual(facts("Run 1\rRun 2"), { title: "Run 1", titleBasis: "first_line" });
  assert.deepEqual(facts("Run 1\r\rRun 2"), { title: "Run 1", titleBasis: "first_line" }, "连续的 \r 之间是空行");
  assert.deepEqual(facts("\r\rRun 1\r\nRun 2"), { title: "Run 1", titleBasis: "first_line" }, "开头是空的 \r 行");
  assert.deepEqual(facts("# 标题\r正文"), { title: "标题", titleBasis: "heading" });
  assert.deepEqual(facts("---\r```js\r真实第一行"), { title: "真实第一行", titleBasis: "first_line" });
  // 围栏按 CommonMark：反引号围栏的信息串里不能再有反引号——下面这一行是正文（行内代码），
  // 不是围栏，它就是标题。
  assert.deepEqual(
    facts("```git status``` is the first step\n\nmore"),
    { title: "```git status``` is the first step", titleBasis: "first_line" },
  );
  assert.deepEqual(
    facts("```js const x = `1`\nmore"),
    { title: "```js const x = 1", titleBasis: "first_line" },
    "信息串里出现了反引号 → 不是围栏（第 332 批起：围栏形长串原样，行内成对单反引号剥掉记号留文字）",
  );
  // 信息串里没有反引号的仍是围栏：跳过。
  assert.deepEqual(facts("``` git status\nmore"), { title: "more", titleBasis: "first_line" }, "围栏后有空格再跟信息串");
  assert.deepEqual(facts("````js\nmore"), { title: "more", titleBasis: "first_line" }, "四个反引号起头也是围栏");
  // 波浪号围栏的信息串不受这个限制（可以带反引号或波浪号）。
  assert.deepEqual(facts("~~~git status~~~ is fine\nmore"), { title: "more", titleBasis: "first_line" });
  assert.deepEqual(facts("~~~ `code` ~~~\nmore"), { title: "more", titleBasis: "first_line" });
  assert.deepEqual(facts("\n\n   \n第一行\t\n第二行\n"), { title: "第一行", titleBasis: "first_line" }, "跳过空行、去掉首尾空白");
  assert.deepEqual(facts("只有一行"), { title: "只有一行", titleBasis: "first_line" });
  // 只有结构行或空白 → none。
  for (const none of ["---\n\n```\n", "```\n", "~~~\n---\n", "   \n\t\n"]) {
    assert.deepEqual(facts(none), { title: null, titleBasis: "none" }, JSON.stringify(none));
  }
  for (const empty of [null, undefined, "", 42, { prompt: "x" }, ["# 数组"]]) {
    assert.equal(deriveOwnerTitle(empty), null, `非字符串或空白：${JSON.stringify(empty) ?? String(empty)}`);
    assert.deepEqual(facts(empty), { title: null, titleBasis: "none" });
  }
  assert.equal(deriveOwnerTitle("# 纯函数入口"), "纯函数入口");
});

test("标题（第 240e 批）：行首的 Markdown 块标记（引用符 >、井号 #、列表符 - * 1.）不进入标题——连同其后的空格一起去掉，只去行首", () => {
  const facts = deriveOwnerTitleFacts;
  // 规格里的四个例子，一个都不能留标记。
  for (const line of ["> 文字", ">> 文字", "## 文字", "- 文字"]) assert.equal(deriveOwnerTitle(line), "文字", line);
  // 同一套标记连用、换用也一路去掉；顺序不影响。
  for (const line of ["> > 文字", ">>> 文字", "* 文字", "1. 文字", "1) 文字", "> - 文字", "> ## 文字", "- > 文字"]) {
    assert.equal(deriveOwnerTitle(line), "文字", line);
  }
  // 引用块里的 ATX 标题仍是标题（出处如实是 heading）。
  assert.deepEqual(facts("> ## 文字\n正文"), { title: "文字", titleBasis: "heading" });
  assert.deepEqual(facts("> 文字\n正文"), { title: "文字", titleBasis: "first_line" });
  // 只去行首：正文中间（以及行内）的 > / # / * / - 不动。
  assert.equal(deriveOwnerTitle("正文里的 > 引用与 * 星号"), "正文里的 > 引用与 * 星号");
  assert.equal(deriveOwnerTitle("a > b"), "a > b");
  // 去掉之后什么都不剩：往下取下一行；都没有就回落到现有的 none。
  assert.deepEqual(facts("> \n>> \n##\n正文"), { title: "正文", titleBasis: "first_line" });
  assert.deepEqual(facts(">\n>>\n-\n"), { title: null, titleBasis: "none" });
  // 不是标记的行照旧（没有空白的 # 记号和形似列表的日期都不算标记）。
  for (const line of ["####没有空格", "#5 螺栓松了", "####### 七个井号", "2026.12.07 的记录", "-5 度的修正"]) {
    assert.equal(deriveOwnerTitle(line), line, line);
  }
});

test("标题（第 335 批）：续接轮席位 prompt 以 WAO 的前言行开头 → 标题取第一个空行之后的任务书；只在正文提到这一行的不动；前言后面没有正文时回落到现有规则", () => {
  const facts = deriveOwnerTitleFacts;
  const resume = (body) => buildConsultResumePrompt({ previousSha: "a".repeat(40), currentSha: "b".repeat(40), body });
  // 写侧与读侧同一份首行定义：提示就是 buildConsultResumePrompt 的输出，标题取任务书首行。
  assert.deepEqual(facts(resume("修登录崩溃\n\n## Q1 是否修好？")), { title: "修登录崩溃", titleBasis: "first_line" });
  assert.deepEqual(facts(resume("# 修登录崩溃\n正文")), { title: "修登录崩溃", titleBasis: "heading" }, "任务书首行是标题：照旧按标题处理");
  assert.deepEqual(facts(resume("读任务书 docs/plan/rotate.md 的要求\n\n正文")), { title: "rotate", titleBasis: "brief_file" }, "任务书首行是读任务书：照旧按文件名取");
  // 只认第一行逐字相等（CONSULT_RESUME_PROMPT_FIRST_LINE）：第一行带了别的内容就不是 WAO 的前言。
  const marker = CONSULT_RESUME_PROMPT_FIRST_LINE;
  assert.deepEqual(facts(`${marker}不是这一场\n\n真正的第一行`), { title: `${marker}不是这一场`, titleBasis: "first_line" });
  // 只在正文里提到这一行的任务书不受影响。
  assert.deepEqual(facts(`上一场的结论写在 ${marker} 那条消息里\n\n真正的第一行`), {
    title: `上一场的结论写在 ${marker} 那条消息里`, titleBasis: "first_line",
  });
  // 前言后面没有正文：没有空行（或空行就是最后一行）时回落到现有规则——标题就是前言行。
  const bare = [marker, `上一轮审查的提交：${"a".repeat(40)}`, `本轮审查的提交：${"b".repeat(40)}`].join("\n");
  assert.deepEqual(facts(bare), { title: marker, titleBasis: "first_line" });
  assert.deepEqual(facts(`${bare}\n`), { title: marker, titleBasis: "first_line" }, "空行是最后一行：一样回落");
});

test("标题：会审席实际派发的 prompt（任务书 + 视角片段 + --- + 固定合同）→ 取任务书首行，不被视角里的标题或合同抢走", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-owner-rm-consult-title-"));
  try {
    const { calls, wrapped } = captureCall();
    const brief = "审查第 140a 批读模型的增量刷新，重点看文件身份。\n\n## Q1 是否只重读变化的文件？";
    await runConsult({
      briefText: brief,
      seats: [
        { agentId: "seat_a", perspectiveText: "## 视角：我认为应当拒收\n\n理由……" },
        { agentId: "seat_b" },
      ],
      registryPath: join(dir, "agents.json"),
      runDir: join(dir, "runs"),
      consultsDir: join(dir, "consults"),
      budgetFloorMs: 0,
      budgetMs: 0,
      env: {},
      nowFn: () => NOW,
      sleepFn: async () => {},
      idFn: () => "consult_20261124120000000ownrm0",
      dispatchFn: wrapped,
      registryAttempt: {
        registry: { getAgent: () => { throw new Error("nope"); }, listAgents: () => [] },
        error: null,
        laneFacts: makeLaneFactsHandle(),
      },
      readTranscriptFn: async () => { throw new Error("ENOENT stub"); },
      writeFileFn: async () => {},
      mkdirFn: async () => {},
      renameFn: async () => {},
      rmFn: async () => {},
    });
    const seatPrompt = calls.find((c) => c.agentId === "seat_a").prompt;
    assert.ok(seatPrompt.includes("\n\n---\n【会审席边界（固定合同，席位级）】"), "夹具前提：席位 prompt 是任务书 + 视角 + 分隔线 + 固定合同");
    assert.ok(seatPrompt.includes("## 视角：我认为应当拒收"), "夹具前提：视角片段确实拼在里面");
    // 任务书没有标题、视角里有标题：取任务书首行。
    const expected = { title: "审查第 140a 批读模型的增量刷新，重点看文件身份。", titleBasis: "first_line" };
    assert.deepEqual(deriveOwnerTitleFacts(seatPrompt), expected);
    // 没有视角片段的席位：同样取任务书首行，不落到任务书里的小节名或固定合同上。
    assert.deepEqual(deriveOwnerTitleFacts(calls.find((c) => c.agentId === "seat_b").prompt), expected);
    // 任务书首行本身是标题：取它（heading），而不是视角或后面的小节。
    assert.deepEqual(
      deriveOwnerTitleFacts("## Q1 读模型的增量刷新是否只重读变化的文件？\n\n背景……\n\n## 视角\n……\n\n---\n【会审席边界（固定合同，席位级）】你只负责逐问给出意见。"),
      { title: "Q1 读模型的增量刷新是否只重读变化的文件？", titleBasis: "heading" },
    );
    // 任务书以分隔线开头：跳过它，取第一行正文。
    assert.deepEqual(
      deriveOwnerTitleFacts("---\n审查读模型。\n\n---\n【会审席边界（固定合同，席位级）】你只负责逐问给出意见。"),
      { title: "审查读模型。", titleBasis: "first_line" },
    );
  } finally {
    rmrfRetry(dir);
  }
});

test("标题（第 236a 批）：第一行一开头就是“去读某个任务书文件”→ 标题取文件名（去扩展名、开头日期段、泛称词），titleBasis = brief_file；目录不进标题", () => {
  const facts = deriveOwnerTitleFacts;
  const brief = (title) => ({ title, titleBasis: "brief_file" });
  const plain = (line) => ({ title: line, titleBasis: "first_line" });
  assert.deepEqual(OWNER_TITLE_BASES, ["heading", "first_line", "brief_file", "none"]);
  // 规格里的例子。
  assert.deepEqual(facts(String.raw`Read and follow D:\proj\.wao\briefs\2026-12-05-brief-E4-3-fb-weekly-cross.md`), brief("E4-3-fb-weekly-cross"));
  // 原第一批规格例子 `请读 `docs/plan/b236-a.md` 并照做` → b236-a：第三轮起要求"看起来是一份任务书"，这句没有 brief / 任务书 / 日期，改为照旧
  // （第 332 批起 first_line 上的成对反引号剥掉记号、留文字）。
  assert.deepEqual(facts("请读 `docs/plan/b236-a.md` 并照做"), plain("请读 docs/plan/b236-a.md 并照做"));
  assert.deepEqual(facts("请读任务书 `docs/plan/b236-a.md` 并照做"), brief("b236-a"), "路径之前的文字里有「任务书」");
  // 第三个例子：只有一个裸文件名（不带目录）→ 照旧。（原先靠"去掉路径后剩下的字超过 40"挡掉；现在判据变了，裸文件名本身就不算路径。）
  const bareSentence = "读一下 README.md 里的安装一节，然后把第三步改成先检查 Node 版本再运行安装脚本，最后补一条常见问题";
  assert.deepEqual(facts(bareSentence), plain(bareSentence));

  // 带引号的路径：双引号 / 单引号 / 反引号；引号里目录或文件名带空格也认。
  assert.deepEqual(facts(String.raw`请先读 "D:\My Docs\briefs\2026-12-07_task-fix-login.txt" 再动手`), brief("fix-login"));
  assert.deepEqual(facts("Follow '/home/owner/briefs/20261207-brief-api-cleanup.md'"), brief("api-cleanup"));
  assert.deepEqual(facts("读 `docs/my brief 2.md`"), brief("my brief 2"), "文件名里的空格在引号里照认");
  // POSIX 写法：绝对路径、相对路径、./ 开头；Windows 相对路径（反斜杠）。
  assert.deepEqual(facts("Read and follow /home/owner/briefs/b236-a.md"), brief("b236-a"), "绝对路径的目录被折掉之前就看过了：briefs");
  assert.deepEqual(facts("按 ./briefs/task-fix.md 做"), brief("fix"));
  assert.deepEqual(facts(String.raw`读 docs\briefs\b236-a.md`), brief("b236-a"));
  assert.deepEqual(facts("读 briefs/2026.12.07-登录修复.md"), brief("登录修复"), "日期段用点号分隔也认");
  // 日期段：2026-12-07-、20261207-、2026-12-07_；泛称词 brief- task- 任务书-（大小写不限、可叠加）。
  assert.deepEqual(facts("读 docs/2026_12_07_x.md"), brief("x"));
  assert.deepEqual(facts("读 docs/Brief-2026-12-07-Task_x.md"), brief("x"), "泛称词与日期段可交错叠加");
  assert.deepEqual(facts("读 docs/任务书-登录修复.md"), brief("登录修复"));
  assert.deepEqual(facts("读 docs/briefing-x.md"), brief("briefing-x"), "泛称词必须整词（后面跟分隔符）才去");
  assert.deepEqual(facts("读 docs/briefs/task.md"), brief("task"), "整个文件名就是泛称词：没有分隔符，保留");
  assert.deepEqual(facts("读 docs/briefs/20261207123456-x.md"), brief("20261207123456-x"), "不是日期段（数字更长）不去");
  assert.deepEqual(facts("读 DOCS/BRIEFS/PLAN.MD"), brief("PLAN"), "扩展名与 brief 大小写不限");
  // 位置：只看第一个非空行（跳过空行与结构行）；前面有别的第一行就不算。
  assert.deepEqual(facts("\n\n读 docs/briefs/b236-a.md\n\n第二行"), brief("b236-a"));
  assert.deepEqual(facts("---\n读 docs/briefs/b236-a.md"), brief("b236-a"));
  assert.deepEqual(facts("Read and follow D:\\p\\briefs\\b.md\r\n\r\n正文"), brief("b"), "CRLF");
  assert.deepEqual(facts("修登录崩溃\n读 docs/briefs/b236-a.md"), plain("修登录崩溃"));
  // 路径之前的文字（去掉首尾空白）恰 40 个字符 → 算；41 个 → 照旧。（原先是"去掉路径后剩下的字"，现在只数路径之前。）
  assert.deepEqual(facts(`读${"x".repeat(39)} docs/briefs/plan.md`), brief("plan"));
  assert.deepEqual(facts(`读${"x".repeat(40)} docs/briefs/plan.md`), plain(`读${"x".repeat(40)} docs/briefs/plan.md`));
  // 路径后面再长都不影响。
  assert.deepEqual(facts(`读 docs/briefs/plan.md ${"然后做很多别的事情。".repeat(60)}`), brief("plan"));

  // 不算的：只有日期没有别的字（文件名去完日期段后为空）退回现有规则；别的扩展名；URL；路径前没有"去读"的词。
  assert.deepEqual(facts(String.raw`Read and follow D:\p\briefs\2026-12-07.md`), plain("Read and follow …/2026-12-07.md"));
  assert.deepEqual(facts("读 docs/20261207.txt"), plain("读 docs/20261207.txt"));
  assert.deepEqual(facts("读 docs/2026-12-07-.md"), plain("读 docs/2026-12-07-.md"));
  assert.deepEqual(facts(String.raw`Read and follow D:\p\brief.json`), plain("Read and follow …/brief.json"));
  assert.deepEqual(facts("Read https://example.com/docs/guide.md"), plain("Read https://example.com/docs/guide.md"));
  assert.deepEqual(facts("对比 docs/briefs/a.md 和 docs/briefs/b.md"), plain("对比 docs/briefs/a.md 和 docs/briefs/b.md"), "路径前没有\"去读\"的词：照旧");
  assert.deepEqual(facts("读 docs/plan.mdx 和 docs/x"), plain("读 docs/plan.mdx 和 docs/x"));
  assert.deepEqual(facts("# 修登录崩溃\n读 docs/briefs/b.md"), { title: "修登录崩溃", titleBasis: "heading" });

  // 第 236a 批续修一：ATX 标题行不套这条规则（作者已经写了标题，照 heading 规则取）——标题里顺带提到文档的不能被认成"读任务书"。
  for (const [line, title] of [
    ["# 会审：SKILL.md 补一句会审收口规则", "会审：SKILL.md 补一句会审收口规则"],
    // 第 332 批：标题里的成对反引号剥掉记号、留文字。
    ["# 第 63c 批：`docs/02-architecture.md` §7 瘦身——手写目录树换成指针与准确的边界规则", "第 63c 批：docs/02-architecture.md §7 瘦身——手写目录树换成指针与准确的边界规则"],
    ["# 续修：再加一条守卫（AGENTS.md 不变量 5）", "续修：再加一条守卫（AGENTS.md 不变量 5）"],
    ["# 会审：v0.8.0 发版前的 SSOT 核查（docs/milestone-discipline.md §9 第 0 步）", "会审：v0.8.0 发版前的 SSOT 核查（docs/milestone-discipline.md §9 第 0 步）"],
    ["## 读 docs/briefs/b236-a.md\n正文", "读 docs/briefs/b236-a.md"],
  ]) {
    assert.deepEqual(facts(line), { title, titleBasis: "heading" }, line);
  }
  // 第 236a 批续修二：路径必须带目录（至少一个反斜杠或斜杠）；光一个文件名不算"去读某个任务书文件"。
  // （第 332 批：反引号里的文件名照旧认不成路径，标题剥掉记号留文字。）
  for (const [line, title] of [
    ["先读 SKILL.md 再动手", "先读 SKILL.md 再动手"],
    ["Read and follow SKILL.md", "Read and follow SKILL.md"],
    ["读 `README.md`", "读 README.md"],
  ]) {
    assert.deepEqual(facts(line), plain(title), line);
  }
  // 只看第一个带目录的路径：它前面的裸文件名不算，它后面再出现别的文件（裸的或带目录的）都不影响。
  // （原先"一行里有两处提到文件就认不出读哪个、照旧"，这条判据已删。）
  assert.deepEqual(facts("读 docs/briefs/a.md 和 README.md"), brief("a"));
  assert.deepEqual(facts("Read AGENTS.md then docs/briefs/b236-a.md and src/a.ts"), brief("b236-a"));

  // 第 236a 批续修三：判据 = 第一个带目录的 .md / .txt 路径，其之前的文字 ≤ 40 个字符且含"去读"的词
  // （read / follow / brief 按整词、不分大小写；中文 读 / 按 / 照 / 任务书）。路径后面写多长的要求都不影响。
  const dir = String.raw`D:\projects\app\.wao\task-briefs`;
  const real = [
    // 真实写法一：一整句长话（400–700 字），任务书路径在开头。
    [`Read and follow ${dir}\\2026-12-07-E4-3-fb-weekly-cross.md exactly (our FB posts: official weekly count vs Metricool, …). Start by reading AGENTS.md, the header of src/runtime/warehouse/verification.ts and the new src/ru… ${"Do not touch anything outside src/runtime/warehouse and test/warehouse; report every changed file. ".repeat(5)}`, "E4-3-fb-weekly-cross"],
    [`Read ${dir}\\2026-12-06-D2b-1b-sub-targets.md and implement it exactly, in this worktree. Read AGENTS.md "Real Customer Data Boundary" first: no data-local, no real customer rows in fixtures. ${"Keep the change inside the declared allowedPaths and list the verification commands you ran. ".repeat(5)}`, "D2b-1b-sub-targets"],
    [`Lead 的修正（这一轮的范围就是下面四条；任务书 C:\\Users\\lead\\scratchpad\\brief-health-ssot.md 里的其余内容本轮不动）。${"第一条：把健康检查的口径写进 SSOT，不要改代码，也不要碰无关文件，改完逐条说明。".repeat(12)}`, "health-ssot"],
    [`你是只读顾问。请先完整读这份任务书：C:\\Users\\lead\\scratchpad\\ssot-consult-brief.md ，严格按里面的问题逐条回答。${"不要修改任何文件，只给出结论和理由，结论用 PASS / FIX_FIRST 标明。".repeat(14)}`, "ssot-consult-brief"],
    // 真实写法二：路径前写的是 "task brief"，路径常包在反引号里。
    ["Your task brief is `D:/projects/app/.wao/briefs/2026-12-06-D2b-1a-ii-silent.md`. Read it in full, then implement exactly what it says and report back.", "D2b-1a-ii-silent"],
    ["Your task brief is the file `.tmp/tasks/2026-12-06-x.md` — read it in full before touching anything.", "x"],
    ["Read the task brief at D:/projects/app/.wao/briefs/2026-11-30-W1-calendar-funnel.md and implement it exactly, in this worktree.", "W1-calendar-funnel"],
    // 真实写法三：文件名就叫 brief.md（目录里才有区别），路径前写 "review brief"；再有一条 "correction round" 带日期文件名。
    ["Read the review brief at D:/projects/app/reviews/w1-code/brief.md and answer every question in it, one by one.", "brief"],
    ["G3 correction round (one round). Read `.tmp/g3-review/2026-11-26-G3-correction.md` and apply every item, nothing else.", "G3-correction"],
  ];
  for (const [line, stem] of real) assert.deepEqual(facts(line), brief(stem), line.slice(0, 80));
  for (const [line] of real.slice(0, 4)) assert.ok(line.length >= 400, `夹具前提：前四条是 400 字以上的长句（${line.length}）`);
  // "去读"的词：整词、不分大小写；路径本身要看起来是任务书（这里用 briefs 目录 / 路径之前的 brief 或 任务书）。
  for (const line of ["READ docs/briefs/x.md", "follow docs/briefs/x.md", "Brief at docs/plan/x.md", "see the brief: docs/plan/x.md", "照 docs/briefs/x.md 做", "任务书见 docs/plan/x.md"]) {
    assert.deepEqual(facts(line), brief("x"), line);
  }
  // 反例：路径前没有"去读"的词 / 词不是整词 / 路径之前超过 40 个字符 / 词在路径之后 / 第一个带目录的路径前没有词（后面的路径不救场）。
  for (const line of [
    "Fix docs/usage/lanes.md so that the table lists every lane, then run the tests.",
    "Please update the section in docs/plan/x.md so that it matches the new behavior.",
    "Reading docs/briefs/x.md",
    "Already merged docs/briefs/x.md",
    "followed docs/briefs/x.md",
    "Summary briefing in docs/briefs/x.md",
    "Read the following long preamble about many unrelated matters: docs/briefs/x.md",
    "Update docs/briefs/x.md as described in the task brief",
    "Fix docs/usage/lanes.md first, then read docs/briefs/x.md",
  ]) {
    assert.deepEqual(facts(line), plain(line), line);
  }

  // 第 236a 批续修（交付审查）：有"去读"的词还不够，路径还得看起来是一份任务书——路径（目录或文件名，不分大小写）里有
  // brief / 任务书，或文件名以日期段开头，或路径之前的文字里有 brief / 任务书。审查人给的反例：正常任务里顺带有 read / 按。
  for (const line of [
    "Fix read permissions in docs/guide.md",
    "按计划修改 docs/usage.md",
    "Before you start, read docs/plan/style.md, then fix the bug in src/x.js",
    "Read the docs in docs/guide.md and fix the typo",
    "Fix read permissions in \"docs/guide.md\"",
  ]) {
    assert.deepEqual(facts(line), plain(line), line);
  }
  // 带协议的地址（xxx://）一律不算路径：带引号、反引号、不带引号都一样；就算 URL 里有 brief / 日期也不算。
  // （第 332 批：反引号包着的 URL 照旧不是路径，标题剥掉记号留文字。）
  for (const [line, title] of [
    ["Read \"https://example.invalid/a/guide.md\"", "Read \"https://example.invalid/a/guide.md\""],
    ["Read `https://example.invalid/a/guide.md`", "Read https://example.invalid/a/guide.md"],
    ["Read https://example.invalid/a/guide.md", "Read https://example.invalid/a/guide.md"],
    ["Read \"https://example.invalid/briefs/2026-12-07-x.md\"", "Read \"https://example.invalid/briefs/2026-12-07-x.md\""],
    ["Read the task brief at https://example.invalid/briefs/2026-12-07-x.md", "Read the task brief at https://example.invalid/briefs/2026-12-07-x.md"],
    // 第 240b 批：网址里的括号片段也不能被当成任务书路径（URL 范围到空白为止，括号、引号都算在网址里）。
    ["Read https://x.test/(brief/rotate.md)", "Read https://x.test/(brief/rotate.md)"],
    ["Read \"https://x.test/(brief/rotate.md)\"", "Read \"https://x.test/(brief/rotate.md)\""],
  ]) {
    assert.deepEqual(facts(line), plain(title), line);
  }
  // 看起来是任务书的三种依据，带引号与不带引号走同一套判断。
  for (const [line, stem] of [
    ["Read docs/briefs/fix-login.md", "fix-login"], // 目录里有 brief
    ["Read \"docs/briefs/fix-login.md\"", "fix-login"],
    ["读 docs/任务书/登录修复.md", "登录修复"], // 目录里有 任务书
    ["Read docs/my-brief.md", "my-brief"], // 文件名里有 brief
    ["Read docs/2026-12-07-fix-login.md", "fix-login"], // 文件名以日期段开头
    ["Read \"docs/20261207-fix-login.md\"", "fix-login"],
    ["Read the brief at docs/fix-login.md", "fix-login"], // 路径之前有 brief
    ["Read the brief at \"docs/fix-login.md\"", "fix-login"],
    ["读任务书 docs/fix-login.md", "fix-login"], // 路径之前有 任务书
    ["读任务书 `docs/fix-login.md`", "fix-login"],
    [String.raw`Read C:\proj\task-briefs\fix-login.md first`, "fix-login"], // 绝对路径的目录被折掉之前看过
    [String.raw`Read "C:\My Proj\Briefs\fix-login.md" first`, "fix-login"],
    [String.raw`读 \\fileserver\share\任务书\登录修复.md`, "登录修复"],
  ]) {
    assert.deepEqual(facts(line), brief(stem), line);
  }
  // 绝对路径目录里的 brief 只用来判断、不进标题；目录里没有 brief 的绝对路径照旧；别的路径里的 brief 也不会混进"路径之前"。
  assert.deepEqual(facts(String.raw`Read C:\proj\docs\fix-login.md first`), plain("Read …/fix-login.md first"));
  assert.deepEqual(
    facts(String.raw`Read C:\proj\briefs\notes.json then docs/guide.md`),
    plain("Read …/notes.json then docs/guide.md"),
    "非 .md / .txt 路径的目录不当作路径之前的 brief",
  );

  // 目录部分（含盘符 / UNC / 带空格的目录）一个字都不能进标题。
  for (const [line, dir] of [
    [String.raw`Read and follow D:\secret-proj\.wao\briefs\2026-12-05-brief-a.md`, "secret-proj"],
    [String.raw`读 "E:\Acme Agent\Temp\2026-12-07-x.md"`, "Acme"],
    [String.raw`读 \\fileserver\share\briefs\x.md`, "fileserver"],
    ["读 /home/ownername/briefs/x.md", "ownername"],
    ["读 `private-dir/briefs/x.md`", "private-dir"],
  ]) {
    const got = facts(line);
    assert.equal(got.titleBasis, "brief_file", line);
    assert.ok(!got.title.includes(dir) && !/[\\/:]/.test(got.title) && !got.title.includes("brief/"), `${line} → ${got.title}`);
  }
});

test("标题（第 236a 批）：brief_file 标题照样走脱敏、清控制字符、限 80 字；路径前后的秘密形状仍被脱敏", () => {
  const facts = deriveOwnerTitleFacts;
  // 路径前后有秘密形状、路径之前的文字 ≤ 40 且含"读"和"任务书"：标题只取文件名，秘密一个字都不在。
  const around = facts("sk-placeholder0123456789 请读任务书 docs/plan/b236-a.md ghp_abcdefghijklmnopqrstuvwxyz 照做");
  assert.deepEqual(around, { title: "b236-a", titleBasis: "brief_file" });
  // 路径后面很长、还带秘密形状：照样只取文件名。
  const longAfter = facts(`读任务书 docs/plan/b236-a.md ${"然后做别的事情。".repeat(50)} ghp_abcdefghijklmnopqrstuvwxyz`);
  assert.deepEqual(longAfter, { title: "b236-a", titleBasis: "brief_file" });
  // 路径之前没有"去读"的词：照旧，现有的形状脱敏照样挡。（原先这条靠"去掉路径后超过 40 字"走第一行规则。）
  const longTail = "，然后把第三步改成先检查 Node 版本再运行安装脚本，最后补一条常见问题和回滚办法";
  const kept = facts(`sk-placeholder0123456789 对比 docs/plan/b236-a.md ${longTail}`);
  assert.equal(kept.titleBasis, "first_line");
  assert.ok(kept.title.startsWith("[REDACTED] 对比 docs/plan/b236-a.md"), kept.title);
  assert.ok(!kept.title.includes("sk-placeholder"));
  // 路径之前超过 40 字、即使含"读"：照旧，路径之前的秘密形状照样被挡。
  const longLead = facts(`sk-placeholder0123456789 ${"先把前情交代清楚，".repeat(5)}请读任务书 docs/plan/b236-a.md`);
  assert.equal(longLead.titleBasis, "first_line");
  assert.ok(longLead.title.startsWith("[REDACTED] 先把前情交代清楚"), longLead.title);
  assert.ok(!longLead.title.includes("sk-placeholder"));
  // 文件名自己带秘密形状：标题里是占位，不是原串。
  for (const line of ["请读任务书 docs/plan/ghp_abcdefghijklmnopqrstuvwxyz.md", String.raw`Read and follow D:\p\sk-placeholder0123456789.txt`]) {
    const got = facts(line);
    assert.ok(!got.title.includes("ghp_abcdefghijklmnopqrstuvwxyz") && !got.title.includes("sk-placeholder"), `${line} → ${got.title}`);
    assert.ok(got.title.includes("[REDACTED]"), `${line} → ${got.title}`);
  }
  // 环境里的精确秘密值：作用在整份正文上，文件名里有它也被替换（占位里的方括号让这一行认不成路径，照旧）。
  const exact = (text) => text.replaceAll("hunter22-secret-value", "[REDACTED:TEST_KEY]");
  const exactTitle = facts("读任务书 docs/plan/hunter22-secret-value-task.md", exact);
  assert.ok(!exactTitle.title.includes("hunter22"), exactTitle.title);
  assert.ok(exactTitle.title.includes("[REDACTED:TEST_KEY]"), exactTitle.title);
  assert.deepEqual(
    facts("先看 hunter22-secret-value 再读任务书 docs/plan/b236-a.md", exact),
    { title: "b236-a", titleBasis: "brief_file" },
    "路径之外的精确秘密值：标题里没有它",
  );
  // 控制字符清成 U+FFFD；超过 80 字截断并加省略号。
  assert.deepEqual(facts("读 docs/briefs/a\u0007b.md"), { title: "a\uFFFDb", titleBasis: "brief_file" });
  const clipped = facts(`读 docs/briefs/${"a".repeat(100)}.md`);
  assert.equal(clipped.titleBasis, "brief_file");
  assert.equal(clipped.title, `${"a".repeat(79)}…`);
  // 纯函数入口 deriveOwnerTitle 取同一个标题。
  assert.equal(deriveOwnerTitle(String.raw`Read and follow D:\proj\.wao\briefs\2026-12-05-brief-E4-3-fb-weekly-cross.md`), "E4-3-fb-weekly-cross");
});

test("标题：先脱敏、再清控制字符、最后限 80 字——跨在截断点上的秘密形状不漏半截", () => {
  // 第 236a 批：下面折路径的断言用 .json——路径前带"去读"的词、且路径看起来是任务书（带 brief / 任务书 / 日期）的
  // .md / .txt 行现在走 brief_file 规则（见上面两个用例）；其余的行（以及 # 标题行）不受影响，仍用 .md。
  // 假令牌带 placeholder 字样（脱敏守卫认可的合法夹具写法）；sk- 后 20 位，够
  // redactSecretShapes 的 16 位下限。秘密形状前面要有词边界（紧贴字母的话规则不认）：
  // 69 个 x + 空格，秘密从第 70 字开始、到第 93 字结束。
  const secret = "sk-placeholder0123456789";
  const straddling = `# ${"x".repeat(69)} ${secret}`;
  const out = deriveOwnerTitle(straddling);
  assert.equal(out, `${"x".repeat(69)} [REDACTED]`, "先脱敏后截断：整段换成 [REDACTED]，总长恰 80");
  assert.ok(!out.includes("sk-"), "没有半截秘密");
  // 反面对照：同一段文本若先截到 80 字再脱敏，秘密只剩开头几位、不足规则的 16 位下限，
  // 规则不命中，半截会原样漏出来——所以上面那条断言确实能证伪"顺序写反"。
  const leaked = secret.slice(0, OWNER_TITLE_MAX_CHARS - ("x".repeat(69) + " ").length);
  assert.ok(leaked.length > 0 && leaked.length < 16, `夹具前提：截断后剩 ${JSON.stringify(leaked)}，不足 16 位`);
  const wrongOrder = redactSecretShapes(straddling.slice(2).slice(0, OWNER_TITLE_MAX_CHARS));
  assert.ok(wrongOrder.endsWith(leaked), "先截断再脱敏 → 半截秘密漏出");
  // 另几种形状。
  assert.equal(deriveOwnerTitle("# 用 ghp_abcdefghijklmnopqrstuvwxyz 部署"), "用 [REDACTED] 部署");
  assert.equal(deriveOwnerTitle("# curl -u admin:hunter22 https://x"), "curl -u admin:[REDACTED] https://x");
  assert.equal(deriveOwnerTitle("Authorization: Bearer q9w8e7r6t5y4u3i2o1p0"), "Authorization: Bearer [REDACTED]");
  // 绝对路径折成 `…/最后一段`（盘符 / UNC / POSIX 三种形状）；相对路径与 URL 不动。
  assert.equal(
    deriveOwnerTitle("请先完整读任务书：D:/projects/alpha/briefs/task-x.json"),
    "请先完整读任务书：…/task-x.json",
  );
  assert.equal(deriveOwnerTitle(String.raw`读 \\server\share\nested\plan.json 再动手`), "读 …/plan.json 再动手");
  assert.equal(deriveOwnerTitle("读 /home/owner/briefs/plan.json 再动手"), "读 …/plan.json 再动手");
  assert.equal(
    deriveOwnerTitle("# 看 docs/usage/host.md 与 https://example.com/x"),
    "看 docs/usage/host.md 与 https://example.com/x",
    "相对路径与 URL 不动",
  );
  // 含空格的目录段（三种形状共用）：后面紧跟分隔符、至多 3 个以单个空格相连的词、
  // 且后面跟着空格的词不像文件名（不以 `.` + 1–8 个字母/数字结尾）。满足才折目录，
  // 否则回到旧读法：路径到第一个空白为止。
  assert.equal(deriveOwnerTitle(String.raw`E:\Acme Agent\Temp\x.json`), "…/x.json", "示例：2 词目录段");
  assert.equal(
    deriveOwnerTitle(String.raw`看 E:\Acme Agent\Projects\2026-11-18_Deck-市场部\预览-S26.png（新版）`),
    "看 …/预览-S26.png（新版）",
    "示例：多段含空格/中文/破折号/下划线的目录都折掉",
  );
  assert.equal(deriveOwnerTitle('"D:/My Docs/a b/c.json"'), '"…/c.json"');
  // 段与段之间的重复分隔符（贴 JSON 的转义反斜杠 / 双斜杠）按同一个分隔符处理。
  assert.equal(deriveOwnerTitle("/home//secret/project/notes.json"), "…/notes.json", "POSIX 重复斜杠");
  assert.equal(deriveOwnerTitle(String.raw`D:\\projects\\foo\\x.json`), "…/x.json", "盘符 + 重复反斜杠");
  assert.equal(deriveOwnerTitle(String.raw`E:\\Acme Agent\\Temp\\x.json`), "…/x.json", "盘符重复分隔符 + 含空格目录段");
  assert.equal(deriveOwnerTitle(String.raw`D:\v1.2\Beta\x.json`), "…/x.json", "目录名带点但后面是分隔符，不受文件名规则影响");
  assert.equal(deriveOwnerTitle(String.raw`D:\a b c\x.json`), "…/x.json", "3 个词的目录段仍算目录");
  assert.equal(deriveOwnerTitle(String.raw`D:\a\my file.json`), "…/my file.json", "最后一段到空白为止：目录不泄漏");
  assert.equal(deriveOwnerTitle("读 /My Docs/a b/c.json 再看"), "读 …/c.json 再看", "POSIX 用同一套段规则");
  assert.equal(deriveOwnerTitle(String.raw`\\server\My Docs\x.json`), "…/x.json", "UNC 用同一套段规则");

  // 真实被毁形状（140b 修正三）：不能越过文件名吞掉后面的句子。
  assert.equal(
    deriveOwnerTitle(String.raw`Read the task brief at D:\p\docs\2026-11-18-G1-fix.json in full and do exactly what it says. Write only under src/a/ and src/b/ …`),
    "Read the task brief at …/2026-11-18-G1-fix.json in full and do exactly what it …",
    "长句子不再被当成目录段（80 字帽内保留文件名与后文）",
  );
  assert.equal(
    deriveOwnerTitle("Read brief at D:/p/docs/2026-11-18-G1-fix.json in full and then src/a/"),
    "Read brief at …/2026-11-18-G1-fix.json in full and then src/a/",
    "同一形状的短句完整保留（不吞后文）",
  );
  assert.equal(
    deriveOwnerTitle(String.raw`对比 D:\projects\foo 仓库中两个类别闭集的一致性——src/application/x.js 的 A 与 src/b/y.js`),
    "对比 …/foo 仓库中两个类别闭集的一致性——src/application/x.js 的 A 与 src/b/y.js",
    "破折号/中文长句不再被当成目录段",
  );
  assert.equal(deriveOwnerTitle("先读 D:/a/x.json 再看 run_x/y"), "先读 …/x.json 再看 run_x/y", "文件名后面的相对路径不被吞进来");
  // 规则边界：4 个词的目录段不算目录；后面跟空格的词像文件名（.json）也不算目录段。
  assert.equal(
    deriveOwnerTitle(String.raw`D:\projects\foo and then bar\baz.json`),
    String.raw`…/foo and then bar\baz.json`,
    "4 个词 → 不当作目录段",
  );
  assert.equal(
    deriveOwnerTitle(String.raw`D:\logs\run_a.md Old Dir\x.md`),
    String.raw`…/run_a.md Old Dir\x.md`,
    "中间词像文件名 → 不当作目录段",
  );
  // 修订版写法不是路径：词字符后面的撇号不算 POSIX 前导；行首/空白后的引号仍算。
  assert.equal(deriveOwnerTitle("R3'/R4' 已 PASS"), "R3'/R4' 已 PASS");
  assert.equal(deriveOwnerTitle("见 '/home/u/x.json' 再说"), "见 '…/x.json' 再说");
  // 以斜杠开头的多斜杠写法（//server/share）同样按 POSIX 绝对路径折。
  assert.equal(deriveOwnerTitle("见 //server/share/x.json 再说"), "见 …/x.json 再说");
});

test("标题（第 332 批）：成对的 ** 与成对的单反引号剥掉记号、留下文字——单个星、配不成对的记号、glob 原样；脱敏与路径折叠看到的仍是原文", () => {
  const facts = deriveOwnerTitleFacts;
  // 任务书首行里的成对星号：记号去掉、文字保留（first_line 与 heading 两个出处都剥）。
  assert.deepEqual(facts("Implement **Wave D-2** for the demo"), { title: "Implement Wave D-2 for the demo", titleBasis: "first_line" });
  assert.deepEqual(facts("# Ship **v2** now"), { title: "Ship v2 now", titleBasis: "heading" });
  // 成对的单反引号：记号去掉，文件名等文字原样。
  assert.equal(deriveOwnerTitle("Read `docs/plan.md` first"), "Read docs/plan.md first");
  assert.equal(deriveOwnerTitle("修 `src/parser.js` 与 **测试**"), "修 src/parser.js 与 测试");
  // 单个星、配不成对的记号、空白夹着的 **、四个星：一字不动。
  for (const [line, title] of [
    ["only *one* star stays", "only *one* star stays"],
    ["**unpaired stays", "**unpaired stays"],
    ["unpaired too **", "unpaired too **"],
    ["a ** b ** c", "a ** b ** c"],
    ["**** stays", "**** stays"],
  ]) {
    assert.equal(deriveOwnerTitle(line), title, line);
  }
  // 两层星号的路径通配（glob）原样：glob 的 ** 因后跟分隔符或空白配不成对；
  // 它后面真正的成对记号照剥，glob 自身不动。
  assert.equal(deriveOwnerTitle("fix src/**/*.js and **/*.md globs"), "fix src/**/*.js and **/*.md globs");
  assert.equal(deriveOwnerTitle("run src/** then **next**"), "run src/** then next");
  // 一行两个通配、乘方写法、未闭合的 kwargs 都不是加粗；加粗包着行内代码时两层记号都剥。
  for (const line of ["Fix src/**/*.js and lib/**/*.ts", "Check **/*.md and docs/**", "2**3 and 4**5", "Call f(**kwargs, **opts)"]) {
    assert.equal(deriveOwnerTitle(line), line);
  }
  assert.equal(deriveOwnerTitle("Run **`src/a.js`** now"), "Run src/a.js now");
  // 三个及以上连排的反引号（围栏形长串）不剥：行内代码的记号原样保留。
  assert.equal(deriveOwnerTitle("```git status``` is the first step"), "```git status``` is the first step");
  // 路径折叠看到的仍是原文：反引号里的绝对路径照旧折成 …/末段，随后才剥记号。
  assert.equal(deriveOwnerTitle("Open `D:/proj/sub/report.md` now"), "Open …/report.md now");
  // 精确脱敏看到的仍是原文：记号里站着的秘密整段替换，占位上不带星号或反引号。
  const exact = (text) => text.replaceAll("hunter22-secret-value", "[REDACTED:TEST_KEY]");
  assert.equal(deriveOwnerTitle("roll **hunter22-secret-value** out", exact), "roll [REDACTED:TEST_KEY] out");
  assert.equal(deriveOwnerTitle("use `hunter22-secret-value` now", exact), "use [REDACTED:TEST_KEY] now");
  // 含记号本身的秘密值：先脱敏（原文整段替换）、后剥记号——剥记号不把秘密拆散漏出；
  // 顺序写反时这里会漏出 "abc-secret"，本断言即红。
  const exactMarks = (text) => text.replaceAll("a`b`c-secret", "[REDACTED:TEST_KEY]");
  assert.equal(deriveOwnerTitle("key is a`b`c-secret end", exactMarks), "key is [REDACTED:TEST_KEY] end");
  // 形状秘密（redactSecretShapes）站在记号里：同样先脱敏后剥记号。
  assert.equal(deriveOwnerTitle("roll **sk-placeholder0123456789** out"), "roll [REDACTED] out");
  assert.equal(deriveOwnerTitle("roll sk-`placeholder0123456789` out"), "roll [REDACTED] out", "被记号切开的也脱敏");
  // 限长在剥记号之后：跨在上限处的加粗不留孤星。
  assert.equal(deriveOwnerTitle(`A **${"long ".repeat(30)}end** tail`).includes("*"), false);
});

test("路径折叠（共用的 foldAbsolutePaths，第 141 批修正二）：参数值里的路径、加引号的完整路径、带空格或点号的目录都折成 …/末段", () => {
  const fold = foldAbsolutePaths;
  // 参数值：--flag=盘符路径 / MSYS 盘符路径 / 全大写环境变量式 NAME=路径。
  assert.equal(fold("--cwd=/d/projects/x"), "--cwd=…/x", "MSYS 盘符路径跟在 = 后面");
  assert.equal(fold(String.raw`--out=C:\tmp\a.json`), "--out=…/a.json", "盘符路径跟在 = 后面");
  assert.equal(fold("CWD=/d/projects/x"), "CWD=…/x", "环境变量式写法");
  assert.equal(
    fold(String.raw`node --cwd=/d/p/x --out=C:\tmp\a.json 完成`),
    "node --cwd=…/x --out=…/a.json 完成",
    "一句话里的多个参数值各折各的",
  );
  // 加引号的完整路径：到配对的收尾引号为止，目录里怎么有空格都整段折。
  assert.equal(fold(String.raw`"E:\Acme Agent\src\a.ts"`), '"…/a.ts"');
  assert.equal(fold(String.raw`'C:\Program Files\nodejs\node.exe'`), "'…/node.exe'");
  assert.equal(fold(String.raw`"C:\a b c d e\f.txt"`), '"…/f.txt"', "引号里的目录词数不限（不加引号的最多 3 词）");
  assert.equal(fold(String.raw`"C:\my.proj dir\sub\file.js"`), '"…/file.js"', "引号里的目录词像文件名也整段折");
  assert.equal(fold(`--cwd="/d/projects/x y/z"`), '--cwd="…/z"', "引号包着的 MSYS 路径");
  assert.equal(fold(String.raw`'\\srv\my share\x y\z.md'`), "'…/z.md'", "引号包着的 UNC 路径");
  assert.equal(fold(String.raw`"C:\Data\O'Brien\x.md"`), '"…/x.md"', "路径里有撇号：只认后面是边界的收尾引号");
  assert.equal(
    fold(String.raw`node "C:\Program Files\nodejs\node.exe" --out='E:\Acme Agent\o.json' 完成`),
    `node "…/node.exe" --out='…/o.json' 完成`,
  );
  // 不加引号、目录名带空格 / 点号 / 多个词（至多 3 词，原有规则）。
  assert.equal(fold(String.raw`E:\Acme Agent\src\a.ts`), "…/a.ts");
  assert.equal(fold(String.raw`C:\Program Files\nodejs\node.exe`), "…/node.exe");
  assert.equal(fold(String.raw`D:\my dir.v2\sub\file.js`), "…/file.js", "点号在最后一个词里：目录后面是分隔符");
  assert.equal(fold(String.raw`C:\Program Files (x86)\Tool Kit\a.exe`), "…/a.exe");
});

test("路径折叠：普通文字不被误折（目录名、A/B、分数、and/or、URL、相对路径、参数里的相对值）", () => {
  const plain = [
    "在 src 与 test 两个目录里改",
    "A/B 对比实验",
    "完成 1/2 的迁移",
    "and/or 逻辑",
    "参考 https://example.com/a/b?next=/d/x/y 的说明",
    "wao/run_x 分支清理",
    "Q1/Q2 结论",
    "TCP/IP 与 HTTP/2",
    "修复 src/a.js 与 test/b.js",
    "时间 12:30/13:00 与 key=value/other",
    "git commit -m 'fix: a/b'",
    "--force=true 与 -n=3 参数",
    "cwd=. 与 out=a/b/c 相对路径",
    "写 NAME=value 与 re:/api 不算",
  ];
  assert.equal(plain.length, 14);
  for (const title of plain) {
    assert.equal(deriveOwnerTitle(title), title, `原样不动：${title}`);
    assert.equal(foldAbsolutePaths(title), title, `foldAbsolutePaths 原样不动：${title}`);
  }
});
test("路径折叠（第 141c 批修正一）：JSON 值、数组元素里的绝对路径（长命令也折），小写变量赋值里的 MSYS 盘符路径都折成 …/末段", () => {
  const fold = foldAbsolutePaths;
  // JSON 值：`:"` 后面的路径。短的本来就折；命令很长、收尾引号在 1000 字符之外时，旧规则找不到收尾引号，也不认 `:"` 前导。
  assert.equal(fold('{"command":"/c/Users/x/bin/node.exe -e foo","cwd":"/d/projects/x"}'), '{"command":"…/node.exe -e foo","cwd":"…/x"}');
  const tail = "a ".repeat(700);
  assert.equal(fold(`{"command":"/c/Users/x/bin/node.exe ${tail}"}`), `{"command":"…/node.exe ${tail}"}`, "收尾引号在 1000 字符之外：折路径本身，命令其余部分原样");
  assert.equal(fold(`{"command":"/home/x/bin/node ${tail}","k":"v"}`), `{"command":"…/node ${tail}","k":"v"}`, "POSIX 路径同理");
  // 数组元素与 `=[`、`:`、`,` 后面紧跟的引号。
  assert.equal(fold('["a","/home/x/y"]'), '["a","…/y"]');
  assert.equal(fold('{"argv":["--out=","/opt/tool/run.sh"]}'), '{"argv":["--out=","…/run.sh"]}');
  assert.equal(fold('x=["/opt/data/a.txt"]'), 'x=["…/a.txt"]');
  assert.equal(fold('a:"/b/c.js"'), 'a:"…/c.js"', "MSYS 盘符形状 /b/… 也是文件系统根");
  assert.equal(fold("p=\"/var/data/a.txt\""), 'p="…/a.txt"');
  // 小写（任意大小写）变量赋值里的 MSYS 盘符路径：名字前面是行首、空白、`;`、`&`、`(`。
  assert.equal(fold("d=/c/Users/x/AppData/Local/Temp/a"), "d=…/a");
  assert.equal(fold("cd /tmp; d=/c/Users/x/AppData/Local/Temp/a && run"), "cd …/tmp; d=…/a && run");
  assert.equal(fold("make&out=/d/build/x/y.o"), "make&out=…/y.o");
  assert.equal(fold("(src=/d/proj/x/y)"), "(src=…/y)");
  assert.equal(fold("Dir_1=/e/data/z"), "Dir_1=…/z", "名字大小写不限");
  assert.equal(fold("CWD=/d/projects/x --cwd=/d/p/y"), "CWD=…/x --cwd=…/y", "原有的全大写与旗标写法不变");
});

test("路径折叠（第 141c 批修正二）：完整 URL 里的任何部分、JSON 里的路由字符串都不折；:\" ,\" =\" [\" 前导只认文件系统根形状", () => {
  const fold = foldAbsolutePaths;
  // 完整 URL（scheme:// 起、到空白或收尾引号为止）：查询串里的 next=/d/x 不是路径。
  const urls = [
    "https://x/y?mode=1&next=/d/x",
    "https://x/y?a=1;next=/d/x",
    "see https://a.b/c;next=/d/x/y now",
    '{"u":"https://h/p?next=/d/x&k=/c/y","k":1}',
    "ftp://h/a?x=/home/u/f 与 http://h/p?p=/c/Users/x",
    "(https://x/y?next=/d/x)",
  ];
  for (const text of urls) assert.equal(fold(text), text, `URL 原样不动：${text}`);
  // 路由字符串：不是文件系统根形状，在 :" ," =[" [" 这些前导后面原样保留。
  const routes = [
    '{"route":"/api/worker"}',
    '["a","/api/worker"]',
    '["/api/worker"]',
    '{"routes":["/api/a","/api/b"]}',
    'x:"/api/worker/activity"',
    'a=["/api/x"]',
    '{"health":"/health","ui":"/v2/index"}',
  ];
  for (const text of routes) assert.equal(fold(text), text, `路由原样不动：${text}`);
  // 回归：同样的前导后面跟真实的文件系统路径（MSYS 盘符与常见根目录）照样折。
  const lead = (prefix, path, suffix) => `${prefix}"${path}"${suffix}`;
  for (const root of ["Users", "home", "tmp", "mnt", "var", "opt", "root", "etc", "usr", "private"]) {
    const path = `/${root}/x/y.txt`;
    assert.equal(fold(lead('{"k":', path, "}")), lead('{"k":', "…/y.txt", "}"), `:" 前导 + /${root}/`);
    assert.equal(fold(lead('["a",', path, "]")), lead('["a",', "…/y.txt", "]"), `," 前导 + /${root}/`);
    assert.equal(fold(lead("x=[", path, "]")), lead("x=[", "…/y.txt", "]"), `=[" 前导 + /${root}/`);
    assert.equal(fold(lead("p=", path, "")), lead("p=", "…/y.txt", ""), `=" 前导 + /${root}/`);
  }
  assert.equal(fold('{"c":"/c/Users/x/bin/node.exe"}'), '{"c":"…/node.exe"}', "MSYS 盘符形状");
  assert.equal(fold('["a","/d/proj/x/y"]'), '["a","…/y"]');
  // 空白、开括号前导的旧规则不变；file:// 不算要保护的 URL（盘符路径照旧折）。
  assert.equal(fold("run /api/worker now"), "run …/worker now");
  assert.equal(fold("(/home/u/a.txt)"), "(…/a.txt)");
  assert.equal(fold("file:///C:/Users/x/a.txt"), "file:///…/a.txt");
  // 第 164 批复核：无引号的 `=` 后 POSIX 绝对路径、file:// POSIX 路径都要折；URL 仍不动。
  assert.equal(fold("scanner --input=/home/x/private/file.txt"), "scanner --input=…/file.txt");
  assert.equal(fold("read file:///home/x/private/file.txt"), "read file:///…/file.txt");
  assert.equal(fold("echo /home/x/private/file.txt"), "echo …/file.txt");
  assert.equal(fold("https://example.com/home/x/private/file.txt"),
    "https://example.com/home/x/private/file.txt");
});

test("路径折叠（第 141c 批修正一）：十二条普通文字（URL、A/B、1/2、and/or、src/a.js、?next=/d/x、普通 JSON……）原样不动，标题也不误折", () => {
  const plain = [
    "参考 https://example.com/a/b 的说明",
    "A/B 对比实验",
    "完成 1/2 的迁移",
    "and/or 逻辑",
    "修复 src/a.js 与 test/b.js",
    "跳转 ?next=/d/x 与 a?next=/d/x/y",
    "看 https://x/y?next=/d/x/y 与 https://h:8080/p",
    '{"k":"v/w","n":"1/2"}',
    '["a","b/c","d/e"]',
    "foo=bar/baz 与 x:\"1/2\"",
    "re:/api 不算，key=value/other",
    "k=v;a/b 与 x=y&z/w",
  ];
  assert.equal(plain.length, 12);
  for (const text of plain) {
    assert.equal(foldAbsolutePaths(text), text, `foldAbsolutePaths 原样不动：${text}`);
    assert.equal(deriveOwnerTitle(text), text, `标题原样不动：${text}`);
  }
});

test("标题：控制字符清掉、制表符折成一个空格；限 80 字且超长加 …，不切开代理对", () => {
  const dirty = "# 标题\u0000带\u001b[31m颜色\u0007与\u007f制表\t符";
  const cleaned = deriveOwnerTitle(dirty);
  assert.equal(cleaned, "标题\uFFFD带\uFFFD[31m颜色\uFFFD与\uFFFD制表 符", "控制字符替换成 U+FFFD，TAB 折成一个空格");
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(cleaned), "不再有任何控制字符（TAB 也已折成空格）");
  assert.equal(deriveOwnerTitle("# 制表\t\t符 与   多   空格"), "制表 符 与   多   空格", "只折换行与制表符，普通空格原样");
  // 空格、制表符连成的一整段只折成一个空格（不是每个制表符各折一个）。
  assert.equal(deriveOwnerTitle("# a \t\t b"), "a b");
  assert.equal(deriveOwnerTitle("a\t \t b\tc"), "a b c");
  assert.equal(OWNER_TITLE_MAX_CHARS, 80);
  assert.equal(deriveOwnerTitle(`# ${"a".repeat(80)}`).length, 80, "恰 80 字原样");
  assert.ok(!deriveOwnerTitle(`# ${"a".repeat(80)}`).endsWith("…"));
  const long = deriveOwnerTitle(`# ${"a".repeat(81)}`);
  assert.equal(long, `${"a".repeat(79)}…`, "81 字 → 79 字加省略号，帽含省略号");
  assert.equal(deriveOwnerTitle(`# ${"中".repeat(100)}`), `${"中".repeat(79)}…`);
  const astral = deriveOwnerTitle(`# ${"a".repeat(78)}😀b`);
  assert.equal(astral, `${"a".repeat(78)}…`, "截断点落在代理对中间时整体让一格");
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(astral), "不留半个代理对");
});

test("标题：取最后一条绑定的 prompt.sent；外 run 的、非字符串的、没落盘的都不算", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const twice = builder("run_p2");
    head(twice, { prompt: "# 第一次投递" });
    twice.clock(T0 + 2500).add("prompt.sent", { messageId: "m1", admittedSeq: 3, prompt: "# 第二次投递" });
    twice.add("prompt.sent", { prompt: "# 外 run 追加" }, { runId: "run_other" });
    terminal(twice, { at: T0 + 3000 });
    s.write(s.bucket(ALPHA.slug), "run_p2", twice.events);
    const none = builder("run_p0");
    head(none, { noPrompt: true });
    terminal(none, { at: T0 + 3000 });
    s.write(s.bucket(ALPHA.slug), "run_p0", none.events);
    const bad = builder("run_p1");
    bad.add("run.started", { backend: "claude-code", cwd: CWD });
    bad.add("prompt.sent", { prompt: { not: "a string" } });
    terminal(bad, { at: T0 + 3000 });
    s.write(s.bucket(ALPHA.slug), "run_p1", bad.events);
    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.deepEqual([runOf(snap, "run_p2").title, runOf(snap, "run_p2").titleBasis], ["第二次投递", "heading"]);
    assert.deepEqual([runOf(snap, "run_p0").title, runOf(snap, "run_p0").titleBasis], [null, "none"]);
    assert.deepEqual([runOf(snap, "run_p1").title, runOf(snap, "run_p1").titleBasis], [null, "none"]);
  } finally {
    s.cleanup();
  }
});

test("标题（第 236a 批）：转录里的 prompt 只是一句读任务书文件 → 快照标题取文件名、titleBasis = brief_file，快照里没有目录", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const prompts = {
      run_b1: String.raw`Read and follow D:\private-dir\.wao\briefs\2026-12-05-brief-E4-3-fb-weekly-cross.md`,
      run_b2: String.raw`Read and follow D:\private-dir\.wao\briefs\2026-12-05-brief-E4-3-fb-weekly-cross.md` + "\n\n# 背景\n后面的内容不影响标题",
      run_b4: "# 会审：SKILL.md 补一句会审收口规则\n\n正文",
      run_b5: String.raw`Read and follow D:\private-dir\.wao\briefs\2026-12-07-E4-3-fb-weekly-cross.md exactly (our FB posts: official weekly count vs Metricool). Start by reading AGENTS.md, the header of src/runtime/warehouse/verification.ts. ` + "Do not touch anything outside src/runtime/warehouse. ".repeat(10),
      run_b3: "读一下 README.md 里的安装一节，然后把第三步改成先检查 Node 版本再运行安装脚本，最后补一条常见问题",
    };
    for (const [runId, prompt] of Object.entries(prompts)) {
      const b = builder(runId);
      head(b, { prompt });
      terminal(b, { at: T0 + 3000 });
      s.write(s.bucket(ALPHA.slug), runId, b.events);
    }
    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    for (const runId of ["run_b1", "run_b2"]) {
      assert.deepEqual([runOf(snap, runId).title, runOf(snap, runId).titleBasis], ["E4-3-fb-weekly-cross", "brief_file"], runId);
    }
    assert.deepEqual([runOf(snap, "run_b3").title, runOf(snap, "run_b3").titleBasis], [prompts.run_b3, "first_line"], "只有裸文件名（不带目录）：照旧");
    assert.deepEqual([runOf(snap, "run_b5").title, runOf(snap, "run_b5").titleBasis], ["E4-3-fb-weekly-cross", "brief_file"], "长句、路径在开头：取文件名");
    assert.deepEqual([runOf(snap, "run_b4").title, runOf(snap, "run_b4").titleBasis], ["会审：SKILL.md 补一句会审收口规则", "heading"], "标题行里顺带提到文档：照 heading 取");
    assert.ok(!JSON.stringify(snap).includes("private-dir"), "目录部分不进快照");
  } finally {
    s.cleanup();
  }
});

// ===== 9. 任务类型：读侧判定 =====

test("类型判定顺序：固化值 > 显式标签 > 绑定角色；非法值降级；auditor 为 untyped", () => {
  const decide = (started) => deriveOwnerTaskType(started);
  assert.deepEqual(decide({ taskType: "test", tags: { type: "image" }, roleId: "coder" }), { taskType: "test", typeBasis: "persisted" });
  assert.deepEqual(decide({ tags: { type: "image" }, roleId: "coder" }), { taskType: "image", typeBasis: "tag" });
  assert.deepEqual(decide({ tags: { type: "banana" }, roleId: "coder" }), { taskType: "code", typeBasis: "role" }, "非法标签值不采纳");
  for (const [roleId, taskType] of [["researcher", "research"], ["coder", "code"], ["tester", "test"]]) {
    assert.deepEqual(decide({ roleId }), { taskType, typeBasis: "role" }, roleId);
  }
  for (const roleId of ["auditor", "reviewer", "", "CODER", "coder "]) {
    assert.deepEqual(decide({ roleId }), { taskType: "untyped", typeBasis: "none" }, `role=${JSON.stringify(roleId)}`);
  }
  // roleId 缺失时回退 rolePin（角色库路径）。
  assert.deepEqual(decide({ rolePin: { systemPrompt: "config/roles/tester.md", sha256: "a" } }), { taskType: "test", typeBasis: "role" });
  assert.deepEqual(decide({ rolePin: { systemPrompt: "config/roles/auditor.md", sha256: "a" } }), { taskType: "untyped", typeBasis: "none" });
  // roleId 在场但不合字母表：不回退 rolePin（回退只给"缺失"）。
  assert.deepEqual(decide({ roleId: "not valid!", rolePin: { systemPrompt: "config/roles/tester.md", sha256: "a" } }), { taskType: "untyped", typeBasis: "none" });
  // 空字符串也是在场的坏值（写侧用 null 表示未指定角色）：同样不回退。
  assert.deepEqual(decide({ roleId: "", rolePin: { systemPrompt: "config/roles/coder.md", sha256: "a" } }), { taskType: "untyped", typeBasis: "none" });
  // 只有 null 才回退。
  assert.deepEqual(decide({ roleId: null, rolePin: { systemPrompt: "config/roles/coder.md", sha256: "a" } }), { taskType: "code", typeBasis: "role" });
  // 固化值非法（含读侧结论 untyped）→ 当没有，继续往下判。
  assert.deepEqual(decide({ taskType: "banana", roleId: "coder" }), { taskType: "code", typeBasis: "role" });
  assert.deepEqual(decide({ taskType: "untyped", roleId: "coder" }), { taskType: "code", typeBasis: "role" });
  assert.deepEqual(decide({ taskType: 42, tags: { type: "image" } }), { taskType: "image", typeBasis: "tag" });
  // 什么都没有。
  assert.deepEqual(decide(undefined), { taskType: "untyped", typeBasis: "none" });
  assert.deepEqual(decide({}), { taskType: "untyped", typeBasis: "none" });
  assert.deepEqual(decide({ tags: "image", laneId: "glm-pro" }), { taskType: "untyped", typeBasis: "none" }, "标签不是对象、只有车道没有角色");
});

test("读侧：类型、retryOf 与续修父 runId 只取绑定的事实", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const put = (runId, build) => {
      const b = builder(runId);
      build(b);
      terminal(b, { at: T0 + 3000 });
      s.write(s.bucket(ALPHA.slug), runId, b.events);
    };
    put("run_retry", (b) => head(b, { role: "tester", taskType: "test", retryOf: "run_origin" }));
    put("run_plain", (b) => head(b, { role: "auditor" }));
    put("run_child", (b) => head(b, { parentRunId: "run_parent", role: null, taskType: "code" }));
    // 尾部追加的外 run run.started 带类型：不采信。
    put("run_forged", (b) => {
      head(b, { role: "researcher" });
      b.add("run.started", { backend: "claude-code", cwd: CWD, taskType: "image", retryOf: "run_x" }, { runId: "run_other" });
    });
    // 只认 run.background_submitted 的 parentRunId：session_reuse 的 rootRunId 不是父边。
    put("run_root_only", (b) => {
      head(b);
      b.add("run.session_reuse", { mode: "run_lineage", turn: "resume", rootRunId: "run_root" });
    });
    put("run_bad_retry", (b) => head(b, { retryOf: "../escape" }));
    put("run_self_retry", (b) => head(b, { retryOf: "run_self_retry" }));
    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    const pick = (runId) => {
      const r = runOf(snap, runId);
      return { taskType: r.taskType, typeBasis: r.typeBasis, retryOf: r.retryOf, parentRunId: r.parentRunId, roleId: r.roleId };
    };
    assert.deepEqual(pick("run_retry"), { taskType: "test", typeBasis: "persisted", retryOf: "run_origin", parentRunId: null, roleId: "tester" });
    assert.deepEqual(pick("run_plain"), { taskType: "untyped", typeBasis: "none", retryOf: null, parentRunId: null, roleId: "auditor" });
    assert.deepEqual(pick("run_child"), { taskType: "code", typeBasis: "persisted", retryOf: null, parentRunId: "run_parent", roleId: null });
    assert.deepEqual(pick("run_forged"), { taskType: "research", typeBasis: "role", retryOf: null, parentRunId: null, roleId: "researcher" });
    assert.deepEqual(pick("run_root_only"), { taskType: "code", typeBasis: "role", retryOf: null, parentRunId: null, roleId: "coder" });
    assert.deepEqual(pick("run_bad_retry"), { taskType: "code", typeBasis: "role", retryOf: null, parentRunId: null, roleId: "coder" });
    assert.deepEqual(pick("run_self_retry"), { taskType: "code", typeBasis: "role", retryOf: null, parentRunId: null, roleId: "coder" });
  } finally {
    s.cleanup();
  }
});

test("laneId 与 roleId 必须符合身份字母表 ID_RE，不符合为 null；不因此编造类型", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const put = (runId, build) => {
      const b = builder(runId);
      build(b);
      terminal(b, { at: T0 + 3000 });
      s.write(s.bucket(ALPHA.slug), runId, b.events);
    };
    put("run_lane_upper", (b) => head(b, { laneId: "GLM-PRO" }));
    put("run_lane_space", (b) => head(b, { laneId: "glm pro" }));
    put("run_lane_long", (b) => head(b, { laneId: "l".repeat(33) }));
    put("run_lane_ok", (b) => head(b, { laneId: "kimi_k3.x" }));
    put("run_role_escape", (b) => head(b, { role: "../escape" }));
    put("run_role_tagged", (b) => head(b, { role: "coder\"><script>" }));
    // 坏 roleId 配上合法的 rolePin：上面两条夹具连 pin 也是坏的，区分不了"有没有回退"。
    const withGoodPin = (runId, roleId) => put(runId, (b) => {
      b.add("run.background_submitted", { background: true, cwd: CWD, project: projectFact(ALPHA) });
      b.add("run.state_change", { from: null, to: "pending", reason: "background_spawned" });
      b.clock(T0 + 1000).add("run.started", {
        backend: "claude-code", cwd: CWD, laneId: "glm-pro", roleId,
        rolePin: { systemPrompt: "config/roles/coder.md", sha256: "a".repeat(64) },
      });
    });
    withGoodPin("run_role_bad_pin_ok", "not valid!");
    withGoodPin("run_role_empty_pin_ok", "");
    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    const pick = (runId) => {
      const r = runOf(snap, runId);
      return { laneId: r.laneId, roleId: r.roleId, taskType: r.taskType };
    };
    assert.deepEqual(pick("run_lane_upper"), { laneId: null, roleId: "coder", taskType: "code" }, "大写车道名 → null；角色不受影响");
    assert.deepEqual(pick("run_lane_space"), { laneId: null, roleId: "coder", taskType: "code" });
    assert.deepEqual(pick("run_lane_long"), { laneId: null, roleId: "coder", taskType: "code" }, "超过 32 字符 → null");
    assert.deepEqual(pick("run_lane_ok"), { laneId: "kimi_k3.x", roleId: "coder", taskType: "code" }, "字母表内的照给");
    assert.deepEqual(pick("run_role_escape"), { laneId: "glm-pro", roleId: null, taskType: "untyped" }, "带斜杠的角色名 → null，类型不按它推");
    assert.deepEqual(pick("run_role_tagged"), { laneId: "glm-pro", roleId: null, taskType: "untyped" });
    assert.deepEqual(pick("run_role_bad_pin_ok"), { laneId: "glm-pro", roleId: null, taskType: "untyped" }, "坏 roleId + 合法 pin：不回退到 pin");
    assert.deepEqual(pick("run_role_empty_pin_ok"), { laneId: "glm-pro", roleId: null, taskType: "untyped" }, "空 roleId + 合法 pin：空串算在场的坏值，不回退");
  } finally {
    s.cleanup();
  }
});

// ===== 10. 派发端固化 =====

function makeFakeBackend() {
  return {
    validateAgentPolicy() {},
    async spawn() {
      return {
        backend: "claude-code",
        backendSessionId: "proc_1",
        async *events() {
          yield { kind: "done", reason: "completed" };
        },
        abort: async () => {},
        isAlive: () => false,
      };
    },
  };
}

function makeRegistryFile(dir, agents) {
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({ agents }), "utf8");
  return registryPath;
}

/** 假 spawn：记下 runner 实际收到的 argv（不真的起进程）。 */
function makeFakeSpawn() {
  const calls = [];
  const spawnFn = (cmd, args, opts) => {
    const call = { cmd, args, opts, stdinText: null };
    calls.push(call);
    return {
      unref() {},
      stdin: { once() {}, end(text, cb) { call.stdinText = String(text ?? ""); cb?.(); } },
    };
  };
  return { spawnFn, calls };
}

function argValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

/** 会审席派发桩：记下每次派发收到的入参。 */
function captureCall() {
  const calls = [];
  const wrapped = async (input) => {
    calls.push(input);
    return { accepted: true, runId: `run_seat_${calls.length}`, state: "pending" };
  };
  return { calls, wrapped };
}

/** 进程内跑 runner 入口（stdin / stdout 走注入缝，见文件头）。 */
async function runCapturedRunner(runnerArgs, options) {
  const lines = [];
  await runMain(runnerArgs, {
    stdin: Readable.from([]),
    stdout: { write: (chunk) => { lines.push(String(chunk)); return true; } },
    ...options,
  });
  return lines.join("");
}

async function captureLog(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.map(String).join(" ")); };
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return lines.join("\n");
}

const firstEventOf = async (file, type) => (await readTranscript(file)).find((e) => e.type === type);

test("RunManager.start：taskType 选项与 retryOf 固化进 run.started；显式标签 type=image 优先", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-owner-rm-start-"));
  try {
    const config = { registry: "x", runDir: dir, pollInterval: 10, waitTimeout: 5000, timeout: 5000, retries: 0 };
    const readRegistry = async () => ({
      getAgent: (id) => ({ id, backend: "claude-code", cwd: dir, model: { id: "glm-5.3" } }),
      listAgents: () => [],
    });
    const manager = new RunManager({ config, readRegistry, transcriptDir: dir, backendFor: () => makeFakeBackend() });
    const run = await manager.start("coder_hq", { prompt: "p", taskType: "test", retryOf: "run_origin" });
    await run.waitForCompletion({});
    const started = await firstEventOf(run.transcript.filePath, "run.started");
    assert.equal(started.taskType, "test");
    assert.equal(started.retryOf, "run_origin");

    // 不给就没有这两个键（载荷字节兼容）。
    const plain = await manager.start("coder_hq", { prompt: "p" });
    await plain.waitForCompletion({});
    const plainStarted = await firstEventOf(plain.transcript.filePath, "run.started");
    assert.equal("taskType" in plainStarted, false);
    assert.equal("retryOf" in plainStarted, false);

    // 显式标签 type=image 是操作者对这一次运行的声明：优先于传进来的 taskType
    //（续修 / retry 的继承值）。只带标签、不带 taskType 时同样固化成 image。
    const tagged = await manager.start("coder_hq", { prompt: "p", tags: "type=image", taskType: "code" });
    await tagged.waitForCompletion({});
    const taggedStarted = await firstEventOf(tagged.transcript.filePath, "run.started");
    assert.equal(taggedStarted.taskType, "image", "标签赢过继承值");
    assert.deepEqual(taggedStarted.tags, { type: "image" });
    const taggedOnly = await manager.start("coder_hq", { prompt: "p", tags: ["team=alpha", "type=image"] });
    await taggedOnly.waitForCompletion({});
    assert.equal((await firstEventOf(taggedOnly.transcript.filePath, "run.started")).taskType, "image");
    // 别的标签值不产生类型。
    const otherTag = await manager.start("coder_hq", { prompt: "p", tags: "type=banana" });
    await otherTag.waitForCompletion({});
    assert.equal("taskType" in (await firstEventOf(otherTag.transcript.filePath, "run.started")), false);
  } finally {
    rmrfRetry(dir);
  }
});

test("RunManager.start：非法 taskType / retryOf 在写转录、spawn、建 worktree 之前拒绝——用开启隔离的派发验证", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-owner-rm-start-iso-"));
  try {
    const spawned = [];
    const backend = {
      validateAgentPolicy() {},
      async spawn() {
        spawned.push(Date.now());
        return {
          backend: "claude-code",
          backendSessionId: "proc_1",
          async *events() {
            yield { kind: "done", reason: "completed" };
          },
          abort: async () => {},
          isAlive: () => false,
        };
      },
    };
    const worktrees = [];
    const config = { registry: "x", runDir: dir, pollInterval: 10, waitTimeout: 5000, timeout: 5000, retries: 0 };
    const readRegistry = async () => ({
      getAgent: (id) => ({ id, backend: "claude-code", cwd: dir, model: { id: "glm-5.3" } }),
      listAgents: () => [],
    });
    const manager = new RunManager({
      config,
      readRegistry,
      transcriptDir: dir,
      backendFor: () => backend,
      // 假的建树缝：只记账并返回 worktree 信息（与 runManager.test.js 同款），不真的建树。
      createWorktreeFn: async (source, runId) => {
        worktrees.push(runId);
        return { path: join(dir, `wt_${runId}`), branch: `wao/${runId}` };
      },
    });
    // 不隔离的派发本来就不建 worktree，"零 worktree"数什么都是零——所以这里一律开启隔离。
    const startIsolated = (options) => manager.start("coder_hq", { prompt: "p", isolate: true, ...options });

    // 夹具前提：同一夹具下合法派发确实建了 worktree——证明下面的"零"是数出来的，不是数不到。
    const legal = await startIsolated({ taskType: "test" });
    await legal.waitForCompletion({});
    const legalStarted = await firstEventOf(legal.transcript.filePath, "run.started");
    assert.deepEqual(worktrees, [legal.runId], "合法值 + 隔离 → 恰好建了一棵 worktree");
    assert.equal(legalStarted.worktreePath, join(dir, `wt_${legal.runId}`), "worktree 事实落进了 run.started");
    assert.equal(legalStarted.worktreeStrategy, "persistent");
    assert.equal(legalStarted.taskType, "test");
    assert.equal(spawned.length, 1);

    const transcriptsBefore = listTranscriptsDeep(dir).length;
    // "untyped" 是闭集里的读侧结论，固定文案本身会点名它，所以只对其余值查"不回显"。
    for (const [field, value] of [["taskType", "untyped"], ["taskType", "banana"], ["taskType", 42], ["retryOf", "../escape"], ["retryOf", ""]]) {
      await assert.rejects(
        () => startIsolated({ [field]: value }),
        (e) => {
          assert.match(e.message, new RegExp(`^RunManager\\.start: ${field}`), "固定文案点名是哪个选项");
          if (!["", "untyped"].includes(String(value))) {
            assert.ok(!e.message.includes(String(value)), "不回显收到的值");
          }
          return true;
        },
        `非法 ${field}=${JSON.stringify(value)}`,
      );
    }
    assert.equal(listTranscriptsDeep(dir).length, transcriptsBefore, "零新转录");
    assert.equal(spawned.length, 1, "零 spawn");
    assert.deepEqual(worktrees, [legal.runId], "零 worktree");
  } finally {
    rmrfRetry(dir);
  }
});

test("runner：--tag type=image 与 --task-type 都固化成 run.started.taskType（经真实 argv 解析）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-owner-rm-runner-"));
  try {
    const registryPath = makeRegistryFile(dir, { bg_worker: { backend: "claude-code", cwd: dir } });
    // runner 入口自己就是 argv[0] 之后的那串参数：位置参数是 agentId，其余是旗标。
    // 第 160 批：runner 只认派发方显式给出的 --lanes-merge sha256:<hex>（任何路径的
    // 注册表都与本安装车道表合成；"off" 只留给对象注入缝）。本用例的临时注册表里
    // 只有自包含条目 —— 传本安装车道表的哈希，合成结果就是它。
    const { loadLanesConfig } = await import("../../src/dispatchResolution.js");
    const base = ["--run-dir", dir, "--registry", registryPath, "--lanes-merge", `sha256:${loadLanesConfig().sha256}`, "--poll-interval", "10"];
    const run = async (runId, extra) => {
      await runCapturedRunner(
        ["bg_worker", "--prompt", "x", "--run-id", runId, ...base, ...extra],
        { backendFor: () => makeFakeBackend() },
      );
      return firstEventOf(resolveTranscriptPath(dir, runId), "run.started");
    };
    const tagged = await run("run_bg_tag", ["--tag", "type=image"]);
    assert.equal(tagged.taskType, "image");
    assert.deepEqual(tagged.tags, { type: "image" });
    const threaded = await run("run_bg_type", ["--task-type", "delivery_review"]);
    assert.equal(threaded.taskType, "delivery_review");
    assert.equal("tags" in threaded, false, "--task-type 不是标签");
    const plain = await run("run_bg_plain", []);
    assert.equal("taskType" in plain, false, "都不给就没有这个键");
  } finally {
    rmrfRetry(dir);
  }
});

test("runner 启动失败时合成的 run.started 写入的类型与 RunManager.start 会固化的一致：标签 type=image 优先，否则合法的 --task-type，否则不写", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-owner-rm-startup-"));
  try {
    let n = 0;
    const failStart = async ({ taskType, tags } = {}) => {
      n += 1;
      const runId = `run_sf_${n}`;
      // 注册表里没有这个 agent：RunManager.start 在 spawn 之前抛错，runner 走启动失败收口。
      const result = await runBackground({
        agentId: "ghost_agent",
        prompt: "x",
        registry: { agents: {} },
        runDir: dir,
        runId,
        ...(taskType !== undefined ? { taskType } : {}),
        ...(tags !== undefined ? { tags } : {}),
        backendFor: () => makeFakeBackend(),
        waitTimeout: 3000,
        pollInterval: 10,
      });
      assert.equal(result.failed, true, `启动失败应收口为 failed（${JSON.stringify(result)}）`);
      return firstEventOf(resolveTranscriptPath(dir, runId), "run.started");
    };
    const typed = await failStart({ taskType: "delivery_review" });
    assert.equal(typed.backend, "backgroundRunner", "夹具前提：这是 runner 合成的那条 run.started");
    assert.equal(typed.taskType, "delivery_review", "合法的 --task-type 一并写进去");
    assert.equal("taskType" in await failStart({ taskType: "banana" }), false, "闭集外的不写");
    assert.equal("taskType" in await failStart({}), false, "都没给就不写");
    // 只靠 --tag type=image 的运行（本批以前的生图运行）：启动失败也要固化 image，否则这类
    // 运行的类型恰好在失败时丢失。
    assert.equal((await failStart({ tags: "type=image" })).taskType, "image", "只带 --tag type=image → image");
    assert.equal((await failStart({ tags: ["team=alpha", "type=image"] })).taskType, "image", "多个标签里有一个 type=image 也算");
    assert.equal(
      (await failStart({ tags: "type=image", taskType: "code" })).taskType,
      "image",
      "标签与 --task-type 都给时标签优先（与 RunManager.start 一致）",
    );
    assert.equal("taskType" in await failStart({ tags: "type=banana" }), false, "别的标签值不产生类型");
    assert.equal(
      (await failStart({ tags: "type=banana", taskType: "test" })).taskType,
      "test",
      "标签不是 image 时用合法的 --task-type",
    );
  } finally {
    rmrfRetry(dir);
  }
});

test("dispatchRun：taskType 以 --task-type 交给 runner；不给则 argv 没有这个旗标；非法值零转录零 fork", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-owner-rm-dispatch-"));
  try {
    const runDir = join(dir, "runs");
    const registryPath = makeRegistryFile(dir, { coder_hq: { backend: "claude-code", cwd: dir } });
    const base = { agentId: "coder_hq", prompt: "p", registryPath, runDir, readOnly: true };

    const typed = makeFakeSpawn();
    const result = await dispatchRun({ ...base, taskType: "plan_review", spawnFn: typed.spawnFn });
    assert.equal(result.accepted, true, `accepted（${JSON.stringify(result)}）`);
    assert.equal(typed.calls.length, 1);
    assert.equal(argValue(typed.calls[0].args, "--task-type"), "plan_review");
    assert.equal(typed.calls[0].args.filter((a) => a === "--task-type").length, 1, "恰好一条");

    const plain = makeFakeSpawn();
    await dispatchRun({ ...base, spawnFn: plain.spawnFn });
    assert.equal(plain.calls[0].args.includes("--task-type"), false, "不给 taskType → argv 逐字节不变");

    const refused = makeFakeSpawn();
    const acceptedBefore = listTranscriptsDeep(runDir).length;
    assert.equal(acceptedBefore, 2, "夹具前提：此前两次正常派发各写了一份转录");
    for (const bad of ["untyped", "banana", "CODE", "", 42, {}]) {
      await assert.rejects(
        () => dispatchRun({ ...base, taskType: bad, spawnFn: refused.spawnFn }),
        (e) => {
          assert.match(e.message, /^dispatchRun: taskType/);
          if (!["", "untyped"].includes(String(bad))) {
            assert.ok(!e.message.includes(String(bad)), "不回显收到的值（\"untyped\" 是固定文案点名的保留值）");
          }
          return true;
        },
        `非法 taskType=${JSON.stringify(bad)}`,
      );
    }
    assert.equal(refused.calls.length, 0, "零 fork");
    assert.equal(listTranscriptsDeep(runDir).length, acceptedBefore, "零转录：被拒的派发不留孤儿 pending 转录");
    // undefined 与 null 都是“不给”。
    const absent = makeFakeSpawn();
    await dispatchRun({ ...base, taskType: undefined, spawnFn: absent.spawnFn });
    await dispatchRun({ ...base, taskType: null, spawnFn: absent.spawnFn });
    assert.equal(absent.calls.every((c) => !c.args.includes("--task-type")), true);
  } finally {
    rmrfRetry(dir);
  }
});

test("会审席位：按有无 reviewedRunId 把 plan_review / delivery_review 交给派发", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-owner-rm-consult-"));
  try {
    const invoke = async (extra) => {
      const { calls, wrapped } = captureCall();
      await runConsult({
        briefText: "## Q1 方案可行吗\n",
        seats: [{ agentId: "seat_a" }, { agentId: "seat_b" }],
        registryPath: join(dir, "agents.json"),
        runDir: join(dir, "runs"),
        consultsDir: join(dir, "consults"),
        budgetFloorMs: 0,
        budgetMs: 0,
        env: {},
        nowFn: () => NOW,
        sleepFn: async () => {},
        idFn: () => "consult_20261124120000000ownrm0",
        dispatchFn: wrapped,
        registryAttempt: {
          registry: { getAgent: () => { throw new Error("nope"); }, listAgents: () => [] },
          error: null,
          laneFacts: makeLaneFactsHandle(),
        },
        readTranscriptFn: async () => { throw new Error("ENOENT stub"); },
        writeFileFn: async () => {},
        mkdirFn: async () => {},
        renameFn: async () => {},
        rmFn: async () => {},
        ...extra,
      });
      return calls.map((c) => ({ agentId: c.agentId, taskType: c.taskType, readOnly: c.readOnly }));
    };
    assert.deepEqual(await invoke({}), [
      { agentId: "seat_a", taskType: "plan_review", readOnly: true },
      { agentId: "seat_b", taskType: "plan_review", readOnly: true },
    ]);
    assert.deepEqual(await invoke({ reviewedRunId: "run_under_review" }), [
      { agentId: "seat_a", taskType: "delivery_review", readOnly: true },
      { agentId: "seat_b", taskType: "delivery_review", readOnly: true },
    ], "被审 run 在场 → 交付会审");
    assert.deepEqual(await invoke({ reviewedRunId: "" }), [
      { agentId: "seat_a", taskType: "plan_review", readOnly: true },
      { agentId: "seat_b", taskType: "plan_review", readOnly: true },
    ], "空串等于没有");
  } finally {
    rmrfRetry(dir);
  }
});

test("persistedOwnerTaskType / parseTags：RunManager.start 与 runner 的启动失败收口共用同一处判定", () => {
  assert.deepEqual(parseTags("type=image"), { type: "image" });
  assert.deepEqual(parseTags(["team=alpha", "note=a=b=c"]), { team: "alpha", note: "a=b=c" }, "值里的 = 原样保留");
  assert.deepEqual(parseTags([]), {});
  // 显式标签 type=image 优先于传入的 taskType（续修 / retry 的继承值）。
  assert.equal(persistedOwnerTaskType(parseTags("type=image"), "code"), "image", "标签赢过继承值");
  assert.equal(persistedOwnerTaskType(parseTags("type=image"), "banana"), "image");
  assert.equal(persistedOwnerTaskType(parseTags("type=image"), undefined), "image", "只带标签");
  // 标签不是 image：用合法的 taskType，否则不写。
  assert.equal(persistedOwnerTaskType(parseTags("type=banana"), "code"), "code");
  assert.equal(persistedOwnerTaskType(parseTags("team=alpha"), "test"), "test");
  assert.equal(persistedOwnerTaskType(undefined, "code"), "code");
  for (const [tags, taskType] of [[undefined, "banana"], [undefined, "untyped"], [undefined, undefined], [null, null], [parseTags("type=banana"), "untyped"]]) {
    assert.equal(persistedOwnerTaskType(tags, taskType), null, `tags=${JSON.stringify(tags)} taskType=${String(taskType)}`);
  }
});

test("inheritableOwnerTaskType：固化值合法用固化值；否则 tags.type=image 给 image（本批以前的生图运行）；其余 null", () => {
  assert.equal(inheritableOwnerTaskType({ taskType: "code" }), "code");
  assert.equal(inheritableOwnerTaskType({ taskType: "image", tags: { type: "banana" } }), "image", "固化值赢过标签");
  assert.equal(inheritableOwnerTaskType({ tags: { type: "image" } }), "image", "只有标签的旧生图运行");
  assert.equal(inheritableOwnerTaskType({ taskType: "banana", tags: { type: "image" } }), "image", "固化值非法 → 退到标签");
  assert.equal(inheritableOwnerTaskType({ taskType: "untyped", tags: { type: "image" } }), "image");
  assert.equal(inheritableOwnerTaskType({ tags: { type: "banana" } }), null);
  assert.equal(inheritableOwnerTaskType({ tags: "image" }), null, "标签不是对象");
  assert.equal(inheritableOwnerTaskType({ taskType: "untyped" }), null, "读侧结论不继承");
  assert.equal(inheritableOwnerTaskType({}), null);
  assert.equal(inheritableOwnerTaskType(undefined), null);
});

test("CLI retry：新运行继承原运行的 taskType（含只有标签的旧生图运行）并写 retryOf；原运行没有就不写类型", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-owner-rm-retry-"));
  try {
    const writeSource = (runId, startedFields) => {
      const b = builder(runId, { agentId: "coder_hq" });
      b.add("run.started", { backend: "claude-code", cwd: dir, model: { id: "glm-5.3" }, ...startedFields });
      b.add("prompt.sent", { prompt: "# 原任务" });
      terminal(b, { at: T0 + 1000 });
      return sWrite(dir, runId, b.events);
    };
    writeSource("run_origin", { taskType: "code" });
    writeSource("run_untyped_src", {});
    writeSource("run_tagged_src", { tags: { type: "image" } });
    writeSource("run_other_tag_src", { tags: { type: "banana" } });
    const forgedFile = writeSource("run_forged_src", { taskType: "image" });
    // 尾部追加一条同 runId 的 run.started（伪造，声称另一个类型）：retry 只认首条。
    await appendFile(forgedFile, `${JSON.stringify({
      seq: 99, ts: iso(T0 + 2000), type: "run.started", runId: "run_forged_src", agentId: "coder_hq",
      backend: "claude-code", cwd: dir, taskType: "plan_review",
    })}\n`, "utf8");
    writeSource("run_bad_src", { taskType: "banana" });
    const config = {
      registry: "x", runDir: dir, pollInterval: 10, waitTimeout: 5000, timeout: 5000, retries: 0,
      backendFor: () => makeFakeBackend(),
      // b158a 修复一：本用例的注册表是注入句柄（自包含、无 rawEntries），显式让
      // 车道表加载返回 null = 停用合并（同"外来注册表自包含"语义）。
      loadLanesConfigFn: () => null,
      readRegistry: async () => ({
        getAgent: (id) => ({ id, backend: "claude-code", cwd: dir, model: { id: "glm-5.3" } }),
        listAgents: () => [],
      }),
    };
    const retry = async (runId) => {
      const out = await captureLog(() => retryCommand([runId, "--run-dir", dir], config));
      const parsed = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
      const started = await firstEventOf(parsed.transcript, "run.started");
      return { parsed, started };
    };
    const inherited = await retry("run_origin");
    assert.equal(inherited.started.taskType, "code");
    assert.equal(inherited.started.retryOf, "run_origin");
    assert.equal(inherited.parsed.originalRunId, "run_origin");
    const bare = await retry("run_untyped_src");
    assert.equal("taskType" in bare.started, false);
    assert.equal(bare.started.retryOf, "run_untyped_src");
    // 本批以前的生图运行只有标签：新运行把它固化成 taskType。
    const tagged = await retry("run_tagged_src");
    assert.equal(tagged.started.taskType, "image", "只有标签的原运行 → 新运行固化 image");
    assert.equal("tags" in tagged.started, false, "retry 没带 --tag，标签不继承（类型继承来自固化值）");
    assert.equal(tagged.started.retryOf, "run_tagged_src");
    const otherTag = await retry("run_other_tag_src");
    assert.equal("taskType" in otherTag.started, false, "别的标签值不产生类型");
    const forged = await retry("run_forged_src");
    assert.equal(forged.started.taskType, "image", "取首条绑定的 run.started，尾部伪造不采信");
    assert.equal(forged.started.retryOf, "run_forged_src");
    const corrupt = await retry("run_bad_src");
    assert.equal("taskType" in corrupt.started, false, "原值非法 → 不继承，retry 照常");
    assert.equal(corrupt.started.retryOf, "run_bad_src");
    // 让新运行的后台事件循环写完终态再清理目录。
    await new Promise((resolve) => setTimeout(resolve, 200));
  } finally {
    rmrfRetry(dir);
  }
});

/** 把事件数组落成一个 JSONL 转录（返回路径）。 */
function sWrite(dir, runId, events) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${runId}.jsonl`);
  writeFileSync(file, jsonl(events), "utf8");
  return file;
}

// ===== 11. 续修传播（一次性 Git 仓库 + 链接工作树）=====

function git(args, cwd) {
  return String(execSync(`git ${args}`, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] })).trim();
}

function makeRepo(prefix) {
  const repo = mkdtempSync(join(tmpdir(), prefix));
  git("init -b main", repo);
  git("config user.email t@t.com", repo);
  git("config user.name T", repo);
  writeFileSync(join(repo, "README.md"), "base\n", "utf8");
  git("add -A", repo);
  git("commit -m base", repo);
  return repo;
}

function buildCommittedParent(repo, runId) {
  const wt = join(repo, ".wao-worktrees", runId);
  git(`worktree add -b wao/${runId} "${wt}"`, repo);
  const base = git("rev-parse HEAD", repo);
  writeFileSync(join(wt, "keep.txt"), "changed\n", "utf8");
  git("add -A", wt);
  git(`-c user.name="WAO Delivery" -c user.email="wao-delivery@local" commit -m "wao-delivery: ${runId}"`, wt);
  return { wt, base, deliveryCommit: git("rev-parse HEAD", wt), branch: `wao/${runId}` };
}

test("续修：子运行的 runner argv 带父运行可继承的任务类型（固化值，或只有标签的旧生图运行）；没有或值非法就不传", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-owner-rm-continue-"));
  const repos = [];
  try {
    const continueOnce = async (parentStartedFields) => {
      const repo = makeRepo("wao-owner-rm-repo-");
      repos.push(repo);
      const runId = `run_parent_${repos.length}`;
      const parent = buildCommittedParent(repo, runId);
      const b = builder(runId, { agentId: "coder_hq" });
      b.add("run.background_submitted", { background: true, cwd: repo, deliveryRequested: true });
      b.add("run.state_change", { from: null, to: "pending", reason: "background_spawned" });
      b.add("run.started", {
        backend: "claude-code", cwd: repo, worktreePath: parent.wt, worktreeBranch: parent.branch,
        delivery: { mode: "git_commit_v1", baseCommit: parent.base, allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
        ...parentStartedFields,
      });
      b.add("run.session_reuse", { mode: "run_lineage", turn: "first", rootRunId: runId });
      b.add("session.created", { backend: "claude-code", backendSessionId: "provider-session-1", serveUrl: null });
      b.add("run.delivery_created", {
        deliveryCommit: parent.deliveryCommit,
        delivery: {
          schemaVersion: 1, kind: "git_commit", runId,
          baseCommit: parent.base, deliveryCommit: parent.deliveryCommit, branch: parent.branch, worktreePath: parent.wt,
          allowedPaths: ["keep.txt"], changedFiles: ["keep.txt"], verification: { commands: ["node --test"] },
          acceptance: { status: "pending", reviewerType: "lead_agent" }, integration: { status: "pending", targetCommit: null },
        },
      });
      b.add("run.state_change", { from: "pending", to: "completed", reason: "done" });
      sWrite(dir, runId, b.events);
      const registryPath = makeRegistryFile(dir, { coder_hq: { backend: "claude-code", cwd: repo } });
      const { spawnFn, calls } = makeFakeSpawn();
      const result = await continueRun({
        parentRunId: runId, prompt: "correct it",
        delivery: { mode: "git_commit_v1", allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
        runDir: dir, authorizedWorkspaceRoot: repo, registryPath, spawnFn, backendFor: () => ({ supportsSessionReuse: true }),
      });
      return { result, args: calls[0]?.args, parentRunId: runId };
    };
    const typed = await continueOnce({ taskType: "code" });
    assert.equal(typed.result.accepted, true, `accepted（${typed.result.rejectionReason}）`);
    assert.equal(argValue(typed.args, "--task-type"), "code");
    // 子转录的父边是派发器写的持久事实。
    const childSubmitted = await firstEventOf(typed.result.transcriptPath, "run.background_submitted");
    assert.equal(childSubmitted.continuation, true);
    assert.equal(childSubmitted.parentRunId, typed.parentRunId);

    // 本批以前的生图运行只有标签：子运行继承 image。
    const tagged = await continueOnce({ tags: { type: "image" } });
    assert.equal(tagged.result.accepted, true, `accepted（${tagged.result.rejectionReason}）`);
    assert.equal(argValue(tagged.args, "--task-type"), "image", "只有标签的父运行 → 子运行继承 image");

    const plain = await continueOnce({});
    assert.equal(plain.result.accepted, true, `accepted（${plain.result.rejectionReason}）`);
    assert.equal(argValue(plain.args, "--task-type"), undefined, "父运行没有可继承的类型 → 不传");

    const corrupt = await continueOnce({ taskType: "banana" });
    assert.equal(corrupt.result.accepted, true, "类型只是分类标签，父值非法不拦续修");
    assert.equal(argValue(corrupt.args, "--task-type"), undefined, "但不继承非法值");
  } finally {
    rmrfRetry(dir);
    for (const repo of repos) rmrfRetry(repo);
  }
});

// ===== 12. 快照里没有路径 =====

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

test("快照里没有任何路径：键集是白名单，任何字符串都不含运行目录、桶目录、cwd、工作树、转录或租约路径", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    s.writeProject(BETA);
    const b = builder("run_leak");
    // 事实说它属于 beta、文件却放在 alpha 桶里：两个桶的 slug 与名字都要过一遍路径检查。
    head(b, {
      project: projectFact(BETA),
      worktreePath: `${CWD}\\.wao-worktrees\\run_leak`,
      prompt: "# 读 D:/private/briefs/plan.md\n",
      deliveryRequested: true,
    });
    working(b, { at: T0 + 3000 });
    terminal(b, { at: T0 + 5000 });
    s.write(s.bucket(ALPHA.slug), "run_leak", b.events);
    s.write(s.bucket(BETA.slug), "run_unc", [null]);
    s.lease("run_leak", { pid: 4242, heartbeatAt: NOW, claimedAt: iso(NOW), nonce: "n" });
    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });

    assert.deepEqual(Object.keys(snap).sort(), ["consults", "generatedAt", "projects", "runs"]);
    for (const p of snap.projects) {
      assert.deepEqual(Object.keys(p).sort(), ["branchesObservedAt", "consultRecords", "name", "repo", "slug"]);
    }
    const RUN_KEYS = [
      "agentId", "availability", "deliveryRequested", "lastEffectAt", "lastHeartbeatAt", "lastProcessActiveAt", "lastVitalAt", "laneId",
      "liveness", "parentRunId", "project", "quietSince", "quietSinceSeq", "readOnly", "retryOf", "roleId", "runId", "stage", "stageSince",
      "startedAt", "state", "taskType", "terminal", "terminalAt", "terminalSeq", "title", "titleBasis", "typeBasis",
      // 第 140b 批：交付、失败、额度、谱系。
      "capacity", "delivery", "failure", "legalDecision", "lineageRootConflict", "lineageRootRunId",
      "supersessionUndeterminable", "superseded", "supersededByRunId",
      // 第 238 批：谱系根转录里的 run.lineage_closed 时间。
      "lineageClosedAt",
      // 时段统计（/api/period 经 ownerPeriod）读的自身用量 { fresh, cached } | null。
      "usage",
      // 第 312 批：按 basis 分组的模型请求累计（outputTokens/generationMs/requests/ttftP50Ms）| null。
      "modelRequests",
      // 第 313 批：在跑运行最近 5 分钟按 basis 生成速度；已结束或读不出时 null。
      "tokensPerSec",
      // 第 331b 批：worker 停手提问事实（kind / 答复子运行 / 答复时刻）| null。
      "workerQuestion",
    ].sort();
    assert.equal(snap.runs.length, 2, "夹具前提：一个可读运行 + 一个读不出的运行");
    for (const run of snap.runs) {
      assert.deepEqual(Object.keys(run).sort(), RUN_KEYS, `${run.runId} 的键集（DTO 白名单；加键必须过这里）`);
      if (run.project !== null) assert.deepEqual(Object.keys(run.project).sort(), ["name", "slug"], "project 恰两键");
      // 交付对象也是白名单：deliveryRef 的其余字段（worktreePath 等）不整包透传。
      if (run.delivery !== null) {
        assert.deepEqual(Object.keys(run.delivery).sort(), [
          "acceptance", "ambiguous", "branchPresent", "branches", "changedCount", "commit", "isolationFailure", "packagingFailure",
          "settledAt", "settledSeq", "settlement", "verification", "verificationPending", "verificationQueued",
        ], `${run.runId} 的 delivery 键集`);
        assert.deepEqual(Object.keys(run.delivery.settlement).sort(), ["reason", "status"]);
        assert.deepEqual(Object.keys(run.delivery.acceptance).sort(), ["decidedAt", "decidedSeq", "status"]);
      }
    }
    // 这个夹具里的运行请求了交付、终态却既没打包也没隔离证据：如实是判不出的收口，不是"没有"。
    assert.deepEqual(runOf(snap, "run_leak").delivery, {
      settlement: { status: "undeterminable", reason: "terminal_delivery_ambiguous" },
      commit: null,
      changedCount: null,
      verification: null,
      acceptance: { status: null, decidedAt: null, decidedSeq: null },
      settledAt: null,
      settledSeq: null,
      ambiguous: false,
      packagingFailure: null,
      isolationFailure: null,
      branchPresent: null, // 项目仓库不存在 → 没有分支观测
      branches: null, // 第 238 批：仓库读不出 → 落点不给结论
      verificationQueued: false, // 第 255 批：这里没有验证在等，本来就不排队
      verificationPending: false, // 第 255 批续修 2：交付验证待结果的转录事实
    });
    assert.equal(runOf(snap, "run_leak").failure, null, "没失败就没有失败事实");
    assert.equal(runOf(snap, "run_leak").capacity, null);
    assert.equal(runOf(snap, "run_leak").title, "读 …/plan.md", "标题首行里的绝对路径折成 …/最后一段");
    assert.deepEqual(runOf(snap, "run_leak").project, { slug: BETA.slug, name: BETA.name });
    const { keys, strings } = collect(snap);
    for (const key of keys) {
      // supersessionUndeterminable 含 "session" 字样但是谱系判定字段，不是路径类键。
      if (key === "supersessionUndeterminable") continue;
      assert.ok(!/path|cwd|dir|file|worktree|tree|pid|session|registry|key\b/i.test(key), `快照里不得出现路径类键名：${key}`);
    }
    const variants = (p) => [p, p.replace(/\\/g, "/")];
    const needles = [
      ...variants(s.base), ...variants(s.runDir), ...variants(s.bucket(ALPHA.slug)), ...variants(s.bucket(BETA.slug)),
      ...PRIVATE_PATHS.flatMap(variants),
      ".jsonl", ".owner-", "proc_4242",
    ];
    assert.ok(strings.length > 20, "夹具前提：快照里有足够多的字符串可供检查");
    for (const str of strings) {
      for (const needle of needles) {
        assert.ok(!str.includes(needle), `快照字符串泄漏了路径/标识：${JSON.stringify(str)} 含 ${JSON.stringify(needle)}`);
      }
    }
    // 通用形状检查（不只靠上面预置的样本串）：任何字符串都不得出现绝对路径形状。
    const ABSOLUTE_PATH_SHAPE = /[A-Za-z]:[\\/]|\\\\[^\s]|(?:^|\s)\//;
    for (const str of strings) {
      assert.ok(!ABSOLUTE_PATH_SHAPE.test(str), `快照字符串出现了绝对路径形状：${JSON.stringify(str)}`);
    }
    assert.ok(!JSON.stringify(snap).includes("repos"), "连转义后的形式也不得出现");
  } finally {
    s.cleanup();
  }
});

function workerQuestionEvents(runId, at, kind = "lead_decision_required") {
  const b = builder(runId);
  head(b, { at, deliveryRequested: true });
  working(b, { at: at + 3000 });
  b.clock(at + 5000).add("run.state_change", { from: "running", to: "failed", reason: "worker_question" });
  b.add("run.worker_question", { kind });
  return b.events;
}

function continuationEvents(runId, at, { parentRunId, rootRunId = parentRunId, priorRunId = null, noStarted = false }) {
  const b = builder(runId);
  head(b, { at, deliveryRequested: true, parentRunId, noStarted });
  b.events[0].rootRunId = rootRunId;
  if (noStarted) {
    b.clock(at + 2000).add("run.state_change", { from: "pending", to: "failed", reason: "startup_failed" });
    return b.events;
  }
  if (priorRunId !== null) {
    b.clock(at + 2500).add("run.session_reuse", { mode: "run_lineage", turn: "resume", rootRunId, priorRunId });
  }
  working(b, { at: at + 3000 });
  return b.events;
}

test("第 331b 批：快照行的 workerQuestion —— 未答复 / 直接答复（取最早）/ 失败首答后 priorRunId 答复 / 读不出的子运行不算", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const bucket = s.bucket(ALPHA.slug);
    // 1) 直接答复：两个已启动续修子运行都指向 Q，取开始时刻最早的那个。
    s.write(bucket, "run_wq_direct_q", workerQuestionEvents("run_wq_direct_q", T0, "scope_expansion_required"));
    s.write(bucket, "run_wq_direct_late", continuationEvents("run_wq_direct_late", T0 + 20_000, { parentRunId: "run_wq_direct_q" }));
    s.write(bucket, "run_wq_direct_early", continuationEvents("run_wq_direct_early", T0 + 8_000, { parentRunId: "run_wq_direct_q" }));
    // 2) Q -> C 启动失败 -> G 启动（G.parentRunId=C、G.priorRunId=Q）。
    s.write(bucket, "run_wq_prod_q", workerQuestionEvents("run_wq_prod_q", T0));
    s.write(bucket, "run_wq_prod_c", continuationEvents("run_wq_prod_c", T0 + 6_000, { parentRunId: "run_wq_prod_q", noStarted: true }));
    s.write(bucket, "run_wq_prod_g", continuationEvents("run_wq_prod_g", T0 + 30_000, {
      parentRunId: "run_wq_prod_c", rootRunId: "run_wq_prod_q", priorRunId: "run_wq_prod_q",
    }));
    // 3) 子运行转录读不出 → 不能证明答复，提问保持未答复。
    s.write(bucket, "run_wq_blind_q", workerQuestionEvents("run_wq_blind_q", T0));
    const blindFile = s.write(bucket, "run_wq_blind_child", continuationEvents("run_wq_blind_child", T0 + 6_000, { parentRunId: "run_wq_blind_q" }));
    // 4) 已启动但自己的开始时刻读不出 → 算答复，answeredAt 为 null。
    s.write(bucket, "run_wq_nostart_q", workerQuestionEvents("run_wq_nostart_q", T0));
    const noStart = builder("run_wq_nostart_child");
    noStart.clock(T0 + 6_000).add("run.background_submitted", {
      background: true, cwd: CWD, deliveryRequested: true, project: projectFact(ALPHA),
      continuation: true, parentRunId: "run_wq_nostart_q", rootRunId: "run_wq_nostart_q",
    });
    noStart.add("run.state_change", { from: null, to: "pending", reason: "background_spawned" });
    noStart.clock(T0 + 7_000).add("session.created", { backend: "claude-code", backendSessionId: "proc_4242", serveUrl: null });
    noStart.clock(T0 + 8_000).add("run.state_change", { from: "pending", to: "running", reason: "first_event" });
    s.write(bucket, "run_wq_nostart_child", noStart.events);

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    let snap = model.snapshot({ now: NOW });
    const rowOf = (runId) => snap.runs.find((run) => run.runId === runId);
    assert.deepEqual(rowOf("run_wq_direct_q").workerQuestion, {
      kind: "scope_expansion_required", answeredByRunId: "run_wq_direct_early", answeredAt: iso(T0 + 9_000),
    });
    assert.deepEqual(rowOf("run_wq_prod_q").workerQuestion, {
      kind: "lead_decision_required", answeredByRunId: "run_wq_prod_g", answeredAt: iso(T0 + 31_000),
    });
    assert.equal(rowOf("run_wq_prod_c").workerQuestion, null, "不是提问的运行行 workerQuestion 为 null");

    // 破坏盲子运行转录 → 刷新后 Q 保持未答复（读不出的子运行不能证明答复）。
    assert.equal(rowOf("run_wq_blind_q").workerQuestion.answeredByRunId, "run_wq_blind_child");
    writeFileSync(blindFile, "{\"seq\":1,\"type\":\n", "utf8");
    await model.refresh();
    snap = model.snapshot({ now: NOW });
    assert.deepEqual(rowOf("run_wq_blind_q").workerQuestion, {
      kind: "lead_decision_required", answeredByRunId: null, answeredAt: null,
    });
    assert.deepEqual(rowOf("run_wq_nostart_q").workerQuestion, {
      kind: "lead_decision_required", answeredByRunId: "run_wq_nostart_child", answeredAt: null,
    });
  } finally {
    s.cleanup();
  }
});

/** 轮询到 predicate 成立（默认 5 秒预算）：后台祖先判定是异步的，测试等它落定。 */
async function waitUntil(predicate, budgetMs = 5000) {
  const end = Date.now() + budgetMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() > end) return predicate();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 一个"收口未裁决"的交付运行，交付提交由用例指定（可注入 io.execGit 的测试用）。 */
function settledDeliveryEvents(runId, commit, project) {
  const ref = {
    schemaVersion: 1, kind: "git_commit", runId,
    baseCommit: "b".repeat(40), deliveryCommit: commit, branch: `wao/${runId}`,
    worktreePath: join(project.key, ".wao-worktrees", runId), allowedPaths: ["keep.txt"], changedFiles: ["keep.txt"],
    verification: { status: "passed", commands: [], verifiedCommit: commit, results: [] },
    acceptance: { status: "pending", reviewerType: "lead_agent" },
    integration: { status: "pending", targetCommit: null },
  };
  const b = builder(runId);
  head(b, { at: T0, deliveryRequested: true, cwd: project.key, project: projectFact(project) });
  working(b, { at: T0 + 3000 });
  b.clock(T0 + 4000).add("run.delivery_created", { delivery: ref });
  b.clock(T0 + 4500).add("run.delivery_verification_passed", { deliveryCommit: commit, delivery: ref });
  terminal(b, { at: T0 + 5000 });
  return b.events;
}
// ===== 13. 第 238 批：交付提交落在哪些本地分支上（真实临时仓库）+ 谱系关闭时间 =====

test("第 238 批：delivery.branches —— 提交收进另一条本地分支 → mergedBranch；收进默认分支 → landed（wao/run_* 分支不参与）；读不出就是 null", async () => {
  const s = makeStore();
  const repos = [];
  try {
    const repo = makeRepo("wao-owner-rm-branches-");
    repos.push(repo);
    // 两个运行各自一趟 wao/<runId> 分支；只有 run_chain 的提交被收进 integration。
    const chain = buildCommittedParent(repo, "run_chain");
    const land = buildCommittedParent(repo, "run_land");
    git(`branch integration ${chain.deliveryCommit}`, repo);
    git(`merge --ff-only ${land.deliveryCommit}`, repo); // 默认分支（main）收进 run_land 的提交
    const P = { slug: "repo-33333333", name: "repo", key: repo };
    s.writeProject(P);
    const deliveryRef = (runId, commit, base) => ({
      schemaVersion: 1, kind: "git_commit", runId,
      baseCommit: base, deliveryCommit: commit, branch: `wao/${runId}`, worktreePath: join(repo, ".wao-worktrees", runId),
      allowedPaths: ["keep.txt"], changedFiles: ["keep.txt"],
      verification: { status: "passed", commands: ["node --test"], verifiedCommit: commit, results: [] },
      acceptance: { status: "pending", reviewerType: "lead_agent" },
      integration: { status: "pending", targetCommit: null },
    });
    for (const [runId, built] of [["run_chain", chain], ["run_land", land]]) {
      const b = builder(runId);
      head(b, { at: T0, deliveryRequested: true, cwd: repo, project: projectFact(P), worktreePath: built.wt });
      working(b, { at: T0 + 3000 });
      const ref = deliveryRef(runId, built.deliveryCommit, built.base);
      b.clock(T0 + 4000).add("run.delivery_created", { delivery: ref });
      b.clock(T0 + 4500).add("run.delivery_verification_passed", { deliveryCommit: ref.deliveryCommit, delivery: ref });
      terminal(b, { at: T0 + 5000 });
      s.write(s.bucket(P.slug), runId, b.events);
    }
    const gits = [];
    const io = {
      execGit: (args, cwd) => {
        gits.push({ args, cwd });
        return execGitReadOnly(args, cwd);
      },
    };
    let clock = NOW;
    const model = createOwnerReadModel({ runDir: s.runDir, io, nowFn: () => clock });
    await model.refresh();
    // 第 238b 批：祖先判定在后台，首个快照先出（branches 全 null），算好后下一轮快照带上。
    assert.deepEqual(["run_chain", "run_land"].map((runId) => runOf(model.snapshot({ now: clock }), runId).delivery.branches), [null, null], "首个快照不等祖先判定");
    assert.ok(await waitUntil(() => ["run_chain", "run_land"].every((runId) => runOf(model.snapshot({ now: clock }), runId).delivery.branches !== null)), "后台算完后快照带上结果");
    const snap = model.snapshot({ now: clock });
    assert.deepEqual(runOf(snap, "run_chain").delivery.acceptance.status, "pending", "夹具前提：还没裁决");
    assert.deepEqual(runOf(snap, "run_chain").delivery.branches, {
      landed: false, landedBranch: null, mergedBranch: "integration",
    }, "提交是 integration 分支头的祖先；自己的 wao/<runId> 分支不算'别的分支'");
    assert.deepEqual(runOf(snap, "run_land").delivery.branches, {
      landed: true, landedBranch: "main", mergedBranch: null,
    }, "默认分支（main）已收进它；integration 里没有它");
    // 第 240b 批（把旧断言收紧）：分支头没动 → 祖先判定命中缓存。跨一次 30 秒窗口的刷新来断言
    // git 调用次数：后台会重新读分支头，但（分支头, 提交）的答案不该重问；删掉缓存这条就会红。
    const mergeBases = () => gits.filter((call) => call.args[0] === "merge-base").length;
    const branchFactReads = () => gits.filter((call) => call.args[0] === "for-each-ref" && !call.args.includes("refs/heads/wao/")).length;
    const before = mergeBases();
    const readsBefore = branchFactReads();
    clock = NOW + OWNER_BRANCH_REFRESH_MS;
    await model.refresh();
    assert.ok(await waitUntil(() => branchFactReads() > readsBefore, 3000), "窗口到了：后台重新读一次分支头");
    await new Promise((resolve) => setTimeout(resolve, 100)); // 让后台的祖先判定走完（命中的话不产生调用）
    assert.equal(mergeBases(), before, "分支头没动：同一对（分支头, 提交）不重复问 git（缓存被删就会红）");
    assert.deepEqual(runOf(model.snapshot({ now: clock }), "run_chain").delivery.branches, runOf(snap, "run_chain").delivery.branches);
  } finally {
    s.cleanup();
    for (const repo of repos) rmrfRetry(repo);
  }
});

test("第 238 批：lineageClosedAt —— 根转录里的 run.lineage_closed 时间；谱系成员从根的转录取；没有就是 null", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const closedAt = T0 + 6000;
    const root = builder("run_root");
    head(root, { at: T0 });
    working(root, { at: T0 + 3000 });
    terminal(root, { at: T0 + 5000, state: "failed" });
    root.clock(closedAt).add("run.lineage_closed", { rootRunId: "run_root", reason: "dead end", reasonSha256: "b".repeat(64) });
    const child = builder("run_child");
    head(child, { at: T0 + 1000, parentRunId: "run_root" });
    working(child, { at: T0 + 4000 });
    terminal(child, { at: T0 + 5000, state: "failed" });
    s.write(s.bucket(ALPHA.slug), "run_root", root.events);
    s.write(s.bucket(ALPHA.slug), "run_child", child.events);
    const model = createOwnerReadModel({ runDir: s.runDir, nowFn: () => NOW });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.equal(runOf(snap, "run_root").lineageClosedAt, iso(closedAt), "根自己转录里的那条事件");
    assert.equal(runOf(snap, "run_child").lineageClosedAt, iso(closedAt), "成员从根转录取（事件写在根里）");
  } finally {
    s.cleanup();
  }
});

test("第 269 批：坏转录不下「谱系已关闭」的结论——根声明冲突时 lineageClosedAt 为 null（自己带关线事件也一样）", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const closedAt = T0 + 6000;
    // 自己的转录根声明冲突，又带一条绑定自己的 run.lineage_closed。
    const conflicted = builder("run_conflicted");
    conflicted.clock(T0).add("run.background_submitted", { continuation: true, parentRunId: "run_root_one", rootRunId: "run_root_one" });
    conflicted.clock(T0 + 1000).add("run.session_reuse", { mode: "run_lineage", turn: "resume", rootRunId: "run_root_two" });
    working(conflicted, { at: T0 + 3000 });
    terminal(conflicted, { at: T0 + 5000, state: "failed" });
    conflicted.clock(closedAt).add("run.lineage_closed", { rootRunId: "run_conflicted", reason: "dead end", reasonSha256: "b".repeat(64) });
    s.write(s.bucket(ALPHA.slug), "run_conflicted", conflicted.events);
    const model = createOwnerReadModel({ runDir: s.runDir, nowFn: () => NOW });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    assert.equal(runOf(snap, "run_conflicted").lineageRootConflict, true, "夹具前提：声明根互相矛盾");
    assert.equal(runOf(snap, "run_conflicted").lineageClosedAt, null, "冲突的转录不下关线结论（看板据此不了结）");
  } finally {
    s.cleanup();
  }
});

test("第 269 批：重复 rejected 的坏转录没有裁决投影（acceptance 为 null，看板不会当成已裁决）", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const runId = "run_dup_rejected";
    const commit = "d".repeat(40);
    const ref = {
      schemaVersion: 1, kind: "git_commit", runId,
      baseCommit: "b".repeat(40), deliveryCommit: commit, branch: `wao/${runId}`,
      worktreePath: join(ALPHA.key, ".wao-worktrees", runId), allowedPaths: ["keep.txt"], changedFiles: ["keep.txt"],
      verification: { status: "passed", commands: [], verifiedCommit: commit, results: [] },
      acceptance: { status: "pending", reviewerType: "lead_agent" },
      integration: { status: "pending", targetCommit: null },
    };
    const rejectedRef = { ...ref, acceptance: { status: "rejected", reviewerType: "lead_agent" } };
    const b = builder(runId);
    head(b, { at: T0, deliveryRequested: true, cwd: ALPHA.key, project: projectFact(ALPHA) });
    working(b, { at: T0 + 3000 });
    b.clock(T0 + 4000).add("run.delivery_created", { delivery: ref });
    b.clock(T0 + 4500).add("run.delivery_verification_passed", { deliveryCommit: commit, delivery: ref });
    b.clock(T0 + 4600).add("run.delivery_rejected", { deliveryCommit: commit, delivery: rejectedRef, reason: "no" });
    b.clock(T0 + 4700).add("run.delivery_rejected", { deliveryCommit: commit, delivery: rejectedRef, reason: "no again" });
    terminal(b, { at: T0 + 5000 });
    s.write(s.bucket(ALPHA.slug), runId, b.events);
    const model = createOwnerReadModel({ runDir: s.runDir, nowFn: () => NOW });
    await model.refresh();
    const row = runOf(model.snapshot({ now: NOW }), runId);
    assert.equal(row.delivery.acceptance.status, null, "malformed 的交付事实没有裁决投影（看板据此不了结）");
    assert.equal(row.supersededByRunId, null);
  } finally {
    s.cleanup();
  }
});

test("第 238b 批：祖先判定只问会形成主控事项的交付（分支还在、未裁决）——200 个分支已被回收的旧运行，一次 merge-base 都不问", async () => {
  const s = makeStore();
  const repo = mkdtempSync(join(tmpdir(), "wao-owner-rm-scope-"));
  try {
    mkdirSync(join(repo, ".git"), { recursive: true }); // 仓库预检只看 <key>/.git 在不在；git 全部走注入缝
    const P = { slug: "repo-44444444", name: "repo", key: repo };
    s.writeProject(P);
    const KEEP = ["1".repeat(40), "2".repeat(40), "3".repeat(40)];
    const GONE = "9".repeat(40);
    const heads = [
      { name: "main", head: "a".repeat(40) },
      { name: "integration", head: "b".repeat(40) },
      { name: "release", head: "c".repeat(40) },
    ];
    const calls = [];
    const execGit = (args, cwd) => {
      calls.push({ args, cwd });
      // 只有那 3 个分支还在：wao/run_* 枚举只列它们，旧的 200 个分支早被回收。
      if (args[0] === "for-each-ref" && args.includes("refs/heads/wao/")) {
        return `${KEEP.map((_, i) => `refs/heads/wao/run_keep_${i}`).join("\n")}\n`;
      }
      if (args[0] === "for-each-ref") {
        return `${heads.map((h) => `refs/heads/${h.name}\u0000${h.head}\u0000`).join("\n")}\n`;
      }
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
        throw Object.assign(new Error("not an ancestor"), { code: 1 });
      }
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    };
    for (let i = 0; i < 200; i += 1) {
      const runId = `run_gone_${String(i).padStart(3, "0")}`;
      s.write(s.bucket(P.slug), runId, settledDeliveryEvents(runId, GONE, P));
    }
    KEEP.forEach((commit, i) => s.write(s.bucket(P.slug), `run_keep_${i}`, settledDeliveryEvents(`run_keep_${i}`, commit, P)));
    const model = createOwnerReadModel({ runDir: s.runDir, io: { execGit }, nowFn: () => NOW });
    await model.refresh();
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_keep_0").delivery.branches, null, "首个快照不等祖先判定");
    assert.ok(await waitUntil(() => KEEP.every((_, i) => runOf(model.snapshot({ now: NOW }), `run_keep_${i}`).delivery.branches !== null)), "后台算完，下一轮快照带上");
    const snap = model.snapshot({ now: NOW });
    for (let i = 0; i < 3; i += 1) {
      assert.deepEqual(runOf(snap, `run_keep_${i}`).delivery.branches, { landed: false, landedBranch: null, mergedBranch: null });
    }
    assert.equal(runOf(snap, "run_gone_000").delivery.branchPresent, false, "夹具前提：这 200 个的分支已被回收");
    assert.equal(runOf(snap, "run_gone_199").delivery.branches, null, "分支不在：不问、不给结论");
    const ancestors = calls.filter((call) => call.args[0] === "merge-base");
    assert.equal(ancestors.length, 3 * 3, "只有 3 个交付被问，每个 × 3 条参与分支");
    assert.deepEqual([...new Set(ancestors.map((call) => call.args[2]))].sort(), [...KEEP].sort(), "被问的提交只有那 3 个");
    assert.ok(!ancestors.some((call) => call.args[2] === GONE), "分支已回收的旧运行一个都不问");
    assert.ok(calls.every((call) => call.cwd === repo), "只问这个仓库");
  } finally {
    s.cleanup();
    rmrfRetry(repo);
  }
});

test("第 238b 批：本地分支头的 for-each-ref 挂住时 refresh 照样返回（首个快照先出，branches 为 null），放行后下一轮快照带上", async () => {
  const s = makeStore();
  const repo = mkdtempSync(join(tmpdir(), "wao-owner-rm-slow-"));
  try {
    mkdirSync(join(repo, ".git"), { recursive: true });
    const P = { slug: "repo-55555555", name: "repo", key: repo };
    s.writeProject(P);
    s.write(s.bucket(P.slug), "run_keep", settledDeliveryEvents("run_keep", "1".repeat(40), P));
    let release = null;
    const branchFacts = new Promise((resolve) => { release = resolve; });
    const execGit = (args) => {
      if (args[0] === "for-each-ref" && args.includes("refs/heads/wao/")) return "refs/heads/wao/run_keep\n";
      if (args[0] === "for-each-ref") return branchFacts; // 挂住：祖先判定永远等在这里
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
        throw Object.assign(new Error("not an ancestor"), { code: 1 });
      }
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    };
    const model = createOwnerReadModel({ runDir: s.runDir, io: { execGit }, nowFn: () => NOW });
    const outcome = await Promise.race([
      model.refresh().then(() => "done"),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 1500)),
    ]);
    assert.equal(outcome, "done", "refresh 不等祖先判定（慢执行器挂住也返回）");
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_keep").delivery.branches, null, "首个快照不带祖先结果");
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_keep").delivery.branchPresent, true, "分支在不在是同一轮的分支枚举给的，不等祖先判定");
    release(`refs/heads/main\u0000${"a".repeat(40)}\u0000\n`);
    assert.ok(await waitUntil(() => runOf(model.snapshot({ now: NOW }), "run_keep").delivery.branches !== null), "放行后算完：下一轮快照带上");
    assert.deepEqual(runOf(model.snapshot({ now: NOW }), "run_keep").delivery.branches, { landed: false, landedBranch: null, mergedBranch: null });
  } finally {
    s.cleanup();
    rmrfRetry(repo);
  }
});

// ===== 14. 第 240f 批：关停 / 换仓库时在途的祖先判定与分支观测 =====

/** 两个本地分支头（默认分支 main + 别的分支 integration）；wao/run_* 的枚举另行回答。 */
const FLIP_HEADS = Object.freeze([
  { name: "main", head: "a".repeat(40) },
  { name: "integration", head: "b".repeat(40) },
]);
const headsRaw = () => FLIP_HEADS.map((head) => `refs/heads/${head.name}\u0000${head.head}\u0000`).join("\n") + "\n";

test("第 240f 批：关看板时正卡在默认分支的 merge-base —— 放行后不再查别的分支，迟到的结果不写回 mergedBranch", async () => {
  const s = makeStore();
  const repo = mkdtempSync(join(tmpdir(), "wao-owner-rm-close-"));
  try {
    mkdirSync(join(repo, ".git"), { recursive: true }); // 仓库预检只看 <key>/.git 在不在；git 全部走注入缝
    const P = { slug: "repo-66666666", name: "repo", key: repo };
    s.writeProject(P);
    s.write(s.bucket(P.slug), "run_keep", settledDeliveryEvents("run_keep", "1".repeat(40), P));
    let release = null;
    const defaultGate = new Promise((resolve) => { release = resolve; });
    let gated = false;
    const calls = [];
    const execGit = async (args, cwd) => {
      calls.push({ args, cwd });
      if (args[0] === "for-each-ref" && args.includes("refs/heads/wao/")) return "refs/heads/wao/run_keep\n";
      if (args[0] === "for-each-ref") return headsRaw();
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
        if (args[3] === FLIP_HEADS[0].head && !gated) {
          gated = true;
          await defaultGate; // 卡在默认分支的判定上：close() 发生在这里
          throw Object.assign(new Error("not an ancestor"), { code: 1 });
        }
        if (args[3] === FLIP_HEADS[1].head) return ""; // 别的分支：是祖先（若被写回就会成为 mergedBranch）
        throw Object.assign(new Error("not an ancestor"), { code: 1 });
      }
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    };
    const model = createOwnerReadModel({ runDir: s.runDir, io: { execGit }, nowFn: () => NOW });
    await model.refresh();
    assert.ok(await waitUntil(() => calls.some((call) => call.args[0] === "merge-base" && call.args[3] === FLIP_HEADS[0].head)), "the default branch's merge-base is in flight");
    model.close();
    release();
    await new Promise((resolve) => setTimeout(resolve, 150)); // 放行后让迟到的作业走完（它应立刻收手）
    assert.ok(!calls.some((call) => call.args[0] === "merge-base" && call.args[3] === FLIP_HEADS[1].head), "after close no next branch is queried");
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_keep").delivery.branches, null, "a late result is not written back (no mergedBranch)");
  } finally {
    s.cleanup();
    rmrfRetry(repo);
  }
});

test("第 240f 批：同一个项目路径改指另一个仓库 —— 先比真实身份：不复用旧观测 / 在途作业，旧结论不写回，新仓库立刻查", async () => {
  const s = makeStore();
  const repo = mkdtempSync(join(tmpdir(), "wao-owner-rm-flip-"));
  try {
    mkdirSync(join(repo, ".git"), { recursive: true });
    const P = { slug: "repo-77777777", name: "repo", key: repo };
    s.writeProject(P);
    s.write(s.bucket(P.slug), "run_keep", settledDeliveryEvents("run_keep", "1".repeat(40), P));
    const repoA = `${repo}-repo-a`; // 真实身份 A（假执行器不真跑 git，路径不必存在）
    const repoB = `${repo}-repo-b`; // 同一个 key 后来指向的真实身份 B
    let real = repoA;
    let release = null;
    const defaultGate = new Promise((resolve) => { release = resolve; });
    let gated = false;
    const calls = [];
    const execGit = async (args, cwd) => {
      calls.push({ args, cwd });
      if (args[0] === "for-each-ref" && args.includes("refs/heads/wao/")) return "refs/heads/wao/run_keep\n";
      if (args[0] === "for-each-ref") return headsRaw();
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
        if (cwd === repoA) {
          if (args[3] === FLIP_HEADS[0].head) {
            if (!gated) {
              gated = true;
              await defaultGate; // 旧仓库的默认分支判定：卡住期间项目改指新仓库
            }
            throw Object.assign(new Error("not an ancestor"), { code: 1 });
          }
          if (args[3] === FLIP_HEADS[1].head) return ""; // 旧仓库里它是 integration 的祖先（旧结论）
          throw Object.assign(new Error("not an ancestor"), { code: 1 });
        }
        if (cwd === repoB) throw Object.assign(new Error("not an ancestor"), { code: 1 }); // 新仓库：哪条都不是祖先
        throw new Error(`unknown repo root: ${cwd}`);
      }
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    };
    const model = createOwnerReadModel({ runDir: s.runDir, io: { execGit, realpath: async () => real }, nowFn: () => NOW });
    await model.refresh();
    assert.ok(await waitUntil(() => calls.some((call) => call.args[0] === "merge-base" && call.cwd === repoA && call.args[3] === FLIP_HEADS[0].head)), "the old repo's default-branch merge-base is in flight");
    // ① 换仓库但不刷新：旧作业放行后算出的旧结论不能写回（写回之前再核对一次身份）。
    real = repoB;
    release();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(runOf(model.snapshot({ now: NOW }), "run_keep").delivery.branches, null, "the old repo's late conclusion is dropped");
    // ② 下一次刷新：真实身份不同 → 分支观测与在途作业都不复用，新仓库立刻开始查。
    const branchReads = () => calls.filter((call) => call.args[0] === "for-each-ref" && !call.args.includes("refs/heads/wao/")).length;
    const readsBefore = branchReads();
    await model.refresh();
    assert.ok(await waitUntil(() => calls.some((call) => call.args[0] === "merge-base" && call.cwd === repoB), 3000), "the new repo's query starts at once");
    assert.ok(branchReads() > readsBefore, "the branch observation is re-read, never reused across identities");
    assert.ok(calls.every((call) => call.args[0] !== "merge-base" || call.cwd !== repo), "every job queries through its own resolved repo root");
    assert.ok(await waitUntil(() => runOf(model.snapshot({ now: NOW }), "run_keep").delivery.branches !== null, 3000), "the new repo's answer arrives");
    assert.deepEqual(
      runOf(model.snapshot({ now: NOW }), "run_keep").delivery.branches,
      { landed: false, landedBranch: null, mergedBranch: null },
      "the new repo's own answer, never the old repo's mergedBranch",
    );
  } finally {
    s.cleanup();
    rmrfRetry(repo);
  }
});

test("第 240f 批（sol 必改 5a）：关看板时正卡在真实路径解析 —— 放行后不再枚举分支（for-each-ref）", async () => {
  const s = makeStore();
  const repo = mkdtempSync(join(tmpdir(), "wao-owner-rm-close2-"));
  try {
    mkdirSync(join(repo, ".git"), { recursive: true });
    const P = { slug: "repo-88888888", name: "repo", key: repo };
    s.writeProject(P);
    s.write(s.bucket(P.slug), "run_keep", settledDeliveryEvents("run_keep", "1".repeat(40), P));
    let release = null;
    const gate = new Promise((resolve) => { release = resolve; });
    let gated = false;
    const calls = [];
    const execGit = async (args) => {
      calls.push(args.join(" "));
      if (args[0] === "for-each-ref" && args.includes("refs/heads/wao/")) return "refs/heads/wao/run_keep\n";
      if (args[0] === "for-each-ref") return `refs/heads/main\u0000${"a".repeat(40)}\u0000\n`;
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") throw Object.assign(new Error("not an ancestor"), { code: 1 });
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    };
    const repoIdentity = async (path) => {
      if (path === repo && !gated) {
        gated = true;
        await gate; // 卡在仓库身份解析上：close() 发生在这里
      }
      return path;
    };
    const model = createOwnerReadModel({ runDir: s.runDir, io: { execGit, realpath: repoIdentity }, nowFn: () => NOW });
    const pending = model.refresh();
    assert.ok(await waitUntil(() => gated, 3000), "the repo identity resolution is in flight");
    model.close();
    release();
    await pending;
    assert.deepEqual(calls.filter((call) => call.startsWith("for-each-ref")), [], "after close no branch enumeration is started");
  } finally {
    s.cleanup();
    rmrfRetry(repo);
  }
});

test("第 240f 批（窄复核）：关停撞上 .git 的存在检查 —— 放行后不再起分支枚举", async () => {
  const s = makeStore();
  const repo = mkdtempSync(join(tmpdir(), "wao-owner-rm-close4-"));
  try {
    mkdirSync(join(repo, ".git"), { recursive: true });
    const P = { slug: "repo-bbbbbbbb", name: "repo", key: repo };
    s.writeProject(P);
    s.write(s.bucket(P.slug), "run_keep", settledDeliveryEvents("run_keep", "1".repeat(40), P));
    const gitDir = join(repo, ".git");
    let release = null;
    const gate = new Promise((resolve) => { release = resolve; });
    let gated = false;
    const calls = [];
    const execGit = async (args) => {
      calls.push(args.join(" "));
      if (args[0] === "for-each-ref" && args.includes("refs/heads/wao/")) return "refs/heads/wao/run_keep\n";
      if (args[0] === "for-each-ref") return `refs/heads/main\u0000${"a".repeat(40)}\u0000\n`;
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") throw Object.assign(new Error("not an ancestor"), { code: 1 });
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    };
    // 卡住 `<key>/.git` 的存在检查：close() 恰好落在“真实路径已解析、分支枚举还没发起”的窗口里。
    const stat = async (path) => {
      if (path === gitDir && !gated) {
        gated = true;
        await gate;
      }
      return fsStat(path, { bigint: true });
    };
    const model = createOwnerReadModel({ runDir: s.runDir, io: { execGit, stat }, nowFn: () => NOW });
    const pending = model.refresh();
    assert.ok(await waitUntil(() => gated, 3000), "the .git existence check is in flight");
    model.close();
    release();
    await pending;
    assert.deepEqual(calls.filter((call) => call.startsWith("for-each-ref")), [], "after close no branch enumeration is started");
  } finally {
    s.cleanup();
    rmrfRetry(repo);
  }
});

test("第 240f 批（sol 必改 5b）：刷新途中换仓库 —— 解析出不同身份就立刻作废旧作业（不等新仓库的分支枚举）", async () => {
  const s = makeStore();
  const repo = mkdtempSync(join(tmpdir(), "wao-owner-rm-flip2-"));
  try {
    mkdirSync(join(repo, ".git"), { recursive: true });
    const P = { slug: "repo-99999999", name: "repo", key: repo };
    s.writeProject(P);
    s.write(s.bucket(P.slug), "run_keep", settledDeliveryEvents("run_keep", "1".repeat(40), P));
    const repoA = `${repo}-repo-a`;
    const repoB = `${repo}-repo-b`;
    let real = repoA;
    let releaseA = null;
    const gateA = new Promise((resolve) => { releaseA = resolve; });
    let releaseB = null;
    const gateB = new Promise((resolve) => { releaseB = resolve; });
    let aGated = false;
    let bGated = false;
    const calls = [];
    const heads = [{ name: "main", head: "a".repeat(40) }, { name: "integration", head: "b".repeat(40) }];
    const headsRaw = () => heads.map((head) => `refs/heads/${head.name}\u0000${head.head}\u0000`).join("\n") + "\n";
    const execGit = async (args, cwd) => {
      calls.push({ args, cwd });
      if (args[0] === "for-each-ref" && args.includes("refs/heads/wao/")) {
        if (cwd === repoB && !bGated) {
          bGated = true;
          await gateB; // B 的分支枚举卡住：旧作业 A 的结论就在这段时间里放行
        }
        return "refs/heads/wao/run_keep\n";
      }
      if (args[0] === "for-each-ref") return headsRaw();
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
        if (cwd === repoA) {
          if (args[3] === heads[0].head) {
            if (!aGated) {
              aGated = true;
              await gateA; // A 的默认分支判定卡住
            }
            throw Object.assign(new Error("not an ancestor"), { code: 1 });
          }
          if (args[3] === heads[1].head) return ""; // 旧作业若继续查，会得到旧仓库的 mergedBranch
          throw Object.assign(new Error("not an ancestor"), { code: 1 });
        }
        if (cwd === repoB) throw Object.assign(new Error("not an ancestor"), { code: 1 });
        throw new Error(`unknown repo root: ${cwd}`);
      }
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    };
    const model = createOwnerReadModel({ runDir: s.runDir, io: { execGit, realpath: async () => real }, nowFn: () => NOW });
    await model.refresh();
    assert.ok(await waitUntil(() => aGated, 3000), "job A is stuck on the default branch merge-base");
    // 同一路径改指 B：下次刷新解析出不同身份，必须在 B 的分支枚举还没回来时就作废 A 的作业。
    real = repoB;
    const second = model.refresh();
    assert.ok(await waitUntil(() => bGated, 3000), "B's branch enumeration is in flight");
    releaseA();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(
      !calls.some((call) => call.cwd === repoA && call.args[0] === "merge-base" && call.args[3] === heads[1].head),
      "after the identity changed job A does not query the next branch",
    );
    releaseB();
    await second;
    assert.ok(await waitUntil(() => calls.some((call) => call.cwd === repoB && call.args[0] === "merge-base"), 3000), "B's own job starts after its enumeration");
    assert.ok(await waitUntil(() => runOf(model.snapshot({ now: NOW }), "run_keep").delivery.branches !== null, 3000), "B's answer arrives");
    assert.deepEqual(runOf(model.snapshot({ now: NOW }), "run_keep").delivery.branches, { landed: false, landedBranch: null, mergedBranch: null });
  } finally {
    s.cleanup();
    rmrfRetry(repo);
  }
});

// ===== 第 242a 批：席位"已答"与"服务端报错"分开 =====

test("第 242a 批：席位最后一条消息就是服务端过载报错（API Error: 529）→ 不算已答；会审进度不计入它，诊断照旧是 overloaded", async () => {
  const s = makeStore();
  const repo = mkdtempSync(join(tmpdir(), "wao-owner-rm-seat-answer-"));
  const PROJECT = { slug: "seat-repo-99999999", name: "seat repo", key: repo };
  const API_ERROR = 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
  try {
    mkdirSync(repo, { recursive: true });
    const consultsDir = join(repo, ".wao", "runs", "consults");
    mkdirSync(consultsDir, { recursive: true });
    s.writeProject(PROJECT);
    const seatRun = (runId, { answered }) => {
      const b = builder(runId, { agentId: "sol" });
      head(b, { at: T0, project: projectFact(PROJECT), role: null });
      working(b, { at: T0 + 3000 });
      b.clock(T0 + 4000).add("run.event", {
        kind: "message", role: "assistant",
        parts: [{ type: "text", text: answered ? "Q1: PASS\n理由充分。" : API_ERROR }],
      });
      if (answered) {
        terminal(b, { at: T0 + 5000, state: "completed" });
      } else {
        b.clock(T0 + 5000).add("run.error", { phase: "wait", error: API_ERROR });
        b.add("run.state_change", { from: "running", to: "failed", reason: "backend_error" });
      }
      s.write(s.bucket(PROJECT.slug), runId, b.events);
    };
    seatRun("run_seat_overloaded", { answered: false });
    seatRun("run_seat_answered", { answered: true });
    const consultId = "consult_20261207100000000answer";
    writeFileSync(join(consultsDir, `${consultId}.json`), JSON.stringify({
      consultId, createdAt: iso(T0 + 6000), budgetMs: 1000, questions: [],
      declaredFields: { Q1: ["PASS", "FIX_FIRST"] },
      seats: [
        { agentId: "sol", runId: "run_seat_overloaded", runState: "completed" },
        { agentId: "kimi", runId: "run_seat_answered", runState: "completed" },
      ],
    }), "utf8");

    // 第 335 批：跟进的一场——记录里的 follows 与 round 都要一路到快照。
    const followUpId = "consult_20261207110000000follow";
    seatRun("run_seat_follow_up", { answered: true });
    writeFileSync(join(consultsDir, `${followUpId}.json`), JSON.stringify({
      consultId: followUpId, createdAt: iso(T0 + 7000), follows: consultId, round: 5, budgetMs: 1000, questions: [],
      seats: [{ agentId: "sol", runId: "run_seat_follow_up", runState: "completed" }],
    }), "utf8");

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    const consult = snap.consults.find((c) => c.consultId === consultId);
    const seatOf = (agentId) => consult.seats.find((seat) => seat.agentId === agentId);
    assert.equal(seatOf("sol").replied, false, "最后一条消息就是 529 过载报错：不算已答");
    assert.equal(seatOf("sol").q1, null, "报错原文不是结论");
    assert.equal(seatOf("kimi").replied, true, "真答了的席位照旧算已答");
    assert.equal(consultSeatsArrived(consult.seats), 1, "几席已到 = 已到终态且收到答复：只数真答的");

    // 看板会审进度（Workers 行 consult.seatsIn，pz.reviewing 的"已答 x/y"同源）不计入它。
    const attention = deriveOwnerAttention(snap, { now: NOW });
    const row = selectOwnerWorkers(snap, attention, { now: NOW }).find((entry) => entry.run.runId === "run_seat_overloaded");
    assert.equal(row.consult.seatsIn, 1);
    assert.equal(row.consult.seatsTotal, 2);

    assert.equal(snap.consults.find((c) => c.consultId === followUpId).follows, consultId);
    assert.equal("follows" in consult, false, "没有跟进关系的记录不带这个键");
    const followUp = selectOwnerWorkers(snap, attention, { now: NOW }).find((entry) => entry.run.runId === "run_seat_follow_up");
    assert.deepEqual(followUp.reviewRound, { number: 5, complete: true });

    // 诊断面：同一份转录照旧读出 overloaded（"答没答"与"为什么失败"是两件事）。
    const events = await readTranscript(join(s.bucket(PROJECT.slug), "run_seat_overloaded.jsonl"));
    const d = diagnoseFailure(events, "run_seat_overloaded");
    assert.deepEqual([d.category, d.code], ["provider_capacity", "overloaded"]);
  } finally {
    rmrfRetry(repo);
    s.cleanup();
  }
});

test("R2-1（242a）: completed 席位答复里引用报错字样算已答、看板计入；整条就是报错形状（短 API Error:/error JSON）才不算", async () => {
  const s = makeStore();
  const repo = mkdtempSync(join(tmpdir(), "wao-owner-rm-answer-shape-"));
  const PROJECT = { slug: "answer-shape-99999999", name: "answer shape", key: repo };
  const QUOTED = "Q1: PASS\n\nReviewed the retry path; it covers the `API Error: 529` message and the rate limit / 429 Too Many Requests branch.";
  const SHORT_ERROR = 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
  const JSON_ERROR = '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
  const LONG_ERROR_PREFIX = `API Error: 529 ${"detail ".repeat(90)}`;
  try {
    mkdirSync(repo, { recursive: true });
    const consultsDir = join(repo, ".wao", "runs", "consults");
    mkdirSync(consultsDir, { recursive: true });
    s.writeProject(PROJECT);
    const seatRun = (runId, text, state = "completed") => {
      const b = builder(runId, { agentId: "sol" });
      head(b, { at: T0, project: projectFact(PROJECT), role: null });
      working(b, { at: T0 + 3000 });
      b.clock(T0 + 4000).add("run.event", { kind: "message", role: "assistant", parts: [{ type: "text", text }] });
      if (state === "completed") terminal(b, { at: T0 + 5000, state: "completed" });
      else {
        b.clock(T0 + 5000).add("run.error", { phase: "wait", error: SHORT_ERROR });
        b.add("run.state_change", { from: "running", to: "failed", reason: "backend_error" });
      }
      s.write(s.bucket(PROJECT.slug), runId, b.events);
    };
    seatRun("run_quoted_answer", QUOTED);
    seatRun("run_short_error", SHORT_ERROR);
    seatRun("run_json_error", JSON_ERROR);
    seatRun("run_long_error_prefix", LONG_ERROR_PREFIX);
    seatRun("run_failed_answer", "Q1: PASS\noverloaded_error 只是引用。", "failed");
    const consultId = "consult_20261207110000000shape1";
    writeFileSync(join(consultsDir, `${consultId}.json`), JSON.stringify({
      consultId, createdAt: iso(T0 + 6000), budgetMs: 1000, questions: [],
      declaredFields: { Q1: ["PASS", "FIX_FIRST"] },
      seats: [
        { agentId: "quoted", runId: "run_quoted_answer", runState: "completed" },
        { agentId: "short_error", runId: "run_short_error", runState: "completed" },
        { agentId: "json_error", runId: "run_json_error", runState: "completed" },
        { agentId: "long_prefix", runId: "run_long_error_prefix", runState: "completed" },
        { agentId: "failed_answer", runId: "run_failed_answer", runState: "failed" },
      ],
    }), "utf8");
    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    const consult = snap.consults.find((c) => c.consultId === consultId);
    const seatOf = (agentId) => consult.seats.find((seat) => seat.agentId === agentId);
    assert.equal(seatOf("quoted").replied, true, "正文引用报错字样不影响已答");
    assert.equal(seatOf("quoted").q1, "PASS");
    assert.equal(seatOf("short_error").replied, false, "整条就是短 API Error 报错形状：不算已答");
    assert.equal(seatOf("json_error").replied, false, "整条是 {type:error} JSON：不算已答");
    assert.equal(seatOf("long_prefix").replied, true, "只是以 API Error: 开头但很长：不是'就是报错'，算已答");
    assert.equal(seatOf("failed_answer").replied, false, "席位运行没有正常完成：不算已答（正文仍保留）");
    assert.equal(consultSeatsArrived(consult.seats), 2, "两席已答（引用措辞的 + 长前缀的）");
    const attention = deriveOwnerAttention(snap, { now: NOW });
    const row = selectOwnerWorkers(snap, attention, { now: NOW }).find((entry) => entry.run.runId === "run_quoted_answer");
    assert.equal(row.consult.seatsIn, 2, "看板会审进度计入这两席");
  } finally {
    rmrfRetry(repo);
    s.cleanup();
  }
});

test("第 312 批：读模型每运行行从 model_request 按 basis 分组累计（outputTokens/generationMs/请求数/decode 首字中位数）", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);
    const b = builder("run_requests");
    head(b, {});
    working(b, { at: T0 + 3000 });
    effect(b, { at: T0 + 4000 });
    b.clock(T0 + 4100).add("run.event", {
      kind: "model_request", basis: "decode", outputTokens: 60, generationMs: 800, firstTokenMs: 100,
    });
    b.clock(T0 + 4200).add("run.event", {
      kind: "model_request", basis: "decode", outputTokens: 40, generationMs: 1200, firstTokenMs: 300,
    });
    b.clock(T0 + 4300).add("run.event", {
      kind: "model_request", basis: "step", outputTokens: 30, generationMs: 500,
    });
    b.clock(T0 + 4400).add("run.event", {
      kind: "model_request", basis: "decode", outputTokens: 20, generationMs: 100, firstTokenMs: 200,
    });
    // 坏字段丢弃（不修补）：缺输出 / 非法 basis / 负数。
    b.clock(T0 + 4500).add("run.event", { kind: "model_request", basis: "decode", generationMs: 100, firstTokenMs: 5 });
    b.clock(T0 + 4500).add("run.event", { kind: "model_request", basis: "bogus", outputTokens: 5, generationMs: 5 });
    b.clock(T0 + 4500).add("run.event", {
      kind: "model_request", basis: "step", outputTokens: -1, generationMs: 5,
    });
    // 第 312 批修订：generationMs ≤ 0 的样本成对排除（token/时长/请求数都不计）。
    b.clock(T0 + 4500).add("run.event", {
      kind: "model_request", basis: "decode", outputTokens: 999, generationMs: 0, firstTokenMs: 5,
    });
    terminal(b, { at: T0 + 5000 });
    s.write(s.bucket(ALPHA.slug), "run_requests", b.events);
    s.write(s.bucket(ALPHA.slug), "run_no_requests", completedEvents("run_no_requests"));
    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });
    const row = runOf(snap, "run_requests");
    assert.deepEqual(row.modelRequests, {
      decode: { outputTokens: 120, generationMs: 2100, requests: 3, ttftP50Ms: 200 },
      step: { outputTokens: 30, generationMs: 500, requests: 1 },
    });
    assert.equal("firstTokenMs" in row.modelRequests, false, "只有汇总字段");
    assert.equal(runOf(snap, "run_no_requests").modelRequests, null, "没有 model_request 的运行是 null");
    assert.equal(row.tokensPerSec, null, "已结束运行不给近 5 分钟 tokensPerSec（走 modelRequests 全程平均）");

    // 第 313 批：在跑运行根据 snapshot({ now }) 滑窗算出近 5 分钟 tokensPerSec（文件不改也随时钟过期）。
    const live = builder("run_live_requests");
    live.clock(T0).add("run.started", { taskType: "code", laneId: "glm-pro" });
    live.clock(T0 + 1000).add("run.event", {
      kind: "model_request", basis: "decode", outputTokens: 318, generationMs: 1000, endedAtMs: NOW - 1000,
    });
    live.clock(T0 + 2000).add("run.event", {
      kind: "model_request", basis: "step", outputTokens: 20, generationMs: 1000, endedAtMs: NOW - 299_000,
    });
    live.clock(T0 + 2500).add("run.event", {
      kind: "model_request", basis: "turn", outputTokens: 99, generationMs: 1000, excludesToolTime: true, endedAtMs: NOW - 301_000,
    });
    s.write(s.bucket(ALPHA.slug), "run_live_requests", live.events);
    await model.refresh();
    const snapLiveAtNow = model.snapshot({ now: NOW });
    assert.deepEqual(runOf(snapLiveAtNow, "run_live_requests").tokensPerSec, { decode: 318, step: 20 },
      "旧转录的 turn 事件忽略，不产出 turn 桶");
    // 不重新写文件，仅推进 snapshot 的 now 超过 5 分钟：近 5 分钟窗口自然滑出，全程 modelRequests 仍在。
    const snapLater = model.snapshot({ now: NOW + 400_000 });
    assert.deepEqual(runOf(snapLater, "run_live_requests").tokensPerSec, { decode: null, step: null });
    assert.equal(runOf(snapLater, "run_live_requests").modelRequests.decode.outputTokens, 318);

    // 第 313 批复核：只对未结束（terminal !== true）运行保留 recentModelSamples；已结束运行置空，全程仍走 modelRequests。
    const liveFacts = modelRequestFactsForRun(live.events, false);
    assert.equal(Array.isArray(liveFacts.recentModelSamples), true);
    assert.equal(liveFacts.recentModelSamples.length, 2, "未结束运行保留逐条请求样本（旧 turn 事件不进样本）");
    assert.equal(liveFacts.modelRequests.decode.outputTokens, 318);
    const doneFacts = modelRequestFactsForRun(b.events, true);
    assert.equal(doneFacts.recentModelSamples, null, "已结束运行将 recentModelSamples 置空，不在缓存常驻样本");
    assert.deepEqual(doneFacts.modelRequests, {
      decode: { outputTokens: 120, generationMs: 2100, requests: 3, ttftP50Ms: 200 },
      step: { outputTokens: 30, generationMs: 500, requests: 1 },
    }, "已结束运行继续保留聚合 modelRequests 供全程速度使用");

    // 同一运行从在跑转为已结束后 refresh：tokensPerSec 收回 null，modelRequests 继续完整保留。
    live.clock(T0 + 3000).add("run.completed", { state: "completed" });
    s.write(s.bucket(ALPHA.slug), "run_live_requests", live.events);
    await model.refresh();
    const afterDone = model.snapshot({ now: NOW });
    assert.equal(runOf(afterDone, "run_live_requests").tokensPerSec, null, "结束后即使最近 5 分钟内有样本也不再给近 5 分钟 tokensPerSec");
    assert.equal(runOf(afterDone, "run_live_requests").modelRequests.decode.outputTokens, 318, "全程聚合 modelRequests 不受清空样本影响");
  } finally {
    s.cleanup();
  }
});

test("第 325 批：读模型忽略旧转录 turn 样本（带不带 excludesToolTime 都不计），且仅在声明与 cacheRead 完备时认定 cacheKnown", async () => {
  const s = makeStore();
  try {
    s.writeProject(ALPHA);

    // 1) 在跑与已结束运行：旧 turn 事件（带不带 excludesToolTime）一律忽略（modelRequests / tokensPerSec / recentModelSamples）
    const mix = builder("run_turn_filter");
    head(mix, {});
    working(mix, { at: T0 + 3000 });
    mix.clock(T0 + 3200).add("run.event", {
      kind: "model_request", basis: "turn", outputTokens: 999, generationMs: 500, endedAtMs: NOW - 1000,
    });
    mix.clock(T0 + 3500).add("run.event", {
      kind: "model_request", basis: "turn", outputTokens: 120, generationMs: 1000, excludesToolTime: true, endedAtMs: NOW - 1000,
    });
    mix.clock(T0 + 3700).add("run.event", {
      kind: "model_request", basis: "decode", outputTokens: 80, generationMs: 500, firstTokenMs: 100, endedAtMs: NOW - 1000,
    });

    // 2) cacheKnown：known 后端 + 数字 cacheRead（含 0）→ known；缺 cacheRead 或未知后端 → cacheKnown:false
    const knownZero = builder("run_cache_known_zero");
    head(knownZero, {});
    working(knownZero, { at: T0 + 3000 });
    knownZero.clock(T0 + 4000).add("run.metrics", { tokens: { input: 100, output: 50, cacheRead: 0 } });
    terminal(knownZero, { at: T0 + 5000 });

    const missingCache = builder("run_cache_missing_field");
    head(missingCache, {});
    working(missingCache, { at: T0 + 3000 });
    missingCache.clock(T0 + 4000).add("run.metrics", { tokens: { input: 100, output: 50 } });
    terminal(missingCache, { at: T0 + 5000 });

    const unknownBackend = builder("run_cache_unknown_backend");
    unknownBackend.clock(T0).add("run.background_submitted", { background: true, cwd: CWD, project: projectFact(ALPHA) });
    unknownBackend.add("run.state_change", { from: null, to: "pending", reason: "background_spawned" });
    unknownBackend.clock(T0 + 1000).add("run.started", { backend: "custom-no-decl", cwd: CWD, laneId: "glm-pro" });
    unknownBackend.clock(T0 + 2000).add("prompt.sent", { prompt: "# u\n" });
    working(unknownBackend, { at: T0 + 3000 });
    unknownBackend.clock(T0 + 4000).add("run.metrics", { tokens: { input: 100, output: 50, cacheRead: 25 } });
    terminal(unknownBackend, { at: T0 + 5000 });

    s.write(s.bucket(ALPHA.slug), "run_turn_filter", mix.events);
    s.write(s.bucket(ALPHA.slug), "run_cache_known_zero", knownZero.events);
    s.write(s.bucket(ALPHA.slug), "run_cache_missing_field", missingCache.events);
    s.write(s.bucket(ALPHA.slug), "run_cache_unknown_backend", unknownBackend.events);

    const model = createOwnerReadModel({ runDir: s.runDir });
    await model.refresh();
    const snap = model.snapshot({ now: NOW });

    const turnRow = runOf(snap, "run_turn_filter");
    assert.deepEqual(turnRow.modelRequests, {
      decode: { outputTokens: 80, generationMs: 500, requests: 1, ttftP50Ms: 100 },
    }, "旧 turn 事件不进 modelRequests");
    assert.deepEqual(turnRow.tokensPerSec, { decode: 160, step: null });

    const facts = modelRequestFactsForRun(mix.events, false);
    assert.equal(facts.recentModelSamples.length, 1, "旧 turn 样本也不进 recentModelSamples");

    assert.deepEqual(runOf(snap, "run_cache_known_zero").usage, { fresh: 150, cached: 0 }, "reported 0 keeps cacheKnown implied");
    assert.deepEqual(runOf(snap, "run_cache_missing_field").usage, { fresh: 150, cached: 0, cacheKnown: false });
    assert.deepEqual(runOf(snap, "run_cache_unknown_backend").usage, { fresh: 150, cached: 25, cacheKnown: false });
  } finally {
    s.cleanup();
  }
});