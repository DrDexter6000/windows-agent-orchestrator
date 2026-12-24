// test/registry-roles/laneStats.test.js
//
// 车道统计（画像维护的在役事实输入）的可证伪面。前半是会审席位统计（0089，
// 116 批 + 修正轮）原有口径：
//   - inferVerdict 词表与"结论位置"：结论词须在行首或结论标签（含修饰词/否定）
//     之后才算，词内/第 4 行起/句中（测试计数、fail()）不认；PASS 词前紧挨否定
//     改判 FIX_FIRST；连字符/空格拼写变体与中文 PASS_WITH_NOTES 变体归类；
//   - 计数：每车道席位数、作答数（declared/inferred 之和）、各结论次数（含
//     constructor 这类键名）；两种读法都取不到的席位算未作答，认不出按决定
//     0128 拆 undeclared（没声明字段或独立会审）与 declaredUnfilled（声明了
//     字段但未填），文本行同显两数；
//   - 两两比较：任何一次会审里有 ≥2 席结论属于 VERDICT_RANK 就比较（不论
//     声明还是推断），同车道配对不自比；独立会审运行没有同场席位，不参与比较；
//   - 收集：按 consultId 去重、createdAt 落在 [since, until) 才计、坏记录跳过；
//     席位结论先按声明 Q1 读（declared）；声明了 Q1 的会审不回退推断（取不到
//     = declaredUnfilled，0128 续修：收紧规则只把含糊值改记未填，推断不得翻
//     案），没声明 Q1 的会审与独立会审才 inferVerdict（inferred）；
//   - 数据源：本检出/工作树/归档目录之外，从 runs/projects/ 桶的转录 project
//     事实发现各项目的 .wao/runs/consults（坏路径跳过不炸）；项目桶（有
//     .project.json）里 roleId auditor/reviewer 且带 runId 绑定只读声明的运行
//     算独立会审（跨桶按 runId 去重；排除面=全部会审记录的席位，不限时间窗）；
//   - CLI：--json 的 standaloneReviews/withTwoPlusRatedSeats；位置参数目录时
//     不做发现、不收独立会审。
//
// 后半是车道统计（三段：写代码谱系 / 会审席位 / 候选考题）：
//   - 谱系 = 一次带交付的派发（根）及其全部 run_continue 续修；成员与父边用现有读法
//     （lineageRootFromEvents + continuationParentEdge 的父边证明），父边没有证据的
//     谱系标"关系读不全"并单列，不猜父轮；任何一轮已派发未结束（含只有
//     run.background_submitted、还没 run.started 的）都算未收口；末尾半行/坏行的
//     转录读到多少用多少——成员留在谱系里，谱系标"转录读不全"、计入未收口总数
//     并另单列，不让根轮裁决顶成最后一轮；
//   - 落地、一次落地（分母只算根轮有交付记录的）、首轮交付验证一次通过（分母只算
//     根轮有可比验证结果 passed/failed 的；没交付、没结果、或明确声明没有可跑的
//     验证都单列）、审查逼出的续修（父运行有 FIX_FIRST 绑定会审且判决时刻早于该轮
//     派发才算，Lead 自己加需求的不算）、复审仍 FIX_FIRST（分母按被复审的续修轮去重、
//     按做复审的席位车道分开）、按谱系各轮交付改动文件的并集大小分小/中/大档（父轮
//     已收下后再续修只有增量，单看末轮会算小；整条谱系都没有改动文件事实才是未知）；
//   - 会审对错代理：漏判（放行席同场有 FIX_FIRST 且该判决早于某轮续修）与未被采纳
//     （FIX_FIRST 席被收下，且没有晚于**该席自己**作答时间的续修）；归因按完整会审
//     记录算，代理只计窗内谱系的被审运行——文本与 JSON 同一份数据，窗外谱系两边都不计；
//   - 候选考题：写代码（已收下、审查逼出续修 ≥2 轮、续修新增测试文件 >0——用父轮/子轮
//     交付提交的 git 差异只认新增 A，修改 M 与删除 D 不算；调用形状固定（不进锁、
//     不转义路径、--find-renames=100%、--no-relative、--ignore-submodules=none、NUL
//     切分、GIT_NO_LAZY_FETCH=1、去掉 GIT_DIR 这类定位变量），与本机 git 配置无关；
//     非 ASCII 路径照收；纯改名按内容相同不算新增；两个提交在哪儿能读到按顺序换三种
//     取法——记下的工作树/cwd → 每个候选路径最近的现存上级目录（回收删了工作树时上级
//     目录往往还在仓库里）→ runs-archive 下 bundle 的 head（整个收集共用一个临时裸
//     仓库、每张 bundle 只 fetch 一次，收集结束无论成败都删；只有一端是 head 仍算读
//     不出）——三种都读不出时单列"无法比较"。不从远端或目标仓库按需取对象，取法 c 只
//     从本地回收存档的 bundle fetch 到临时裸仓库；不往目标仓库/runs-archive 写。排除
//     额度/网络/停滞轮次，停滞含诊断为 unknown 但有明确停滞收口证据的）、会审先修（同场
//     分歧、判决早于续修、之后确有续修）、会审放行（各席放行、已收下、收下距今 ≥14
//     天）；候选清单文本每类最多 2 条（写代码按难度带 2 轮→3 轮→更多轮、同档根 runId
//     倒序；两类会审按 consultId 倒序），超出写一行"另有 N 条（--json 看全表）"，
//     --json 保持全表；
//   - 收集：整读转录后复用 lineageRootFromEvents / continuationFactCandidates /
//     resolveContinuationParentEdge（父边）、validateDeliveryFacts（交付裁决）、
//     diagnoseFailure（父运行诊断类别与停滞证据）、boundReportScope+findState
//     （每轮收口状态）；整读被拒时逐行复用 parseTranscriptText，坏行跳过；
//     文件读不出才计不可读，不猜。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  aggregateReviewProxies,
  aggregateSeatVerdicts,
  buildLineages,
  BUNDLE_TEMP_PREFIX,
  CANDIDATE_TEXT_LIMIT,
  collectConsults,
  collectRunFacts,
  collectStandaloneReviews,
  consultSeatRunIds,
  dedupeDirs,
  defaultConsultDirs,
  discoverProjectConsultDirs,
  formatDurationShort,
  formatTokensShort,
  headReadSync,
  inferVerdict,
  INFRA_CONTINUATION_CATEGORIES,
  isTestFilePath,
  ratedSeatCount,
  renderSeatStats,
  renderLaneStats,
  selectFirstFixCandidates,
  selectPassCandidates,
  selectWriteCodeCandidates,
  SIZE_TIERS,
  sizeTierOf,
  summarizeCodeLineages,
} from "../../scripts/reliability/laneStats.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

/** 目录在转录 project 事实里的 key 形状（同 projectIdentity：只有 win32 折叠大小写）。 */
function projectKeyOf(path) {
  const key = path.replace(/\\/g, "/");
  return process.platform === "win32" ? key.toLowerCase() : key;
}

const MERGE_Q1 = ["PASS", "PASS_WITH_NOTES", "FIX_FIRST"];

function record(consultId, createdAt, seats, q1 = MERGE_Q1) {
  return { consultId, createdAt, ...(q1 === null ? {} : { declaredFields: { Q1: q1 } }), seats };
}

// 合成转录行（形状照真实转录：信封带 runId/agentId/ts/seq/type）。
function envelope(runId, agentId, type, ts, extra = {}) {
  return JSON.stringify({ ts, seq: 1, runId, agentId, type, ...extra });
}

function startedLine(runId, agentId, ts, { laneId, roleId, project } = {}) {
  return envelope(runId, agentId, "run.started", ts, {
    ...(laneId !== undefined ? { laneId } : {}),
    ...(roleId !== undefined ? { roleId } : {}),
    ...(project !== undefined ? { project } : {}),
  });
}

function readOnlyLine(runId, agentId, ts) {
  return envelope(runId, agentId, "run.read_only_declared", ts);
}

function replyLine(runId, agentId, ts, text) {
  return JSON.stringify({
    ts, runId, agentId, type: "run.event", kind: "message", role: "assistant",
    parts: [{ type: "text", text }],
  });
}

/** 造一个项目桶（含 .project.json——项目桶的持久标记）并返回桶路径。 */
function makeProjectBucket(runDir, bucket, key) {
  const dir = join(runDir, "projects", bucket);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".project.json"), JSON.stringify({ key, slug: bucket }));
  return dir;
}

// ── inferVerdict ──

test("inferVerdict：Lead 抽查到的误判全部修正", () => {
  assert.equal(inferVerdict("结论：**暂不 MERGE**。以下为……")?.verdict, "FIX_FIRST", "否定改判");
  assert.equal(inferVerdict("评审对象是 a010a0e……相关现有测试 **184 passed**，仅作为……"), null, "测试计数不算结论");
  assert.equal(inferVerdict("发现 7 项实现/文档问题，另有 1 项测试缺口。……基线新测试 **93 passed**。"), null);
  assert.equal(inferVerdict("我只核你列出的收口项：失败分支断言、setdesc 调用顺序、⚠ 断言、fail() 加固……"), null, "句中 fail() 不算");
  assert.equal(inferVerdict("The baseline already contradicts the proposed framing ... blocking ..."), null, "句中 blocking 不算");
});

test("inferVerdict：结论位置（行首或标签+修饰词之后）", () => {
  const hit = (text) => inferVerdict(text)?.verdict ?? null;
  assert.equal(hit("结论：**整体 GO-WITH-CHANGES**"), "FIX_FIRST");
  assert.equal(hit("本席结论：**整体 GO-WITH-CHANGES**"), "FIX_FIRST");
  assert.equal(hit("## 总判定：GO（没有必修项……）"), "PASS");
  assert.equal(hit("**没有发现 FAIL 级问题，PASS**"), null, "句中 FAIL/PASS 都不在结论位置");
  assert.equal(hit("**通过率 0.74（159 条谱系）**"), null, "结论词后紧挨汉字（通过率）不算");
  assert.equal(hit("**Q1: FIX_FIRST**"), "FIX_FIRST");
  assert.equal(hit("### 结论：通过"), "PASS");
  assert.equal(hit("> FAIL"), "FIX_FIRST");
  assert.equal(hit("Verdict: PASS_WITH_NOTES"), "PASS_WITH_NOTES");
  assert.equal(hit("Decision: REJECT"), "FIX_FIRST");
  assert.equal(hit("意见：LGTM"), "PASS");
});

test("inferVerdict：否定与拼写变体", () => {
  const hit = (text) => inferVerdict(text)?.verdict ?? null;
  assert.equal(hit("暂不 MERGE"), "FIX_FIRST");
  assert.equal(hit("未通过"), "FIX_FIRST");
  assert.equal(hit("无法通过"), "FIX_FIRST");
  assert.equal(hit("没有通过"), "FIX_FIRST");
  assert.equal(hit("NOT PASS"), "FIX_FIRST");
  assert.equal(hit("FIX-FIRST"), "FIX_FIRST");
  assert.equal(hit("NO GO"), "FIX_FIRST");
  assert.equal(hit("CHANGES REQUESTED"), "FIX_FIRST");
  assert.equal(hit("BLOCKED"), "FIX_FIRST");
  assert.equal(hit("PASS-WITH-NOTES"), "PASS_WITH_NOTES");
  assert.equal(hit("有条件通过"), "PASS_WITH_NOTES");
  assert.equal(hit("带建议通过"), "PASS_WITH_NOTES");
  assert.equal(hit("LGTM"), "PASS");
  assert.equal(hit("MERGE"), "PASS");
  assert.equal(hit("CLOSED"), "PASS");
  assert.equal(hit("APPROVED"), "PASS");
  assert.equal(hit("GO"), "PASS");
  assert.equal(hit("PASSED"), "PASS");
  assert.equal(hit("APPROVE-WITH-NOTES"), "PASS_WITH_NOTES");
});

test("inferVerdict：否定推广与长词不回退（第二修正轮）", () => {
  const hit = (text) => inferVerdict(text)?.verdict ?? null;
  // 否定 + PASS_WITH_NOTES 类 → FIX_FIRST；否定 + FIX_FIRST 类 → 未识别。
  assert.equal(hit("NOT PASS_WITH_NOTES"), "FIX_FIRST");
  assert.equal(hit("结论：暂不有条件通过"), "FIX_FIRST");
  assert.equal(hit("NO CHANGES REQUESTED"), null, "被否定的'要求修改'不是真实结论");
  assert.equal(hit("不需要先修"), null);
  // 长词后边界失败不退回短词；判断后邻前先剥离 **。
  assert.equal(hit("GO-WITH-CHANGES需要补证"), null, "不退回 GO");
  assert.equal(hit("PASS-WITH-NOTES率"), null, "不退回 PASS");
  assert.equal(hit("**通过**率"), null);
  // 函数调用不是结论。
  assert.equal(hit("fail() 加固了空参数校验"), null);
  // 后邻是标点的正常命中（sol 复核确认的口径）。
  assert.equal(hit("通过。"), "PASS");
  assert.equal(hit("通过（两条建议）"), "PASS");
});

test("inferVerdict：词表命中与边界（第 116 批原用例，新规则下仍成立）", () => {
  const cases = [
    ["**FAIL — b2aa2e4 can forward outside the workspace**", "FIX_FIRST", "FAIL"],
    ["Q1. **PASS_WITH_NOTES**：y", "PASS_WITH_NOTES", "PASS_WITH_NOTES"],
    ["FIX_FIRST — 私有克隆方向成立，但……", "FIX_FIRST", "FIX_FIRST"],
    ["Q1: ADJUST", "FIX_FIRST", "ADJUST"],
    ["PASS", "PASS", "PASS"],
    ["Q1：通过", "PASS", "通过"],
    ["> 结论：可以合并", "PASS", "可以合并"],
    ["- **REJECT**：证据不足", "FIX_FIRST", "REJECT"],
    ["不通过", "FIX_FIRST", "不通过"],
    ["NO-GO", "FIX_FIRST", "NO-GO"],
    ["先修：三个问题", "FIX_FIRST", "先修"],
  ];
  for (const [text, verdict, token] of cases) {
    const h = inferVerdict(text);
    assert.ok(h, `应识别：${text}`);
    assert.equal(h.verdict, verdict, text);
    assert.equal(h.token, token, text);
    assert.equal(h.line, text.slice(0, 120), "line 是命中的原始行（截 120）");
  }
  assert.equal(inferVerdict("NO-GO").verdict, "FIX_FIRST");
  assert.equal(inferVerdict("不通过").verdict, "FIX_FIRST");
  // null 面：第 4 个非空行、空串、词内命中（passing 含 pass）、Q1 粘连。
  assert.equal(inferVerdict("开场\n\n铺垫一\n铺垫二\nFAIL"), null, "只看前 3 个非空行");
  assert.equal(inferVerdict(""), null);
  assert.equal(inferVerdict("passing tests are green"), null, "词内命中不算");
  assert.equal(inferVerdict(null), null, "非字符串输入不算");
  assert.equal(inferVerdict("**Q1PASS** 是检查编号，实际结论 FAIL"), null, "Q1 粘连不剥标签");
  assert.equal(inferVerdict("Q1PASS"), null);
  // 多行时返回首个命中行的原文；行截到 120 字符。
  const multi = inferVerdict("第一行铺垫\nFAIL — 证据不足\nPASS");
  assert.equal(multi.verdict, "FIX_FIRST");
  assert.equal(multi.line, "FAIL — 证据不足");
  const longLine = `FAIL — ${"detail ".repeat(40)}`;
  assert.equal(inferVerdict(longLine).line.length, 120);
});

// ── 聚合（纯函数） ──

test("aggregateSeatVerdicts：计数、declared/inferred、未作答、2+ 结论席位的两两比较", () => {
  const lanes = aggregateSeatVerdicts([
    { seats: [{ lane: "sol", q1: "FIX_FIRST", source: "declared" }, { lane: "kimi", q1: "PASS_WITH_NOTES", source: "inferred" }, { lane: "opus", q1: null }] },
    { seats: [{ lane: "sol", q1: "PASS" }, { lane: "kimi", q1: "PASS" }] },
    { seats: [{ lane: "sol", q1: "OK" }, { lane: "kimi", q1: "FOUND" }] },
  ]);
  assert.equal(lanes.sol.seats, 3);
  assert.equal(lanes.sol.answered, 3);
  assert.equal(lanes.sol.declared, 3, "自定义声明值（OK）也算 declared 作答");
  assert.equal(lanes.sol.inferred, 0);
  assert.deepEqual(lanes.sol.verdicts, { FIX_FIRST: 1, PASS: 1, OK: 1 });
  assert.deepEqual(lanes.sol.stricterThan, { kimi: 1 });
  assert.deepEqual(lanes.sol.sameAs, { kimi: 1 });
  assert.equal(lanes.kimi.declared, 2);
  assert.equal(lanes.kimi.inferred, 1);
  assert.deepEqual(lanes.kimi.lenientThan, { sol: 1 });
  assert.equal(lanes.opus.seats, 1);
  assert.equal(lanes.opus.answered, 0, "两种读法都取不到算未作答");
  assert.deepEqual(lanes.opus.stricterThan, {}, "未作答的席位不参与比较");
  assert.deepEqual(lanes.sol.lenientThan, {}, "无 VERDICT_RANK 结论席（OK/FOUND）的会审不比较");
});

test("aggregateSeatVerdicts：ratedSeatCount 阈值、同车道不自比、constructor 键", () => {
  // 只有一个结论席位：不比较，首行 M 也不计。
  const one = [{ seats: [{ lane: "sol", q1: "FIX_FIRST" }, { lane: "kimi", q1: "OK" }] }];
  assert.equal(ratedSeatCount(one[0]), 1, "OK 是作答但不是结论席位");
  assert.equal(one.filter((c) => ratedSeatCount(c) >= 2).length, 0);
  const lanesOne = aggregateSeatVerdicts(one);
  assert.deepEqual(lanesOne.sol.stricterThan, {});
  assert.deepEqual(lanesOne.sol.sameAs, {}, "非 VERDICT_RANK 的作答（OK）不进比较");
  assert.match(renderSeatStats({ consults: one, lanes: lanesOne }), /consults 1 \(with 2\+ rated seats 0\)/,
    "单结论席位的会审不计入首行 M（render 侧阈值）");
  // 两个 sol 席位不自比；sol↔kimi 照比（sol 两席各自对 kimi：一严一同）。
  const lanes = aggregateSeatVerdicts([
    { seats: [{ lane: "sol", q1: "FIX_FIRST" }, { lane: "sol", q1: "PASS" }, { lane: "kimi", q1: "PASS" }] },
  ]);
  assert.deepEqual(lanes.sol.stricterThan, { kimi: 1 }, "同车道配对跳过");
  assert.deepEqual(lanes.sol.lenientThan, {}, "sol 的 FIX_FIRST 席对 kimi 更严、PASS 席相同，无更松对");
  assert.deepEqual(lanes.sol.sameAs, { kimi: 1 }, "sol 的 PASS 席与 kimi 相同；sol 对 sol 不自比");
  assert.deepEqual(lanes.kimi.sameAs, { sol: 1 });
  // constructor 这类键名：计数必须是数字。
  const lanesCtor = aggregateSeatVerdicts([
    { seats: [{ lane: "sol", q1: "constructor", source: "declared" }, { lane: "sol", q1: "__proto__", source: "declared" }] },
  ]);
  assert.equal(lanesCtor.sol.verdicts.constructor, 1);
  assert.equal(lanesCtor.sol.verdicts.__proto__, 1);
});

test("aggregateSeatVerdicts：车道键 constructor/__proto__ 不踩原型", () => {
  const lanes = aggregateSeatVerdicts(
    [{ seats: [{ lane: "__proto__", q1: "FIX_FIRST", source: "inferred" }] }],
    [{ lane: "constructor", q1: "PASS", source: "inferred" }],
  );
  assert.equal(lanes["__proto__"].seats, 1);
  assert.deepEqual(lanes["__proto__"].verdicts, { FIX_FIRST: 1 });
  assert.equal(lanes["constructor"].seats, 1);
  assert.deepEqual(lanes["constructor"].verdicts, { PASS: 1 });
  // 序列化面（CLI --json）也携带这两个键。
  const json = JSON.parse(JSON.stringify(lanes));
  assert.equal(json["constructor"].seats, 1);
  assert.equal(json["__proto__"].seats, 1);
});

test("aggregateSeatVerdicts：独立会审只计数，不参与比较", () => {
  const lanes = aggregateSeatVerdicts(
    [{ seats: [{ lane: "sol", q1: "PASS", source: "declared" }] }],
    [{ lane: "kimi", q1: "FIX_FIRST", source: "inferred" }, { lane: "opus", q1: null }],
  );
  assert.equal(lanes.kimi.seats, 1);
  assert.equal(lanes.kimi.inferred, 1);
  assert.equal(lanes.opus.seats, 1);
  assert.equal(lanes.opus.answered, 0);
  assert.deepEqual(lanes.sol.stricterThan, {}, "独立会审没有同场席位");
  assert.deepEqual(lanes.kimi.stricterThan, {});
});

test("aggregateSeatVerdicts + render：认不出拆 undeclared 与 declaredUnfilled（决定 0128），两数同显", () => {
  const consults = [
    { seats: [
      { lane: "sol", q1: null, fieldsDeclared: true },  // 声明了字段但未填 → declaredUnfilled
      { lane: "kimi", q1: null },                        // 没声明也推断不到 → undeclared
      { lane: "opus", q1: "PASS", source: "inferred" },  // 声明了但推断救回 → answered，不进认不出
    ] },
  ];
  const standalone = [
    { lane: "kimi", q1: null },                                  // 独立会审推断不到 → undeclared
    { lane: "sol", q1: "FIX_FIRST", source: "inferred" },
  ];
  const lanes = aggregateSeatVerdicts(consults, standalone);
  assert.equal(lanes.sol.declaredUnfilled, 1, "声明了没填才是车道信号");
  assert.equal(lanes.sol.undeclared, 0);
  assert.equal(lanes.kimi.undeclared, 2, "会审未声明席 + 独立会审都算 undeclared");
  assert.equal(lanes.kimi.declaredUnfilled, 0);
  assert.equal(lanes.opus.answered, 1);
  assert.equal(lanes.opus.declaredUnfilled + lanes.opus.undeclared, 0, "推断救回的席位不进认不出");
  const report = renderSeatStats({ consults, standaloneReviews: standalone, lanes });
  assert.match(report, /sol: reviews 2, answered 1 \(declared 0, inferred 1\), unrecognized 1 \(undeclared 0, declaredUnfilled 1\)/);
  assert.match(report, /kimi: reviews 2, answered 0 \(declared 0, inferred 0\), unrecognized 2 \(undeclared 2, declaredUnfilled 0\)/);
});

// ── collectConsults ──

test("collectConsults：去重、时间窗、坏记录跳过；声明读得出记 declared，声明了 Q1 不回退推断", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lrs-"));
  try {
    const a = join(dir, "a");
    const b = join(dir, "b");
    mkdirSync(a);
    mkdirSync(b);
    const seats = [
      { agentId: "sol", runId: "run_s1" },
      { agentId: "kimi", runId: "run_k1" },
      { agentId: "opus", runId: "run_gone" },
    ];
    writeFileSync(join(a, "consult_1.json"), JSON.stringify(record("consult_1", "2026-10-10T08:00:00.000Z", seats)));
    writeFileSync(join(b, "consult_1.json"), JSON.stringify(record("consult_1", "2026-10-10T08:00:00.000Z", seats)));
    writeFileSync(join(a, "consult_old.json"), JSON.stringify(record("consult_old", "2026-10-01T08:00:00.000Z", seats)));
    writeFileSync(join(a, "consult_late.json"), JSON.stringify(record("consult_late", "2026-10-20T08:00:00.000Z", seats)));
    writeFileSync(join(a, "consult_bad.json"), "{not json");
    writeFileSync(join(a, "notes.txt"), "ignored");
    const replies = {
      run_s1: "Q1: FIX_FIRST\n理由", // 声明 Q1 读得出 → declared
      run_k1: "**FAIL — 方向不对**", // 声明 Q1 读不出（无锚点）→ 不推断，记未填（0128 续修）
    };
    const observeFn = async ({ runId }) => {
      if (!(runId in replies)) throw new Error("transcript unreadable");
      return { finalText: replies[runId] };
    };
    const consults = await collectConsults({ dirs: [a, b], runDir: join(dir, "runs"), since: "2026-10-06", until: "2026-10-18", observeFn });
    assert.deepEqual(consults.map((c) => c.consultId), ["consult_1"], "按 consultId 去重；窗外与坏记录不计");
    assert.equal(consults[0].reviewedRunId, null, "记录没写 reviewedRunId → null（方案会审）");
    assert.deepEqual(consults[0].seats, [
      { lane: "sol", runId: "run_s1", q1: "FIX_FIRST", source: "declared", fieldsDeclared: true },
      { lane: "kimi", runId: "run_k1", q1: null, fieldsDeclared: true },
      { lane: "opus", runId: "run_gone", q1: null, fieldsDeclared: true },
    ]);
    const report = renderSeatStats({ consults, lanes: aggregateSeatVerdicts(consults) });
    assert.match(report, /^consults 1 \(with 2\+ rated seats 0\), standalone reviews 0/,
      "kimi 不再推断 → 结论席位只剩 sol 一个，2+ 阈值不计");
    assert.match(report, /sol: reviews 1, answered 1 \(declared 1, inferred 0\), unrecognized 0 \(undeclared 0, declaredUnfilled 0\) — FIX_FIRST 1/);
    assert.match(report, /kimi: reviews 1, answered 0 \(declared 0, inferred 0\), unrecognized 1 \(undeclared 0, declaredUnfilled 1\) — -/,
      "声明了 Q1 的会审读不到不推断（0128 续修）");
    assert.match(report, /opus: reviews 1, answered 0 \(declared 0, inferred 0\), unrecognized 1 \(undeclared 0, declaredUnfilled 1\) — -/,
      "声明了 Q1 的会审里读不到 = declaredUnfilled（决定 0128）");
  } finally { cleanupDir(dir); }
});

test("collectConsults：声明了 Q1 的会审不回退推断（0128 续修两个反例）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lrs-noreinfer-"));
  try {
    const consults = join(dir, "consults");
    mkdirSync(consults);
    writeFileSync(join(consults, "consult_a.json"), JSON.stringify(record("consult_a", "2026-10-10T08:00:00.000Z", [
      { agentId: "sol", runId: "run_d1" },
      { agentId: "kimi", runId: "run_d2" },
    ])));
    const replies = {
      run_d1: "Q1: PASS\nQ1: FIX_FIRST\n",            // 多块异值：回执记未填
      run_d2: "Q1: FAIL 只是反例，最终结论是 PASS\n",  // 叙述句：回执记未填
    };
    const out = await collectConsults({
      dirs: [consults], runDir: join(dir, "runs"),
      observeFn: async ({ runId }) => ({ finalText: replies[runId] }),
    });
    assert.deepEqual(out[0].seats, [
      { lane: "sol", runId: "run_d1", q1: null, fieldsDeclared: true },
      { lane: "kimi", runId: "run_d2", q1: null, fieldsDeclared: true },
    ], "声明提取是唯一来源：取不到就未填，推断不得把未填翻成 PASS/FIX_FIRST");
    const lanes = aggregateSeatVerdicts(out);
    assert.equal(lanes.sol.inferred, 0);
    assert.equal(lanes.sol.declaredUnfilled, 1);
    assert.equal(lanes.kimi.inferred, 0);
    assert.equal(lanes.kimi.declaredUnfilled, 1);
  } finally { cleanupDir(dir); }
});

test("collectConsults + consultSeatRunIds：坏 seats/坏席位跳过不计，命令不抛", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lrs-badrec-"));
  try {
    const consultsDir = join(dir, "consults");
    mkdirSync(consultsDir);
    const t = "2026-11-02T08:00:00.000Z";
    // 正常记录 + 三种坏形状（seats 非数组、席位 null/非对象、席位缺 agentId/runId）。
    writeFileSync(join(consultsDir, "consult_good.json"), JSON.stringify(record("consult_good", t, [
      { agentId: "sol", runId: "run_bg1" },
      null,
      "not a seat",
      { runId: "run_bg2" }, // 缺 agentId
      { agentId: "kimi" }, // 缺 runId
    ])));
    writeFileSync(join(consultsDir, "consult_seats.json"), JSON.stringify({ consultId: "consult_seats", createdAt: t, seats: "nope" }));
    writeFileSync(join(consultsDir, "consult_null.json"), JSON.stringify({ consultId: "consult_null", createdAt: t, seats: [null] }));
    // 坏席位跳过不计（注释里写明的取舍）：无法回链到运行的席位不是可统计证据。
    const out = await collectConsults({
      dirs: [consultsDir], runDir: join(dir, "runs"),
      observeFn: async ({ runId }) => ({ finalText: runId === "run_bg1" ? "PASS" : "FAIL" }),
    });
    assert.deepEqual(out.map((c) => c.consultId).sort(), ["consult_good", "consult_null", "consult_seats"]);
    assert.deepEqual(out.find((c) => c.consultId === "consult_good").seats, [
      { lane: "sol", runId: "run_bg1", q1: null, fieldsDeclared: true },
    ], "声明了 Q1 的会审读不到不推断（0128 续修）；null/非对象/缺 agentId/runId 的席位不计");
    assert.deepEqual(out.find((c) => c.consultId === "consult_seats").seats, [], "seats 非数组按零席位处理");
    assert.deepEqual(out.find((c) => c.consultId === "consult_null").seats, []);
    // 排除面同样只收有效席位的 runId（缺 agentId 的席位一并跳过），不抛。
    assert.deepEqual([...consultSeatRunIds({ dirs: [consultsDir] })].sort(), ["run_bg1"]);
  } finally { cleanupDir(dir); }
});

test("collectConsults：目录不可读（是个文件）时跳过，不抛", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lrs-notdir-"));
  try {
    const notDir = join(dir, "consults-file");
    writeFileSync(notDir, "{}");
    const consults = await collectConsults({ dirs: [notDir], runDir: join(dir, "runs") });
    assert.deepEqual(consults, []);
  } finally { cleanupDir(dir); }
});

test("collectConsults：默认读法从席位转录的最终答复取 Q1", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lrs-real-"));
  try {
    const consults = join(dir, "consults");
    const runDir = join(dir, "runs");
    mkdirSync(consults);
    mkdirSync(runDir);
    const event = (text) => replyLine("run_real1", "kimi", "2026-10-10T08:01:00.000Z", text);
    writeFileSync(join(runDir, "run_real1.jsonl"), [event("先看一下文件。"), event("Q1: PASS_WITH_NOTES\n\n理由与证据。")].join("\n") + "\n");
    writeFileSync(join(consults, "consult_r.json"), JSON.stringify(record("consult_r", "2026-10-10T08:00:00.000Z", [{ agentId: "kimi", runId: "run_real1" }])));
    const out = await collectConsults({ dirs: [consults], runDir });
    assert.deepEqual(out[0].seats, [{ lane: "kimi", runId: "run_real1", q1: "PASS_WITH_NOTES", source: "declared", fieldsDeclared: true }], "只看最后一条答复");
  } finally { cleanupDir(dir); }
});

test("collectConsults：未声明 Q1 的会审全靠推断", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lrs-nodecl-"));
  try {
    const consults = join(dir, "consults");
    mkdirSync(consults);
    writeFileSync(join(consults, "consult_n.json"), JSON.stringify(record("consult_n", "2026-10-10T08:00:00.000Z", [
      { agentId: "sol", runId: "run_i1" },
      { agentId: "kimi", runId: "run_i2" },
    ], null)));
    const replies = { run_i1: "FAIL — 证据不足\n细节", run_i2: "PASS\n细节" };
    const consultsOut = await collectConsults({
      dirs: [consults], runDir: join(dir, "runs"),
      observeFn: async ({ runId }) => ({ finalText: replies[runId] }),
    });
    assert.deepEqual(consultsOut[0].seats, [
      { lane: "sol", runId: "run_i1", q1: "FIX_FIRST", source: "inferred" },
      { lane: "kimi", runId: "run_i2", q1: "PASS", source: "inferred" },
    ]);
    // 比较放宽：两席都没声明 Q1，推断出 FIX_FIRST 与 PASS → 出现一次更严/更松。
    const lanes = aggregateSeatVerdicts(consultsOut);
    assert.deepEqual(lanes.sol.stricterThan, { kimi: 1 });
    assert.deepEqual(lanes.kimi.lenientThan, { sol: 1 });
    assert.match(renderSeatStats({ consults: consultsOut, lanes }), /with 2\+ rated seats 1/);
  } finally { cleanupDir(dir); }
});

// ── 项目会审目录发现 ──

test("discoverProjectConsultDirs + collectConsults：从转录 project 事实发现项目会审目录", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lrs-disc-"));
  try {
    const projDir = join(dir, "proj-repo");
    const projKey = projectKeyOf(projDir);
    const consultsDir = join(projDir, ".wao", "runs", "consults");
    mkdirSync(consultsDir, { recursive: true });
    writeFileSync(join(consultsDir, "consult_x.json"), JSON.stringify(record("consult_x", "2026-11-02T08:00:00.000Z", [{ agentId: "sol", runId: "run_px" }])));
    const runDir = join(dir, "runs");
    const bucket = makeProjectBucket(runDir, "proj-repo-1a2b3c4d", projKey);
    const ghostBucket = join(runDir, "projects", "ghost-00000000");
    mkdirSync(ghostBucket, { recursive: true });
    const projectFact = { kind: "project", rulesVersion: "td190-r3", key: projKey, bucket: "proj-repo-1a2b3c4d" };
    const lines = [
      startedLine("run_px", "sol", "2026-11-02T08:00:00.000Z", { project: projectFact }),
      replyLine("run_px", "sol", "2026-11-02T08:05:00.000Z", "PASS — 方向成立"),
    ];
    writeFileSync(join(bucket, "run_px.jsonl"), lines.join("\n") + "\n");
    writeFileSync(join(ghostBucket, "run_g.jsonl"),
      startedLine("run_g", "sol", "2026-11-02T08:00:00.000Z", { project: { kind: "project", key: "z:/no/such/dir", bucket: "ghost-00000000" } }) + "\n");
    assert.deepEqual(discoverProjectConsultDirs(runDir), [join(projKey, ".wao", "runs", "consults")],
      "目录按转录事实里的 key 形状返回；不存在的目录不收");
    const consults = await collectConsults({
      dirs: discoverProjectConsultDirs(runDir), runDir,
      observeFn: async () => ({ finalText: "FAIL — 先修" }),
    });
    assert.deepEqual(consults.map((c) => c.consultId), ["consult_x"]);
    assert.deepEqual(consults[0].seats, [{ lane: "sol", runId: "run_px", q1: null, fieldsDeclared: true }],
      "声明了 Q1 的会审读不到不推断（0128 续修）");
  } finally { cleanupDir(dir); }
});

test("discoverProjectConsultDirs：坏路径逐个跳过，整条命令不炸", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lrs-robust-"));
  try {
    const runDir = join(dir, "runs");
    // 好项目：目录存在。
    const goodProj = join(dir, "good");
    const goodKey = projectKeyOf(goodProj);
    mkdirSync(join(goodProj, ".wao", "runs", "consults"), { recursive: true });
    // 坏项目 1：consults 是普通文件（不是目录）。
    const fileProj = join(dir, "fileproj");
    const fileKey = projectKeyOf(fileProj);
    mkdirSync(join(fileProj, ".wao", "runs"), { recursive: true });
    writeFileSync(join(fileProj, ".wao", "runs", "consults"), "not a dir");
    // 坏项目 2：key 无盘符（\foo 形态）。
    const noDriveBucket = join(runDir, "projects", "nodrive-00000000");
    mkdirSync(noDriveBucket, { recursive: true });
    writeFileSync(join(noDriveBucket, "run_nd.jsonl"),
      startedLine("run_nd", "sol", "2026-11-02T08:00:00.000Z", { project: { kind: "project", key: "\\no\\drive\\path", bucket: "nodrive-00000000" } }) + "\n");
    // 好桶：含一条坏转录（*.jsonl 名字的目录，排序在前确保被读到）+ 一条好转录。
    const bucket = makeProjectBucket(runDir, "good-1a2b3c4d", goodKey);
    mkdirSync(join(bucket, "aaa-weird.jsonl"), { recursive: true });
    const fileProjBucket = makeProjectBucket(runDir, "fileproj-1a2b3c4d", fileKey);
    const fact = (key, name) => ({ kind: "project", rulesVersion: "td190-r3", key, bucket: name });
    writeFileSync(join(bucket, "run_ok.jsonl"),
      startedLine("run_ok", "sol", "2026-11-02T08:00:00.000Z", { project: fact(goodKey, "good-1a2b3c4d") }) + "\n");
    writeFileSync(join(fileProjBucket, "run_fp.jsonl"),
      startedLine("run_fp", "sol", "2026-11-02T08:00:00.000Z", { project: fact(fileKey, "fileproj-1a2b3c4d") }) + "\n");
    assert.deepEqual(discoverProjectConsultDirs(runDir), [join(goodKey, ".wao", "runs", "consults")],
      "consults 非目录、key 无盘符、坏转录都跳过；好项目照收");
  } finally { cleanupDir(dir); }
});

test("discoverProjectConsultDirs：无 projects/ 或无 project 事实时空收，不抛", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lrs-empty-"));
  try {
    assert.deepEqual(discoverProjectConsultDirs(join(dir, "runs")), []);
    const bucket = join(dir, "runs", "projects", "old-00000000");
    mkdirSync(bucket, { recursive: true });
    writeFileSync(join(bucket, "run_old.jsonl"), startedLine("run_old", "sol", "2026-10-01T00:00:00.000Z") + "\n");
    assert.deepEqual(discoverProjectConsultDirs(join(dir, "runs")), [], "无 project 事实的桶不产出目录");
  } finally { cleanupDir(dir); }
});

test("dedupeDirs：大小写、斜杠方向与尾斜杠折叠为一个", () => {
  assert.deepEqual(dedupeDirs([
    "D:/a/b", "d:\\a\\b\\", "D:/a/B/", "D:\\A\\B", "D:/a/other",
  ]), ["D:/a/b", "D:/a/other"]);
});

// ── 独立会审运行 ──

test("collectStandaloneReviews：auditor/reviewer 只读运行计入；去重与时间窗", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lrs-standalone-"));
  try {
    const runDir = join(dir, "runs");
    const projKey = dir.replace(/\\/g, "/").toLowerCase() + "/repo";
    const bucket = makeProjectBucket(runDir, "proj-repo-1a2b3c4d", projKey);
    const t = (d) => `2026-11-0${d}T08:00:00.000Z`;
    const write = (name, lines) => writeFileSync(join(bucket, name), lines.join("\n") + "\n");
    // 计入：auditor + 只读声明 + 窗内 + 最终答复有结论（laneId ≠ agentId，钉车道取 laneId）。
    write("run_sa1.jsonl", [
      startedLine("run_sa1", "glm-pro", t(2), { laneId: "sol", roleId: "auditor" }),
      readOnlyLine("run_sa1", "glm-pro", t(2)),
      replyLine("run_sa1", "glm-pro", t(2), "**FAIL — b2aa2e4 can forward outside**"),
    ]);
    // 计入：reviewer、缺 laneId → 车道取 agentId；答复为空 → 未识别。
    write("run_sr2.jsonl", [
      startedLine("run_sr2", "glm-pro", t(3), { roleId: "reviewer" }),
      readOnlyLine("run_sr2", "glm-pro", t(3)),
    ]);
    // 不计：没有只读声明。
    write("run_sa3.jsonl", [
      startedLine("run_sa3", "sol", t(4), { laneId: "sol", roleId: "auditor" }),
      replyLine("run_sa3", "sol", t(4), "FAIL"),
    ]);
    // 不计：roleId 不是 auditor/reviewer（首行损坏——扫描器跳坏行后仍能读出 run.started）。
    write("run_sw4.jsonl", [
      "{corrupt first line",
      startedLine("run_sw4", "kimi", t(5), { laneId: "kimi", roleId: "coder" }),
      readOnlyLine("run_sw4", "kimi", t(5)),
      replyLine("run_sw4", "kimi", t(5), "FAIL"),
    ]);
    // 不计：只读声明的 runId 不是本运行的（绑定检查，照 runReadOnlyObservation）。
    write("run_sb5.jsonl", [
      startedLine("run_sb5", "sol", t(6), { laneId: "sol", roleId: "auditor" }),
      readOnlyLine("run_other", "sol", t(6)),
      replyLine("run_sb5", "sol", t(6), "PASS"),
    ]);
    // 不计：run.started 的 runId 不是本文件的（绑定检查）。
    write("run_sc6.jsonl", [
      startedLine("run_zzz", "sol", t(6), { laneId: "sol", roleId: "auditor" }),
      readOnlyLine("run_sc6", "sol", t(6)),
      replyLine("run_sc6", "sol", t(6), "PASS"),
    ]);
    // 不计：runId 已是某会审席位。
    write("run_sd7.jsonl", [
      startedLine("run_sd7", "opus", t(7), { laneId: "opus", roleId: "auditor" }),
      readOnlyLine("run_sd7", "opus", t(7)),
      replyLine("run_sd7", "opus", t(7), "PASS"),
    ]);
    // 不计：_scratch 类非项目桶（无 .project.json）。
    const scratchBucket = join(runDir, "projects", "_scratch");
    mkdirSync(scratchBucket, { recursive: true });
    writeFileSync(join(scratchBucket, "run_sp.jsonl"), [
      startedLine("run_sp", "sol", t(2), { laneId: "sol", roleId: "reviewer" }),
      readOnlyLine("run_sp", "sol", t(2)),
      replyLine("run_sp", "sol", t(2), "PASS"),
    ].join("\n") + "\n");
    // 窗外：ts 早于 since；ts 落在 until 当天也不计（[since, until)）。
    write("run_so8.jsonl", [
      startedLine("run_so8", "sol", "2026-10-01T08:00:00.000Z", { laneId: "sol", roleId: "auditor" }),
      readOnlyLine("run_so8", "sol", "2026-10-01T08:00:00.000Z"),
      replyLine("run_so8", "sol", "2026-10-01T08:00:00.000Z", "FAIL"),
    ]);
    write("run_su0.jsonl", [
      startedLine("run_su0", "sol", "2026-11-08T08:00:00.000Z", { laneId: "sol", roleId: "auditor" }),
      readOnlyLine("run_su0", "sol", "2026-11-08T08:00:00.000Z"),
      replyLine("run_su0", "sol", "2026-11-08T08:00:00.000Z", "FAIL"),
    ]);
    // 计入：reviewer + 标签形结论（Q1: ADJUST → FIX_FIRST）。
    write("run_sa9.jsonl", [
      startedLine("run_sa9", "sol", t(7), { laneId: "sol", roleId: "reviewer" }),
      readOnlyLine("run_sa9", "sol", t(7)),
      replyLine("run_sa9", "sol", t(7), "Q1: ADJUST"),
    ]);
    const out = await collectStandaloneReviews({
      runDir, since: "2026-11-01", until: "2026-11-08",
      excludeRunIds: new Set(["run_sd7"]),
    });
    assert.deepEqual(out, [
      { runId: "run_sa1", lane: "sol", ts: t(2), q1: "FIX_FIRST", source: "inferred" },
      { runId: "run_sa9", lane: "sol", ts: t(7), q1: "FIX_FIRST", source: "inferred" },
      { runId: "run_sr2", lane: "glm-pro", ts: t(3), q1: null },
    ], "桶内按文件名序：run_sa1 < run_sa9 < run_sr2");
    // 聚合进车道：独立会审计入 reviews 与 inferred，不参与比较。
    const lanes = aggregateSeatVerdicts([], out);
    assert.equal(lanes.sol.seats, 2);
    assert.equal(lanes.sol.inferred, 2);
    assert.equal(lanes.sol.answered, 2);
    assert.deepEqual(lanes.sol.stricterThan, {});
    const report = renderSeatStats({ consults: [], standaloneReviews: out, lanes });
    assert.match(report, /^consults 0 \(with 2\+ rated seats 0\), standalone reviews 3/);
  } finally { cleanupDir(dir); }
});

test("collectStandaloneReviews：跨桶同一 runId 只计一次；>64KB 转录只读声明在头窗外仍被收", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lrs-dup-"));
  try {
    const runDir = join(dir, "runs");
    const projKey = dir.replace(/\\/g, "/").toLowerCase() + "/repo";
    const bucketA = makeProjectBucket(runDir, "proj-a-11111111", projKey);
    const bucketB = makeProjectBucket(runDir, "proj-b-22222222", projKey);
    // 两个桶放字节相同的 run_dup.jsonl（sol 复现）。
    const dup = [
      startedLine("run_dup", "sol", "2026-11-02T08:00:00.000Z", { laneId: "sol", roleId: "auditor" }),
      readOnlyLine("run_dup", "sol", "2026-11-02T08:00:00.000Z"),
      replyLine("run_dup", "sol", "2026-11-02T08:00:00.000Z", "PASS"),
    ].join("\n") + "\n";
    writeFileSync(join(bucketA, "run_dup.jsonl"), dup);
    writeFileSync(join(bucketB, "run_dup.jsonl"), dup);
    // >64KB 转录：started 之后一条约 100KB 的单行消息（头窗 64KB 切在它中间），
    // 只读声明在其后；中间混入空行（坏行会让 observeSeatRun 读不了整份转录，
    // 扫描器跳坏行的面由 run_sw4 那个夹具钉）。
    const filler = "x".repeat(100 * 1024);
    const big = [
      startedLine("run_big", "sol", "2026-11-03T08:00:00.000Z", { laneId: "sol", roleId: "auditor" }),
      replyLine("run_big", "sol", "2026-11-03T08:00:00.000Z", filler),
      "",
      readOnlyLine("run_big", "sol", "2026-11-03T08:00:00.000Z"),
      replyLine("run_big", "sol", "2026-11-03T08:05:00.000Z", "结论：暂不 MERGE"),
    ].join("\n") + "\n";
    writeFileSync(join(bucketA, "run_big.jsonl"), big);
    const out = await collectStandaloneReviews({ runDir, since: "2026-11-01", until: "2026-11-08" });
    assert.deepEqual(out.map((r) => r.runId).sort(), ["run_big", "run_dup"], "跨桶去重 + 头窗外回退整读");
    assert.equal(out.find((r) => r.runId === "run_big").q1, "FIX_FIRST", "暂不 MERGE 改判");
    assert.equal(out.find((r) => r.runId === "run_dup").q1, "PASS");
  } finally { cleanupDir(dir); }
});

test("collectStandaloneReviews：头窗短读（每次最多 3 字节）仍能读全判定事实", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lrs-shortread-"));
  try {
    const runDir = join(dir, "runs");
    const projKey = dir.replace(/\\/g, "/").toLowerCase() + "/repo";
    const bucket = makeProjectBucket(runDir, "proj-repo-1a2b3c4d", projKey);
    const t = "2026-11-02T08:00:00.000Z";
    writeFileSync(join(bucket, "run_sh.jsonl"), [
      startedLine("run_sh", "sol", t, { laneId: "sol", roleId: "auditor" }),
      readOnlyLine("run_sh", "sol", t),
      replyLine("run_sh", "sol", t, "PASS"),
    ].join("\n") + "\n");
    // 注入每次最多读 3 字节的 readSync：单次短读被当 EOF 的话，run.started 都读不完。
    const { readSync: realReadSync } = await import("node:fs");
    headReadSync.fn = (fd, buf, offset, length, position) => realReadSync(fd, buf, offset, Math.min(length, 3), position);
    try {
      const out = await collectStandaloneReviews({ runDir, since: "2026-11-01", until: "2026-11-08" });
      assert.deepEqual(out.map((r) => r.runId), ["run_sh"], "循环 readSync 读满或到真 EOF");
      assert.equal(out[0].q1, "PASS");
    } finally {
      headReadSync.fn = null;
    }
  } finally { cleanupDir(dir); }
});

test("consultSeatRunIds + collectStandaloneReviews：排除面用全部会审记录（不限时间窗）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lrs-excl-"));
  try {
    // 会审记录 createdAt 在窗外（2026-11-20 > until 11-08），但其席位 run_s8 的
    // 独立运行 ts 在窗内——不得被当成独立会审。
    const consultsDir = join(dir, "proj", ".wao", "runs", "consults");
    mkdirSync(consultsDir, { recursive: true });
    writeFileSync(join(consultsDir, "consult_c.json"),
      JSON.stringify(record("consult_c", "2026-11-20T08:00:00.000Z", [{ agentId: "sol", runId: "run_s8" }])));
    const runDir = join(dir, "runs");
    const projKey = dir.replace(/\\/g, "/").toLowerCase() + "/proj";
    const bucket = makeProjectBucket(runDir, "proj-1a2b3c4d", projKey);
    const t = "2026-11-02T08:00:00.000Z";
    writeFileSync(join(bucket, "run_s8.jsonl"), [
      startedLine("run_s8", "sol", t, { laneId: "sol", roleId: "auditor" }),
      readOnlyLine("run_s8", "sol", t),
      replyLine("run_s8", "sol", t, "PASS"),
    ].join("\n") + "\n");
    const excludeRunIds = consultSeatRunIds({ dirs: [consultsDir] });
    assert.deepEqual([...excludeRunIds], ["run_s8"], "不限时间窗读全部席位 runId");
    const out = await collectStandaloneReviews({ runDir, since: "2026-11-01", until: "2026-11-08", excludeRunIds });
    assert.deepEqual(out, [], "窗外会审的席位不当独立会审");
  } finally { cleanupDir(dir); }
});

// ── CLI（子进程） ──

test("CLI：--json 钉住 standaloneReviews 与 withTwoPlusRatedSeats；位置参数时不发现不收独立会审", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lrs-cli-"));
  try {
    // 夹具：一个项目（会审记录 + 两席转录）+ 一个独立会审运行。
    const projDir = join(dir, "proj");
    const projKey = projectKeyOf(projDir);
    const consultsDir = join(projDir, ".wao", "runs", "consults");
    mkdirSync(consultsDir, { recursive: true });
    const runDir = join(dir, "runs");
    const bucket = makeProjectBucket(runDir, "proj-1a2b3c4d", projKey);
    const projectFact = { kind: "project", rulesVersion: "td190-r3", key: projKey, bucket: "proj-1a2b3c4d" };
    const t = "2026-11-02T08:00:00.000Z";
    writeFileSync(join(consultsDir, "consult_cli.json"), JSON.stringify(record("consult_cli", t, [
      { agentId: "sol", runId: "run_cli1" },
      { agentId: "kimi", runId: "run_cli2" },
    ])));
    // 只有一个结论席位的会审：计 consults 不计 withTwoPlusRatedSeats（阈值钉子）。
    writeFileSync(join(consultsDir, "consult_one.json"), JSON.stringify(record("consult_one", t, [
      { agentId: "sol", runId: "run_cli3" },
      { agentId: "kimi", runId: "run_cli4" },
    ], ["FIX_FIRST", "OK"])));
    writeFileSync(join(bucket, "run_cli3.jsonl"), [
      startedLine("run_cli3", "sol", t),
      replyLine("run_cli3", "sol", t, "Q1: FIX_FIRST"),
    ].join("\n") + "\n");
    writeFileSync(join(bucket, "run_cli4.jsonl"), [
      startedLine("run_cli4", "kimi", t),
      replyLine("run_cli4", "kimi", t, "Q1: OK"),
    ].join("\n") + "\n");
    // 窗外会审（createdAt 11-20 > until 11-08）+ 它的席位运行（ts 在窗内）：
    // 排除集不受时间窗影响，这个席位不得被当成独立会审。
    writeFileSync(join(consultsDir, "consult_out.json"), JSON.stringify(record("consult_out", "2026-11-20T08:00:00.000Z", [
      { agentId: "sol", runId: "run_cli_fx2" },
    ])));
    // 第二个项目：只有通过发现才能读到的另一条会审（钉"位置参数时不做发现"）。
    const projDir2 = join(dir, "proj2");
    const projKey2 = projectKeyOf(projDir2);
    mkdirSync(join(projDir2, ".wao", "runs", "consults"), { recursive: true });
    writeFileSync(join(projDir2, ".wao", "runs", "consults", "consult_disc.json"),
      JSON.stringify(record("consult_disc", t, [{ agentId: "opus", runId: "run_cli5" }])));
    const bucket2 = makeProjectBucket(runDir, "proj2-2a2b3c4d", projKey2);
    writeFileSync(join(bucket2, "run_disc.jsonl"),
      startedLine("run_disc", "opus", t, { project: { kind: "project", rulesVersion: "td190-r3", key: projKey2, bucket: "proj2-2a2b3c4d" } }) + "\n");
    writeFileSync(join(bucket, "run_cli1.jsonl"), [
      startedLine("run_cli1", "sol", t, { project: projectFact }),
      replyLine("run_cli1", "sol", t, "Q1: FIX_FIRST"),
    ].join("\n") + "\n");
    writeFileSync(join(bucket, "run_cli2.jsonl"), [
      startedLine("run_cli2", "kimi", t),
      replyLine("run_cli2", "kimi", t, "Q1: PASS"),
    ].join("\n") + "\n");
    writeFileSync(join(bucket, "run_cli_fx1.jsonl"), [
      startedLine("run_cli_fx1", "glm-pro", t, { laneId: "sol", roleId: "auditor" }),
      readOnlyLine("run_cli_fx1", "glm-pro", t),
      replyLine("run_cli_fx1", "glm-pro", t, "PASS"),
    ].join("\n") + "\n");
    writeFileSync(join(bucket, "run_cli_fx2.jsonl"), [
      startedLine("run_cli_fx2", "glm-pro", t, { laneId: "sol", roleId: "auditor" }),
      readOnlyLine("run_cli_fx2", "glm-pro", t),
      replyLine("run_cli_fx2", "glm-pro", t, "PASS"),
    ].join("\n") + "\n");
    const runCli = (args) => {
      const r = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "lane-stats-cli.mjs"), ...args], {
        encoding: "utf8",
        timeout: 120000,
      });
      assert.equal(r.status, 0, `CLI 退出码 0（stderr: ${r.stderr}）`);
      return JSON.parse(r.stdout);
    };
    // 无位置参数：做项目发现、收独立会审（defaultConsultDirs 在不同机器贡献的
    // consults 数不定，两个钉住的字段不受影响：真实席位的转录在夹具 runDir 下不存在）。
    const discovered = runCli(["--run-dir", runDir, "--since", "2026-11-01", "--until", "2026-11-08", "--json"]);
    assert.equal(typeof discovered.seats.consults, "number");
    assert.equal(discovered.seats.standaloneReviews, 1, "fx1 计 1；fx2 是窗外会审的席位，排除集不受时间窗影响");
    assert.equal(discovered.seats.withTwoPlusRatedSeats, 1, "夹具会审两席（FIX_FIRST/PASS）计 1");
    assert.equal(discovered.code.settledLineages, 0, "夹具没有交付谱系");
    assert.deepEqual(discovered.candidates.writeCode, []);
    // 位置参数目录：只读这些目录，不做发现（projDir2 的 consult_disc 不读）、不收独立会审。
    const positional = runCli(["--run-dir", runDir, "--since", "2026-11-01", "--until", "2026-11-08", "--json", consultsDir]);
    assert.equal(positional.seats.consults, 2, "只读显式目录的两条窗内会审（consult_cli/consult_one）");
    assert.equal(positional.seats.standaloneReviews, 0, "给了目录就不收独立会审");
    assert.equal(positional.seats.withTwoPlusRatedSeats, 1, "单结论席位的会审不计入 2+ 阈值");
  } finally { cleanupDir(dir); }
});

// 盘符规则只在 Windows 上生效（非 Windows 上无盘符的绝对路径是合法 key）。
test("CLI：无盘符 project.key 指向当前盘真实目录也不收", { skip: process.platform !== "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lrs-nodrive-"));
  try {
    const t = "2026-11-02T08:00:00.000Z";
    const runDir = join(dir, "runs");
    // 好项目：带盘符的 key。
    const goodProj = join(dir, "good");
    const goodKey = goodProj.replace(/\\/g, "/").toLowerCase();
    mkdirSync(join(goodProj, ".wao", "runs", "consults"), { recursive: true });
    writeFileSync(join(goodProj, ".wao", "runs", "consults", "consult_g.json"),
      JSON.stringify(record("consult_g", t, [{ agentId: "zz-good-probe", runId: "run_ng1" }])));
    const goodBucket = makeProjectBucket(runDir, "good-1a2b3c4d", goodKey);
    writeFileSync(join(goodBucket, "run_ok.jsonl"),
      startedLine("run_ok", "sol", t, { project: { kind: "project", rulesVersion: "td190-r3", key: goodKey, bucket: "good-1a2b3c4d" } }) + "\n");
    // 坏项目：key 去掉盘符（\\… 形态），但指向的 consults 目录真实存在——子进程
    // cwd 设在夹具根，无盘符路径按当前盘解析确实能找到；盘符门槛必须把它挡下。
    const ndProj = join(dir, "nodrive");
    mkdirSync(join(ndProj, ".wao", "runs", "consults"), { recursive: true });
    writeFileSync(join(ndProj, ".wao", "runs", "consults", "consult_nd.json"),
      JSON.stringify(record("consult_nd", t, [{ agentId: "zz-nodrive-probe", runId: "run_ng2" }])));
    const ndBucket = makeProjectBucket(runDir, "nodrive-00000000", "whatever");
    const ndKey = ndProj.replace(/^[A-Za-z]:/, ""); // 去盘符，保留反斜杠
    writeFileSync(join(ndBucket, "run_nd.jsonl"),
      startedLine("run_nd", "kimi", t, { project: { kind: "project", rulesVersion: "td190-r3", key: ndKey, bucket: "nodrive-00000000" } }) + "\n");
    const r = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "lane-stats-cli.mjs"),
      "--run-dir", runDir, "--since", "2026-11-01", "--until", "2026-11-08", "--json"], {
      cwd: dir, // 当前盘 = 夹具所在盘：\\… 无盘符路径在此盘上真实存在
      encoding: "utf8",
      timeout: 120000,
    });
    assert.equal(r.status, 0, `CLI 退出码 0（stderr: ${r.stderr}）`);
    const parsed = JSON.parse(r.stdout);
    // 探针车道名不会与真实数据撞名：本机/主检出的默认目录贡献多少条都不影响断言。
    assert.equal(parsed.seats.lanes["zz-good-probe"]?.seats, 1, "好项目经发现被收集");
    assert.equal(parsed.seats.lanes["zz-nodrive-probe"], undefined, "无盘符 key 的项目不收");
  } finally { cleanupDir(dir); }
});

test("defaultConsultDirs：本检出、各开发工作树与归档目录，只列存在的", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lrs-dirs-"));
  try {
    mkdirSync(join(dir, ".wao", "runs", "consults"), { recursive: true });
    mkdirSync(join(dir, ".dev", "wt", "batch1", ".wao", "runs", "consults"), { recursive: true });
    mkdirSync(join(dir, ".dev", "wt", "batch2"), { recursive: true });
    mkdirSync(join(dir, "runs-archive", "2026-10", "consult-records-dev-worktrees", "batch0"), { recursive: true });
    assert.deepEqual(defaultConsultDirs(dir), [
      join(dir, ".wao", "runs", "consults"),
      join(dir, ".dev", "wt", "batch1", ".wao", "runs", "consults"),
      join(dir, "runs-archive", "2026-10", "consult-records-dev-worktrees", "batch0"),
    ]);
  } finally { cleanupDir(dir); }
});

// ── 写代码谱系：纯函数（run 事实 → 谱系 → 分档汇总） ──

const BASE_COMMIT = "a".repeat(40);
const DELIVERY_COMMIT = "b".repeat(40);

/** 合成 run 事实（= collectRunFacts 的 runs 项形状）。 */
function runFact(runId, over = {}) {
  return {
    runId,
    rootRunId: runId,
    parentRunId: null,
    parentEdge: "root",
    lane: "sol",
    dispatchAt: "2026-11-02T08:00:00.000Z",
    state: "completed",
    terminal: true,
    deliveryRun: true,
    transcriptIncomplete: false,
    hasDelivery: true,
    verification: "passed",
    decision: null,
    decisionTs: null,
    changedFiles: ["src/a.js"],
    deliveryCommit: DELIVERY_COMMIT,
    diagnosis: null,
    stallFailure: false,
    addedFiles: null,
    ...over,
  };
}

function runsOf(...list) {
  return Object.fromEntries(list.map((r) => [r.runId, r]));
}

function seat(lane, q1, at = null) {
  return { lane, runId: `seat_${lane}_${q1 ?? "none"}_${at ?? "none"}`, q1, ...(at ? { at } : {}) };
}

function consultOf(consultId, reviewedRunId, seats, createdAt = "2026-11-02T08:00:00.000Z") {
  return { consultId, createdAt, reviewedRunId, seats };
}

/** 令续修轮成立：父运行有 FIX_FIRST 会审、判决时刻早于子轮派发。 */
function forcedConsults(parentRunId, childDispatchAt, consultId = `c_${parentRunId}`) {
  const at = new Date(Date.parse(childDispatchAt) - 60 * 60 * 1000).toISOString();
  return consultOf(consultId, parentRunId, [seat("sol", "FIX_FIRST", at), seat("kimi", "PASS", at)]);
}

test("sizeTierOf / isTestFilePath：分档与测试文件的闭集", () => {
  assert.deepEqual([...SIZE_TIERS], ["small", "medium", "large", "unknown"]);
  assert.deepEqual([...INFRA_CONTINUATION_CATEGORIES], ["provider_capacity", "provider_disconnect", "timeout"]);
  assert.equal(sizeTierOf(1), "small");
  assert.equal(sizeTierOf(3), "small");
  assert.equal(sizeTierOf(4), "medium");
  assert.equal(sizeTierOf(10), "medium");
  assert.equal(sizeTierOf(11), "large");
  assert.equal(sizeTierOf(null), "unknown", "没有改动文件事实不猜档");
  assert.equal(sizeTierOf(undefined), "unknown");
  assert.equal(sizeTierOf(-1), "unknown");
  assert.equal(sizeTierOf(1.5), "unknown");
  assert.equal(isTestFilePath("test/a.js"), true);
  assert.equal(isTestFilePath("tests/b.mjs"), true);
  assert.equal(isTestFilePath("src/__tests__/c.js"), true);
  assert.equal(isTestFilePath("src/d.test.js"), true);
  assert.equal(isTestFilePath("src/e.spec.ts"), true);
  assert.equal(isTestFilePath("src/f_test.js"), true);
  assert.equal(isTestFilePath("src/latest.js"), false, "latest 不是测试文件");
  assert.equal(isTestFilePath("testing/g.js"), false);
  assert.equal(isTestFilePath("docs/test.md"), false, "test/ 目录之外的 md 不算");
});

test("buildLineages：谱系=根 + run_continue 链；只数最后一轮有裁决且全部轮次已结束的谱系", () => {
  const runs = runsOf(
    runFact("run_a", { dispatchAt: "2026-11-01T00:00:00.000Z", decision: "accepted", decisionTs: "2026-11-01T01:00:00.000Z", changedFiles: ["src/a.js", "test/a.test.js"] }),
    runFact("run_b", { dispatchAt: "2026-11-02T00:00:00.000Z", decision: "rejected", verification: "failed", changedFiles: ["src/b1.js", "src/b2.js", "src/b3.js", "src/b4.js", "src/b5.js"] }),
    runFact("run_b2", { rootRunId: "run_b", parentRunId: "run_b", parentEdge: "proven", dispatchAt: "2026-11-03T00:00:00.000Z", decision: "accepted" }),
    runFact("run_c", { lane: "kimi", dispatchAt: "2026-11-04T00:00:00.000Z", decision: "rejected", verification: "failed" }),
    runFact("run_c2", { rootRunId: "run_c", parentRunId: "run_c", parentEdge: "proven", lane: "kimi", dispatchAt: "2026-11-05T00:00:00.000Z", decision: null, verification: null, hasDelivery: false, changedFiles: null, state: "pending", terminal: false }),
  );
  const out = buildLineages({ runs, consults: [] });
  assert.equal(out.relationIncomplete, 0);
  assert.equal(out.transcriptIncomplete, 0);
  assert.deepEqual(out.lineages.map((l) => l.rootRunId).sort(), ["run_a", "run_b", "run_c"]);
  const lineages = Object.fromEntries(out.lineages.map((l) => [l.rootRunId, l]));
  assert.equal(lineages.run_a.settled, true);
  assert.equal(lineages.run_a.accepted, true);
  assert.equal(lineages.run_a.rounds.length, 1);
  assert.equal(lineages.run_b.settled, true);
  assert.equal(lineages.run_b.accepted, true, "续修后被收下");
  assert.equal(lineages.run_b.firstRoundLanded, false);
  assert.deepEqual(lineages.run_b.rounds.map((r) => r.runId), ["run_b", "run_b2"], "按派发时刻排轮次");
  assert.equal(lineages.run_c.settled, false, "最后一轮未结束/没有裁决 → 未收口");

  const summary = summarizeCodeLineages(out.lineages);
  assert.equal(summary.settledLineages, 2, "run_c 链不计");
  assert.equal(summary.unsettledLineages, 1);
  assert.equal(summary.lanes.kimi, undefined, "未收口谱系不产出车道行");
  const total = summary.lanes.sol.total;
  assert.equal(total.lineages, 2);
  assert.equal(total.accepted, 2);
  assert.equal(total.rootWithDelivery, 2);
  assert.equal(total.firstRoundLanded, 1, "只有 run_a 没有续修");
  assert.equal(total.firstPassVerified, 1, "run_b 的根原始验证是 failed");
  // 规模按各轮改动文件并集：run_a 2 个 → 小；run_b = 根 5 个 ∪ 末轮 1 个 → 6 个 → 中。
  assert.equal(summary.lanes.sol.small.lineages, 1);
  assert.equal(summary.lanes.sol.medium.lineages, 1);
});

test("规模分档取各轮交付改动文件的并集（父轮已收下后的续修只带增量）", () => {
  const twelve = Array.from({ length: 12 }, (_, i) => `src/g${i}.js`);
  const runs = runsOf(
    // 根轮先收下 12 个文件，之后审查逼出的续修只改 1 个文件 → 并集 13 → 大档。
    runFact("run_union", { dispatchAt: "2026-11-01T00:00:00.000Z", decision: "accepted", changedFiles: twelve }),
    runFact("run_union_c", { rootRunId: "run_union", parentRunId: "run_union", parentEdge: "proven", dispatchAt: "2026-11-02T00:00:00.000Z", decision: "accepted", changedFiles: ["src/extra.js"] }),
    // 累计清单：根 1 个、末轮 5 个（累计）→ 并集 5 → 中档。
    runFact("run_cum", { dispatchAt: "2026-11-03T00:00:00.000Z", decision: "rejected", verification: "failed", changedFiles: ["src/a.js"] }),
    runFact("run_cum_c", { rootRunId: "run_cum", parentRunId: "run_cum", parentEdge: "proven", dispatchAt: "2026-11-04T00:00:00.000Z", decision: "accepted", changedFiles: ["src/a.js", "src/b.js", "src/c.js", "src/d.js", "src/e.js"] }),
    // 全谱系都没有改动文件事实（旧式交付引用缺 changedFiles）→ 规模未知。
    runFact("run_unknown", { dispatchAt: "2026-11-05T00:00:00.000Z", decision: "accepted", changedFiles: null }),
  );
  const { lineages } = buildLineages({ runs, consults: [] });
  const byRoot = Object.fromEntries(lineages.map((l) => [l.rootRunId, l]));
  assert.equal(byRoot.run_union.unionChangedFileCount, 13, "根 12 ∪ 续修增量 1");
  assert.equal(byRoot.run_cum.unionChangedFileCount, 5, "累计清单的并集就是末轮清单");
  assert.equal(byRoot.run_unknown.unionChangedFileCount, null);
  const summary = summarizeCodeLineages(lineages);
  assert.equal(summary.lanes.sol.large.lineages, 1, "先收下再续修的谱系不能因为末轮只有增量就算小");
  assert.equal(summary.lanes.sol.medium.lineages, 1);
  assert.equal(summary.lanes.sol.unknown.lineages, 1);
});

test("首轮验证与一次落地的分母只算根轮有记录的谱系；无可比验证单列", () => {
  const runs = runsOf(
    // L1：根轮没有交付记录（打包失败），续修后被收下。
    runFact("run_nd", { dispatchAt: "2026-11-01T00:00:00.000Z", decision: null, verification: null, hasDelivery: false, changedFiles: null, state: "failed" }),
    runFact("run_nd_c", { rootRunId: "run_nd", parentRunId: "run_nd", parentEdge: "proven", dispatchAt: "2026-11-02T00:00:00.000Z", decision: "accepted" }),
    // L2：根轮交付验证失败，续修后被收下。
    runFact("run_vf", { dispatchAt: "2026-11-03T00:00:00.000Z", decision: "rejected", verification: "failed" }),
    runFact("run_vf_c", { rootRunId: "run_vf", parentRunId: "run_vf", parentEdge: "proven", dispatchAt: "2026-11-04T00:00:00.000Z", decision: "accepted" }),
    // L3：根轮直接被收下（验证通过）。
    runFact("run_ok", { dispatchAt: "2026-11-05T00:00:00.000Z", decision: "accepted" }),
    // L4：根轮明确声明没有可跑的验证（unavailable）且被收下 → 不可比，单列。
    runFact("run_unv", { dispatchAt: "2026-11-06T00:00:00.000Z", decision: "accepted", verification: "unavailable" }),
  );
  const { lineages } = buildLineages({ runs, consults: [] });
  const total = summarizeCodeLineages(lineages).lanes.sol.total;
  assert.equal(total.lineages, 4);
  assert.equal(total.rootWithDelivery, 3, "根轮没交付的那条不进一次落地的分母");
  assert.equal(total.rootNoDelivery, 1);
  assert.equal(total.firstRoundLanded, 2, "L3 与 L4 都是根轮直接收下");
  assert.equal(total.rootWithComparableVerification, 2, "passed / failed 才可比");
  assert.equal(total.rootNoComparableVerification, 2, "没交付/没结果 与 unavailable 都不进分母");
  assert.equal(total.firstPassVerified, 1);
});

test("审查逼出的续修必须有先后：会审的 FIX_FIRST 判决要早于续修派发", () => {
  const runs = runsOf(
    runFact("run_before", { dispatchAt: "2026-11-01T08:00:00.000Z", decision: "rejected", verification: "failed" }),
    runFact("run_before_c", { rootRunId: "run_before", parentRunId: "run_before", parentEdge: "proven", dispatchAt: "2026-11-02T08:00:00.000Z", decision: "accepted" }),
    runFact("run_after", { dispatchAt: "2026-11-05T08:00:00.000Z", decision: "rejected", verification: "failed" }),
    runFact("run_after_c", { rootRunId: "run_after", parentRunId: "run_after", parentEdge: "proven", dispatchAt: "2026-11-06T08:00:00.000Z", decision: "accepted" }),
    runFact("run_late", { dispatchAt: "2026-11-08T08:00:00.000Z", decision: "rejected", verification: "failed" }),
    runFact("run_late_c", { rootRunId: "run_late", parentRunId: "run_late", parentEdge: "proven", dispatchAt: "2026-11-09T08:00:00.000Z", decision: "accepted" }),
  );
  const consults = [
    // 先开会后派发：FIX_FIRST 判决 11-01T12 早于子轮 11-02T08 → 算审查逼出。
    consultOf("c_before", "run_before", [seat("sol", "FIX_FIRST", "2026-11-01T12:00:00.000Z"), seat("kimi", "PASS", "2026-11-01T12:00:00.000Z")]),
    // 先续修后开会：判决 11-07T12 晚于子轮 11-06T08 → 不算。
    consultOf("c_after", "run_after", [seat("sol", "FIX_FIRST", "2026-11-07T12:00:00.000Z"), seat("kimi", "PASS", "2026-11-07T12:00:00.000Z")]),
    // 会开了但席位没有终态时刻（还没判出结论）→ 不算。
    consultOf("c_late", "run_late", [seat("sol", "FIX_FIRST"), seat("kimi", "PASS")]),
  ];
  const { lineages } = buildLineages({ runs, consults });
  const byRoot = Object.fromEntries(lineages.map((l) => [l.rootRunId, l]));
  assert.deepEqual(byRoot.run_before.forcedRounds.map((r) => r.runId), ["run_before_c"]);
  assert.deepEqual(byRoot.run_after.forcedRounds, [], "先续修后开会不算");
  assert.deepEqual(byRoot.run_late.forcedRounds, [], "没有判决时刻不算");
  const summary = summarizeCodeLineages(lineages);
  assert.equal(summary.lanes.sol.total.forcedRounds, 1);
  assert.deepEqual(summary.lanes.sol.total.forcedDistribution, { "0": 2, "1": 1 }, "三条收口谱系里只有一条被逼出续修");
  assert.equal(summary.lanes.sol.total.forcedAverage, 0.33);
});

test("复审分母按被复审的续修轮去重，按做复审的席位车道分开列", () => {
  const runs = runsOf(
    runFact("run_e1", { dispatchAt: "2026-11-01T00:00:00.000Z", decision: "rejected", verification: "failed" }),
    runFact("run_e1c1", { rootRunId: "run_e1", parentRunId: "run_e1", parentEdge: "proven", dispatchAt: "2026-11-02T00:00:00.000Z", decision: "rejected", verification: "failed" }),
    runFact("run_e1c2", { rootRunId: "run_e1", parentRunId: "run_e1c1", parentEdge: "proven", dispatchAt: "2026-11-03T00:00:00.000Z", decision: "accepted" }),
    // Lead 自己加需求的续修（父轮没有被判 FIX_FIRST），也做过复审 → 不进分母。
    runFact("run_l1", { dispatchAt: "2026-11-04T00:00:00.000Z", decision: "rejected", verification: "failed" }),
    runFact("run_l1c", { rootRunId: "run_l1", parentRunId: "run_l1", parentEdge: "proven", dispatchAt: "2026-11-05T00:00:00.000Z", decision: "accepted" }),
  );
  const consults = [
    consultOf("c_root", "run_e1", [seat("sol", "FIX_FIRST", "2026-11-01T12:00:00.000Z")]),
    // 同一车道（sol）对同一轮 run_e1c1 复审两次 → 分母只算一轮；有一次 FIX_FIRST 即算仍判先修。
    consultOf("c_again1", "run_e1c1", [seat("sol", "FIX_FIRST", "2026-11-02T12:00:00.000Z"), seat("kimi", "PASS", "2026-11-02T12:00:00.000Z")]),
    consultOf("c_again1_second", "run_e1c1", [seat("sol", "PASS", "2026-11-02T13:00:00.000Z")]),
    consultOf("c_again2", "run_e1c2", [seat("sol", "PASS", "2026-11-03T12:00:00.000Z")]),
    consultOf("c_lead_only", "run_l1c", [seat("sol", "FIX_FIRST", "2026-11-05T12:00:00.000Z")]),
  ];
  const { lineages } = buildLineages({ runs, consults });
  const byRoot = Object.fromEntries(lineages.map((l) => [l.rootRunId, l]));
  assert.deepEqual(byRoot.run_e1.forcedRounds.map((r) => r.runId), ["run_e1c1", "run_e1c2"]);
  assert.deepEqual(byRoot.run_e1.reReviewedBy, {
    sol: { reviewed: 2, fixFirst: 1 },
    kimi: { reviewed: 1, fixFirst: 0 },
  }, "sol 复审了两轮（对同一轮复审两次只算一轮，其中一次判先修）；kimi 一轮放行");
  assert.deepEqual(byRoot.run_l1.reReviewedBy, {}, "Lead 自己加需求的续修不进复审分母");
  const summary = summarizeCodeLineages(lineages);
  assert.equal(summary.lanes.sol.total.reReviewedBy.sol.reviewed, 2);
  assert.deepEqual(summary.lanes.sol.total.reReviewedBy.kimi, { reviewed: 1, fixFirst: 0 });
});

test("候选·写代码：只认 git 新增（A）的测试文件；修改、删除不算", () => {
  const runs = runsOf(
    // 新增：续修轮 git 新增了 test/added.test.js → 候选。
    runFact("run_add", { dispatchAt: "2026-11-01T00:00:00.000Z", decision: "rejected", verification: "failed", changedFiles: ["src/a.js"] }),
    runFact("run_add_c1", { rootRunId: "run_add", parentRunId: "run_add", parentEdge: "proven", dispatchAt: "2026-11-02T00:00:00.000Z", decision: "rejected", verification: "failed", changedFiles: ["test/added.test.js", "src/a.js"], addedFiles: ["test/added.test.js"] }),
    runFact("run_add_c2", { rootRunId: "run_add", parentRunId: "run_add_c1", parentEdge: "proven", dispatchAt: "2026-11-03T00:00:00.000Z", decision: "accepted", changedFiles: ["test/added.test.js", "src/a.js"], addedFiles: [] }),
    // 修改：清单里带着测试文件，但 git 没有新增（M） → 不进候选。
    runFact("run_mod", { dispatchAt: "2026-11-04T00:00:00.000Z", decision: "rejected", verification: "failed", changedFiles: ["src/a.js"] }),
    runFact("run_mod_c1", { rootRunId: "run_mod", parentRunId: "run_mod", parentEdge: "proven", dispatchAt: "2026-11-05T00:00:00.000Z", decision: "rejected", verification: "failed", changedFiles: ["test/mod.test.js", "src/a.js"], addedFiles: [] }),
    runFact("run_mod_c2", { rootRunId: "run_mod", parentRunId: "run_mod_c1", parentEdge: "proven", dispatchAt: "2026-11-06T00:00:00.000Z", decision: "accepted", changedFiles: ["test/mod.test.js", "src/a.js"], addedFiles: [] }),
    // 删除：清单里带着被删的测试文件，git 只有 D → 不进候选。
    runFact("run_del", { dispatchAt: "2026-11-07T00:00:00.000Z", decision: "rejected", verification: "failed", changedFiles: ["src/a.js"] }),
    runFact("run_del_c1", { rootRunId: "run_del", parentRunId: "run_del", parentEdge: "proven", dispatchAt: "2026-11-08T00:00:00.000Z", decision: "rejected", verification: "failed", changedFiles: ["test/del.test.js"], addedFiles: [] }),
    runFact("run_del_c2", { rootRunId: "run_del", parentRunId: "run_del_c1", parentEdge: "proven", dispatchAt: "2026-11-09T00:00:00.000Z", decision: "accepted", changedFiles: [], addedFiles: [] }),
    // git 读不出（addedFiles=null）：不猜，不进候选。
    runFact("run_nogit", { dispatchAt: "2026-11-10T00:00:00.000Z", decision: "rejected", verification: "failed", changedFiles: ["src/a.js"] }),
    runFact("run_nogit_c1", { rootRunId: "run_nogit", parentRunId: "run_nogit", parentEdge: "proven", dispatchAt: "2026-11-11T00:00:00.000Z", decision: "rejected", verification: "failed", changedFiles: ["test/nogit.test.js"], addedFiles: null }),
    runFact("run_nogit_c2", { rootRunId: "run_nogit", parentRunId: "run_nogit_c1", parentEdge: "proven", dispatchAt: "2026-11-12T00:00:00.000Z", decision: "accepted", changedFiles: [], addedFiles: null }),
    // 额度/停滞排除面。
    runFact("run_cap", { dispatchAt: "2026-11-13T00:00:00.000Z", decision: "rejected", verification: "failed", diagnosis: "provider_capacity", changedFiles: ["src/a.js"] }),
    runFact("run_cap_c1", { rootRunId: "run_cap", parentRunId: "run_cap", parentEdge: "proven", dispatchAt: "2026-11-14T00:00:00.000Z", decision: "rejected", verification: "failed", diagnosis: "provider_capacity", changedFiles: ["test/cap.test.js"], addedFiles: ["test/cap.test.js"] }),
    runFact("run_cap_c2", { rootRunId: "run_cap", parentRunId: "run_cap_c1", parentEdge: "proven", dispatchAt: "2026-11-15T00:00:00.000Z", decision: "accepted", changedFiles: [], addedFiles: [] }),
    runFact("run_stall", { dispatchAt: "2026-11-16T00:00:00.000Z", decision: "rejected", verification: "failed", diagnosis: "unknown", stallFailure: true, changedFiles: ["src/a.js"] }),
    runFact("run_stall_c1", { rootRunId: "run_stall", parentRunId: "run_stall", parentEdge: "proven", dispatchAt: "2026-11-17T00:00:00.000Z", decision: "rejected", verification: "failed", diagnosis: "unknown", stallFailure: true, changedFiles: ["test/stall.test.js"], addedFiles: ["test/stall.test.js"] }),
    runFact("run_stall_c2", { rootRunId: "run_stall", parentRunId: "run_stall_c1", parentEdge: "proven", dispatchAt: "2026-11-18T00:00:00.000Z", decision: "accepted", changedFiles: [], addedFiles: [] }),
  );
  const consults = [
    forcedConsults("run_add", "2026-11-02T00:00:00.000Z"), forcedConsults("run_add_c1", "2026-11-03T00:00:00.000Z"),
    forcedConsults("run_mod", "2026-11-05T00:00:00.000Z"), forcedConsults("run_mod_c1", "2026-11-06T00:00:00.000Z"),
    forcedConsults("run_del", "2026-11-08T00:00:00.000Z"), forcedConsults("run_del_c1", "2026-11-09T00:00:00.000Z"),
    forcedConsults("run_nogit", "2026-11-11T00:00:00.000Z"), forcedConsults("run_nogit_c1", "2026-11-12T00:00:00.000Z"),
    forcedConsults("run_cap", "2026-11-14T00:00:00.000Z"), forcedConsults("run_cap_c1", "2026-11-15T00:00:00.000Z"),
    forcedConsults("run_stall", "2026-11-17T00:00:00.000Z"), forcedConsults("run_stall_c1", "2026-11-18T00:00:00.000Z"),
  ];
  const { lineages } = buildLineages({ runs, consults });
  const byRoot = Object.fromEntries(lineages.map((l) => [l.rootRunId, l]));
  assert.deepEqual(byRoot.run_add.forcedRounds.map((r) => r.newTestFiles), [["test/added.test.js"], []], "只数 git 新增的测试文件");
  assert.deepEqual(byRoot.run_mod.forcedRounds.map((r) => r.newTestFiles), [[], []], "修改不算新增");
  assert.deepEqual(byRoot.run_del.forcedRounds.map((r) => r.newTestFiles), [[], []], "删除不算新增");
  assert.deepEqual(byRoot.run_nogit.forcedRounds.map((r) => r.newTestFiles), [null, null], "git 读不出的轮次留 null");
  assert.deepEqual(byRoot.run_cap.forcedRounds.map((r) => r.infra), [true, true]);
  assert.deepEqual(byRoot.run_stall.forcedRounds.map((r) => r.infra), [true, true], "unknown + 明确停滞证据也算");
  const selection = selectWriteCodeCandidates(lineages);
  assert.deepEqual(selection.candidates, [
    { rootRunId: "run_add", lane: "sol", rounds: 2, newTestFiles: 1 },
  ], "修改/删除/额度/停滞的都不进候选");
  assert.deepEqual(selection.uncomparable, [
    { rootRunId: "run_nogit", lane: "sol", rounds: 2 },
  ], "比较所需 Git 对象读不出的谱系单列'无法比较'，不猜候选资格");
});

test("谱系关系读不全：没有父边证据时不猜父轮，该谱系排除并单列", () => {
  const runs = runsOf(
    runFact("run_r", { dispatchAt: "2026-11-01T00:00:00.000Z", decision: "rejected", verification: "failed" }),
    runFact("run_r_c", { rootRunId: "run_r", parentRunId: null, parentEdge: "unresolved", dispatchAt: "2026-11-02T00:00:00.000Z", decision: "accepted" }),
  );
  const { lineages, relationIncomplete } = buildLineages({ runs, consults: [] });
  assert.equal(relationIncomplete, 1);
  assert.equal(lineages[0].relationIncomplete, true);
  assert.equal(lineages[0].settled, false, "父边读不全的谱系不进统计");
  const summary = summarizeCodeLineages(lineages);
  assert.equal(summary.settledLineages, 0);
  assert.equal(summary.unsettledLineages, 0, "关系读不全与未收口分开计");
});

test("第 260 批: 转录读不全 + 没有父边证据的谱系 → 先计入未收口，再单列关系读不全", () => {
  // 会话绑定行写了半截（transcriptIncomplete）又没有父边证据（parentEdge unresolved）：
  // 以前被关系面直接跳过，两边都不算；现在转录读不全一律先计入未收口，关系面另单列。
  const runs = runsOf(
    runFact("run_half", {
      parentRunId: null,
      parentEdge: "unresolved",
      transcriptIncomplete: true,
      decision: null,
      terminal: true,
    }),
  );
  const { lineages, relationIncomplete, transcriptIncomplete } = buildLineages({ runs, consults: [] });
  assert.equal(relationIncomplete, 1);
  assert.equal(transcriptIncomplete, 1);
  const [lineage] = lineages;
  assert.deepEqual(
    [lineage.relationIncomplete, lineage.transcriptIncomplete, lineage.settled],
    [true, true, false],
    "两个事实同时成立：关系读不全且转录读不全，未收口",
  );
  const summary = summarizeCodeLineages(lineages);
  assert.equal(summary.settledLineages, 0);
  assert.equal(summary.unsettledLineages, 1, "转录读不全先计入未收口（不再两边都不算）");
});

// ── 会审对错代理与两类会审候选 ──

test("会审对错代理：漏判与未被采纳（按席位车道、按每席自己的作答时间）", () => {
  const runs = runsOf(
    // 被审运行已收下，之后确有续修 → 同场放行席漏判。
    runFact("run_miss", { decision: "accepted" }),
    runFact("run_miss_c", { rootRunId: "run_miss", parentRunId: "run_miss", parentEdge: "proven", dispatchAt: "2026-11-03T00:00:00.000Z", decision: null, verification: null, hasDelivery: false, changedFiles: null, state: "pending", terminal: false }),
    // 分歧但没有续修 → 放行席判对；FIX_FIRST 席的交付直接收下 → 未被采纳。
    runFact("run_right", { decision: "accepted" }),
    runFact("run_fix_ok", { decision: "accepted" }),
    // FIX_FIRST 之后有续修 → 被采纳。
    runFact("run_fix_fix", { decision: "accepted" }),
    runFact("run_fix_fix_c", { rootRunId: "run_fix_fix", parentRunId: "run_fix_fix", parentEdge: "proven", dispatchAt: "2026-11-03T00:00:00.000Z", decision: null, verification: null, hasDelivery: false, changedFiles: null, state: "pending", terminal: false }),
    // 两个 FIX_FIRST 席：一位在续修前作答（被采纳）、一位在续修后作答（未被采纳）。
    runFact("run_two_seats", { decision: "accepted" }),
    runFact("run_two_seats_c", { rootRunId: "run_two_seats", parentRunId: "run_two_seats", parentEdge: "proven", dispatchAt: "2026-11-02T00:00:00.000Z", decision: null, verification: null, hasDelivery: false, changedFiles: null, state: "pending", terminal: false }),
    // 方案会审（被审运行不是交付运行）：不进代理。
    runFact("run_plan", { deliveryRun: false, decision: null }),
  );
  const consults = [
    consultOf("c_miss", "run_miss", [seat("sol", "PASS", "2026-11-02T00:00:00.000Z"), seat("kimi", "FIX_FIRST", "2026-11-02T00:00:00.000Z")]),
    consultOf("c_right", "run_right", [seat("sol", "PASS_WITH_NOTES", "2026-11-02T00:00:00.000Z"), seat("kimi", "FIX_FIRST", "2026-11-02T00:00:00.000Z")]),
    consultOf("c_fix_ok", "run_fix_ok", [seat("sol", "FIX_FIRST", "2026-11-02T00:00:00.000Z"), seat("kimi", "PASS", "2026-11-02T00:00:00.000Z")]),
    consultOf("c_fix_fix", "run_fix_fix", [seat("sol", "FIX_FIRST", "2026-11-02T00:00:00.000Z"), seat("kimi", "PASS", "2026-11-02T00:00:00.000Z")]),
    // sol 10-31 作答（早于 11-02 续修）→ 采纳；kimi 11-03 作答（晚于续修）→ 未被采纳。
    consultOf("c_two_seats", "run_two_seats", [seat("sol", "FIX_FIRST", "2026-10-31T00:00:00.000Z"), seat("kimi", "FIX_FIRST", "2026-11-03T00:00:00.000Z")]),
    consultOf("c_plan", "run_plan", [seat("sol", "PASS", "2026-11-02T00:00:00.000Z"), seat("kimi", "FIX_FIRST", "2026-11-02T00:00:00.000Z")]),
  ];
  const proxies = aggregateReviewProxies({ consults, runs });
  assert.deepEqual(proxies.sol, {
    splitLenientSeats: 2, missedFixFirst: 1, fixFirstAcceptedSeats: 3, fixFirstNotAdopted: 1,
  }, "sol 放行席在 c_miss / c_right；FIX_FIRST 收下三次里只有 c_fix_ok 无续修（c_two_seats 早于续修 → 采纳）");
  assert.deepEqual(proxies.kimi, {
    splitLenientSeats: 2, missedFixFirst: 1, fixFirstAcceptedSeats: 3, fixFirstNotAdopted: 2,
  }, "kimi 放行席在 c_fix_ok / c_fix_fix；FIX_FIRST：c_right、c_two_seats 在续修后作答 → 未被采纳");
  assert.equal(proxies.sol.splitLenientSeats + proxies.kimi.splitLenientSeats, 4, "c_plan 是方案会审，不进计数");
  // 被审运行转录读不出（facts 缺席）的会审也不猜；被退回的 FIX_FIRST 席不进"未被采纳"分母。
  const extra = aggregateReviewProxies({
    consults: [
      consultOf("c_gone", "run_gone", [seat("sol", "PASS", "2026-11-02T00:00:00.000Z"), seat("kimi", "FIX_FIRST", "2026-11-02T00:00:00.000Z")]),
      consultOf("c_rej", "run_rej", [seat("sol", "FIX_FIRST", "2026-11-02T00:00:00.000Z"), seat("kimi", "PASS", "2026-11-02T00:00:00.000Z")]),
    ],
    runs: runsOf(runFact("run_rej", { decision: "rejected", verification: "failed" })),
  });
  assert.deepEqual(extra, { kimi: { splitLenientSeats: 1, missedFixFirst: 0, fixFirstAcceptedSeats: 0, fixFirstNotAdopted: 0 } },
    "c_gone 的被审运行读不出 → 整场不计；c_rej 的 FIX_FIRST 席没有被收下 → 不进分母；kimi 的放行席照常进漏判分母");
});

test("会审对错代理也看先后：先续修后开会不算漏判，晚于判决的续修才算采纳", () => {
  const runs = runsOf(
    runFact("run_late_review", { decision: "accepted" }),
    runFact("run_late_review_c", { rootRunId: "run_late_review", parentRunId: "run_late_review", parentEdge: "proven", dispatchAt: "2026-11-01T10:00:00.000Z", decision: null, verification: null, hasDelivery: false, changedFiles: null, state: "pending", terminal: false }),
    runFact("run_no_time", { decision: "accepted" }),
    runFact("run_no_time_c", { rootRunId: "run_no_time", parentRunId: "run_no_time", parentEdge: "proven", dispatchAt: "2026-11-03T10:00:00.000Z", decision: null, verification: null, hasDelivery: false, changedFiles: null, state: "pending", terminal: false }),
  );
  const consults = [
    consultOf("c_late", "run_late_review", [seat("sol", "FIX_FIRST", "2026-11-02T10:00:00.000Z"), seat("kimi", "PASS", "2026-11-02T10:00:00.000Z")]),
    consultOf("c_no_time", "run_no_time", [seat("sol", "FIX_FIRST"), seat("kimi", "PASS")]),
  ];
  const proxies = aggregateReviewProxies({ consults, runs });
  assert.deepEqual(proxies.sol, {
    splitLenientSeats: 0, missedFixFirst: 0, fixFirstAcceptedSeats: 1, fixFirstNotAdopted: 1,
  }, "先续修后开会：放行席漏判不成立；FIX_FIRST 席已收下但没有晚于自己判决的续修 → 未被采纳");
  assert.deepEqual(proxies.kimi, {
    splitLenientSeats: 2, missedFixFirst: 0, fixFirstAcceptedSeats: 0, fixFirstNotAdopted: 0,
  }, "kimi 两条放行席都进分母；顺序未知的那场不进采纳计数");
  // 父边没证明的续修声明指向被审运行 → 续修关系不明，代理与候选都不猜。
  const ambiguousRuns = runsOf(
    runFact("run_amb", { decision: "accepted" }),
    runFact("run_amb_claimed", { rootRunId: "run_amb", parentEdge: "unresolved", claimedParentRunId: "run_amb", dispatchAt: "2026-11-02T00:00:00.000Z", decision: null, verification: null, hasDelivery: false, changedFiles: null, state: "pending", terminal: false }),
  );
  const ambiguousConsults = [
    consultOf("c_amb", "run_amb", [seat("sol", "FIX_FIRST", "2026-11-01T00:00:00.000Z"), seat("kimi", "PASS", "2026-11-01T00:00:00.000Z")]),
  ];
  assert.deepEqual(aggregateReviewProxies({ consults: ambiguousConsults, runs: ambiguousRuns }), {},
    "续修关系不明 → 两个代理都不猜");
  assert.deepEqual(selectFirstFixCandidates({ consults: ambiguousConsults, runs: ambiguousRuns }), [],
    "续修关系不明 → 先修候选不猜");
});

test("候选·会审先修：同场有放行也有 FIX_FIRST、之后确有续修，且判决早于续修派发", () => {
  const runs = runsOf(
    runFact("run_s1", { dispatchAt: "2026-11-01T00:00:00.000Z", decision: "rejected", verification: "failed" }),
    runFact("run_s1c", { rootRunId: "run_s1", parentRunId: "run_s1", parentEdge: "proven", dispatchAt: "2026-11-02T00:00:00.000Z", decision: "accepted" }),
    runFact("run_s2", { decision: "accepted" }),
    runFact("run_s3", { dispatchAt: "2026-11-05T00:00:00.000Z", decision: "rejected", verification: "failed" }),
    runFact("run_s3c", { rootRunId: "run_s3", parentRunId: "run_s3", parentEdge: "proven", dispatchAt: "2026-11-06T00:00:00.000Z", decision: "accepted" }),
  );
  const consults = [
    consultOf("c_first", "run_s1", [seat("sol", "FIX_FIRST", "2026-11-01T12:00:00.000Z"), seat("kimi", "PASS", "2026-11-01T12:00:00.000Z")]),
    consultOf("c_nocont", "run_s2", [seat("sol", "FIX_FIRST", "2026-11-02T00:00:00.000Z"), seat("kimi", "PASS_WITH_NOTES", "2026-11-02T00:00:00.000Z")]),
    consultOf("c_late", "run_s3", [seat("sol", "FIX_FIRST", "2026-11-07T00:00:00.000Z"), seat("kimi", "PASS", "2026-11-07T00:00:00.000Z")]),
  ];
  const candidates = selectFirstFixCandidates({ consults, runs });
  assert.deepEqual(candidates, [{
    consultId: "c_first",
    reviewedRunId: "run_s1",
    seats: [{ lane: "sol", q1: "FIX_FIRST" }, { lane: "kimi", q1: "PASS" }],
  }], "没有续修、先续修后开会、各席同判的都不算");
});

test("候选·会审放行：各席都是 PASS/PASS_WITH_NOTES、被审交付已收下、收下距今 ≥14 天", () => {
  const nowMs = Date.parse("2026-11-20T00:00:00.000Z");
  const runs = runsOf(
    runFact("run_old", { decision: "accepted", decisionTs: "2026-11-01T00:00:00.000Z" }),
    runFact("run_new", { decision: "accepted", decisionTs: "2026-11-10T00:00:00.000Z" }),
    runFact("run_rej", { decision: "rejected", decisionTs: "2026-10-01T00:00:00.000Z", verification: "failed" }),
    runFact("run_unknown", { decision: "accepted", decisionTs: "2026-10-01T00:00:00.000Z" }),
  );
  const consults = [
    consultOf("c_old", "run_old", [seat("sol", "PASS", "2026-10-31T00:00:00.000Z"), seat("kimi", "PASS_WITH_NOTES", "2026-10-31T00:00:00.000Z")]),
    consultOf("c_new", "run_new", [seat("sol", "PASS", "2026-11-09T00:00:00.000Z"), seat("kimi", "PASS_WITH_NOTES", "2026-11-09T00:00:00.000Z")]),
    consultOf("c_rej", "run_rej", [seat("sol", "PASS", "2026-09-30T00:00:00.000Z")]),
    consultOf("c_unknown", "run_unknown", [seat("sol", "PASS", "2026-09-30T00:00:00.000Z"), seat("kimi", null, "2026-09-30T00:00:00.000Z")]),
    consultOf("c_fix", "run_old", [seat("sol", "FIX_FIRST", "2026-10-31T00:00:00.000Z")]),
  ];
  const candidates = selectPassCandidates({ consults, runs, nowMs });
  assert.deepEqual(candidates, [{
    consultId: "c_old",
    reviewedRunId: "run_old",
    acceptedAt: "2026-11-01T00:00:00.000Z",
    seats: [{ lane: "sol", q1: "PASS" }, { lane: "kimi", q1: "PASS_WITH_NOTES" }],
  }], "未满 14 天、被退回、有席读不出结论、有 FIX_FIRST 的都不算");
});

// ── 收集：转录读取（谱系根、父边、交付裁决、收口状态、诊断、git 新增） ──

function deliveryStartedLine(runId, agentId, ts, extra = {}) {
  return envelope(runId, agentId, "run.started", ts, {
    delivery: { mode: "branch", baseCommit: BASE_COMMIT },
    ...extra,
  });
}

function deliveryRef(runId, status, changedFiles, commit = DELIVERY_COMMIT) {
  return {
    runId,
    baseCommit: BASE_COMMIT,
    deliveryCommit: commit,
    changedFiles: [...changedFiles],
    verification: { status, ...(status === "pending" ? {} : { verifiedCommit: commit }) },
  };
}

/** 一条交付的完整事实链（打包 → 验证 → 收下/退回）。 */
function deliveryLines(runId, agentId, ts, {
  changedFiles = ["src/a.js"], verdict = "accepted", commit = DELIVERY_COMMIT,
} = {}) {
  const lines = [
    envelope(runId, agentId, "run.delivery_created", ts, { delivery: deliveryRef(runId, "pending", changedFiles, commit) }),
  ];
  if (verdict === "rejected") {
    lines.push(envelope(runId, agentId, "run.delivery_verification_failed", ts, { delivery: deliveryRef(runId, "failed", changedFiles, commit) }));
    lines.push(envelope(runId, agentId, "run.delivery_rejected", ts, {
      delivery: { ...deliveryRef(runId, "failed", changedFiles, commit), acceptance: { status: "rejected" } },
    }));
  } else {
    lines.push(envelope(runId, agentId, "run.delivery_verification_passed", ts, { delivery: deliveryRef(runId, "passed", changedFiles, commit) }));
    lines.push(envelope(runId, agentId, "run.delivery_accepted", ts, {
      delivery: { ...deliveryRef(runId, "passed", changedFiles, commit), acceptance: { status: "accepted" } },
    }));
  }
  return lines;
}

function sessionReuseLine(runId, agentId, ts, rootRunId, turn) {
  return envelope(runId, agentId, "run.session_reuse", ts, { mode: "run_lineage", turn, rootRunId });
}

function submittedLine(runId, agentId, ts, { parentRunId, rootRunId }) {
  return envelope(runId, agentId, "run.background_submitted", ts, {
    background: true, continuation: true, parentRunId, rootRunId, deliveryRequested: true,
  });
}

const stateLine = (runId, agentId, ts, from, to, reason) => envelope(runId, agentId, "run.state_change", ts, { from, to, reason });

test("collectRunFacts：谱系根/父边走现有读法，收口看每轮终态，含只有 submitted 的子轮", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-facts-"));
  try {
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    const t1 = "2026-11-01T08:00:00.000Z";
    const t2 = "2026-11-02T08:00:00.000Z";
    const t3 = "2026-11-03T08:00:00.000Z";
    const t4 = "2026-11-04T08:00:00.000Z";
    const t5 = "2026-11-05T08:00:00.000Z";
    const rootCommit = "c".repeat(40);
    writeFileSync(join(runDir, "run_ct_root.jsonl"), [
      deliveryStartedLine("run_ct_root", "sol", t1, { cwd: "C:/lane-stats-fixture" }),
      sessionReuseLine("run_ct_root", "sol", t1, "run_ct_root", "first"),
      // 根这一轮是被额度打断的（诊断类别 provider_capacity）——候选清单的排除面。
      envelope("run_ct_root", "sol", "run.error", t1, { phase: "wait", error: "429 too many requests" }),
      stateLine("run_ct_root", "sol", t1, "running", "failed", "backend_error"),
      ...deliveryLines("run_ct_root", "sol", t1, { changedFiles: ["src/x.js"], verdict: "rejected", commit: rootCommit }),
    ].join("\n") + "\n");
    writeFileSync(join(runDir, "run_ct_child.jsonl"), [
      submittedLine("run_ct_child", "sol", t2, { parentRunId: "run_ct_root", rootRunId: "run_ct_root" }),
      stateLine("run_ct_child", "sol", t2, null, "pending", "background_spawned"),
      sessionReuseLine("run_ct_child", "sol", t2, "run_ct_root", "resume"),
      deliveryStartedLine("run_ct_child", "sol", t2, { laneId: "sol", cwd: "C:/lane-stats-fixture" }),
      ...deliveryLines("run_ct_child", "sol", t2, { changedFiles: ["test/after.test.js", "src/x.js"], verdict: "accepted", commit: DELIVERY_COMMIT }),
      stateLine("run_ct_child", "sol", t2, "running", "completed", "finished"),
    ].join("\n") + "\n");
    // 只有 run.background_submitted + pending，还没 run.started：已派发未结束。
    writeFileSync(join(runDir, "run_ct_sub.jsonl"), [
      submittedLine("run_ct_sub", "sol", t3, { parentRunId: "run_ct_child", rootRunId: "run_ct_root" }),
      stateLine("run_ct_sub", "sol", t3, null, "pending", "background_spawned"),
      sessionReuseLine("run_ct_sub", "sol", t3, "run_ct_root", "resume"),
    ].join("\n") + "\n");
    // 非交付运行（会审席）不进谱系事实面。
    writeFileSync(join(runDir, "run_ct_seat.jsonl"), [
      startedLine("run_ct_seat", "kimi", t1, { roleId: "auditor" }),
      readOnlyLine("run_ct_seat", "kimi", t1),
      replyLine("run_ct_seat", "kimi", t1, "PASS"),
    ].join("\n") + "\n");
    // 父边事实不是本转录第一条（追加的续修事实）→ 父边读不出，不猜父轮。
    writeFileSync(join(runDir, "run_ct_badedge.jsonl"), [
      deliveryStartedLine("run_ct_badedge", "sol", t4),
      submittedLine("run_ct_badedge", "sol", t4, { parentRunId: "run_ct_root", rootRunId: "run_ct_root" }),
      sessionReuseLine("run_ct_badedge", "sol", t4, "run_ct_root", "resume"),
      ...deliveryLines("run_ct_badedge", "sol", t4, { changedFiles: ["test/bad.test.js"], verdict: "accepted" }),
      stateLine("run_ct_badedge", "sol", t4, "running", "completed", "finished"),
    ].join("\n") + "\n");
    // 两条续修父边事实（歧义）→ 现有父边读法拒绝，同样不猜父轮。
    writeFileSync(join(runDir, "run_ct_twice.jsonl"), [
      submittedLine("run_ct_twice", "sol", t4, { parentRunId: "run_ct_root", rootRunId: "run_ct_root" }),
      stateLine("run_ct_twice", "sol", t4, null, "pending", "background_spawned"),
      sessionReuseLine("run_ct_twice", "sol", t4, "run_ct_root", "resume"),
      submittedLine("run_ct_twice", "sol", t4, { parentRunId: "run_ct_child", rootRunId: "run_ct_root" }),
    ].join("\n") + "\n");
    // 停滞到点但 serve 不应答 → 诊断类别 unknown，但证据里有明确的停滞收口事实。
    writeFileSync(join(runDir, "run_st_root.jsonl"), [
      deliveryStartedLine("run_st_root", "sol", t5),
      sessionReuseLine("run_st_root", "sol", t5, "run_st_root", "first"),
      envelope("run_st_root", "sol", "run.error", t5, {
        phase: "wait",
        error: "turn stalled (no progress): silent stretch 90000 ms; serve attestation: unavailable",
      }),
      stateLine("run_st_root", "sol", t5, "running", "failed", "backend_error"),
      ...deliveryLines("run_st_root", "sol", t5, { changedFiles: ["src/st.js"], verdict: "rejected" }),
    ].join("\n") + "\n");
    const t6 = "2026-11-06T08:00:00.000Z";
    writeFileSync(join(runDir, "run_st_child.jsonl"), [
      submittedLine("run_st_child", "sol", t6, { parentRunId: "run_st_root", rootRunId: "run_st_root" }),
      stateLine("run_st_child", "sol", t6, null, "pending", "background_spawned"),
      sessionReuseLine("run_st_child", "sol", t6, "run_st_root", "resume"),
      deliveryStartedLine("run_st_child", "sol", t6),
      ...deliveryLines("run_st_child", "sol", t6, { changedFiles: ["test/st.test.js"], verdict: "accepted" }),
      stateLine("run_st_child", "sol", t6, "running", "completed", "finished"),
    ].join("\n") + "\n");
    // 坏转录：只有半行、读不出任何事件，如实计数。
    writeFileSync(join(runDir, "run_ct_broken.jsonl"), "{corrupt line\n");

    const diffCalls = [];
    const diffAddedFilesFn = async ({ fromCommit, toCommit }) => {
      diffCalls.push({ fromCommit, toCommit });
      return fromCommit === rootCommit && toCommit === DELIVERY_COMMIT ? ["test/after.test.js", "src/x.js"] : null;
    };
    const { runs, unreadable } = await collectRunFacts({ runDir, diffAddedFilesFn });
    assert.equal(unreadable, 1, "连事件都读不出的转录计一次不可读");
    assert.deepEqual(Object.keys(runs).sort(), [
      "run_ct_badedge", "run_ct_child", "run_ct_root", "run_ct_sub", "run_ct_twice", "run_st_child", "run_st_root",
    ], "非交付运行不收");
    assert.equal(runs.run_ct_root.parentEdge, "root");
    assert.equal(runs.run_ct_root.rootRunId, "run_ct_root");
    assert.equal(runs.run_ct_root.lane, "sol");
    assert.equal(runs.run_ct_root.decision, "rejected");
    assert.equal(runs.run_ct_root.verification, "failed");
    assert.equal(runs.run_ct_root.hasDelivery, true);
    assert.equal(runs.run_ct_root.deliveryCommit, rootCommit);
    assert.equal(runs.run_ct_root.terminal, true);
    assert.equal(runs.run_ct_root.diagnosis, "provider_capacity", "父运行诊断类别来自 diagnoseFailure");
    assert.equal(runs.run_ct_root.stallFailure, false);
    assert.equal(runs.run_ct_child.parentEdge, "proven");
    assert.equal(runs.run_ct_child.parentRunId, "run_ct_root");
    assert.equal(runs.run_ct_child.rootRunId, "run_ct_root");
    assert.equal(runs.run_ct_child.dispatchAt, t2, "派发时刻取 run.background_submitted 的 ts");
    assert.equal(runs.run_ct_child.decision, "accepted");
    assert.equal(runs.run_ct_child.terminal, true);
    assert.deepEqual(runs.run_ct_child.changedFiles, ["test/after.test.js", "src/x.js"]);
    assert.deepEqual(runs.run_ct_child.addedFiles, ["test/after.test.js", "src/x.js"], "git 新增清单由注入的 diff 读法给出");
    assert.equal(runs.run_ct_sub.parentEdge, "proven", "父边读得出（子轮自己写的事实齐全）");
    assert.equal(runs.run_ct_sub.terminal, false, "只有 submitted + pending → 未结束");
    assert.equal(runs.run_ct_sub.hasDelivery, false);
    assert.equal(runs.run_ct_badedge.parentEdge, "unresolved", "续修事实不是第一条 → 父边没有证据");
    assert.equal(runs.run_ct_badedge.claimedParentRunId, "run_ct_root", "子轮自己声明的父运行只当关系不明标记");
    assert.equal(runs.run_ct_badedge.rootRunId, "run_ct_root", "根仍从子轮自己的谱系事实读");
    assert.equal(runs.run_ct_twice.parentEdge, "unresolved", "两条续修父边事实（歧义）→ 现有读法拒绝");
    assert.equal(runs.run_ct_twice.claimedParentRunId, null, "歧义事实连声明都不取");
    assert.equal(runs.run_st_root.diagnosis, "unknown");
    assert.equal(runs.run_st_root.stallFailure, true, "unknown 但有明确停滞收口证据");
    assert.equal(runs.run_ct_child.transcriptIncomplete, false);
    assert.ok(diffCalls.some((c) => c.fromCommit === rootCommit && c.toCommit === DELIVERY_COMMIT), "父轮 → 子轮交付提交的 git 差异被调用");

    // 时间窗按根运行的派发时刻判，不按本轮或父轮的：第三轮的父轮在 t2，根在 t1。
    const thirdCommit = "d".repeat(40);
    writeFileSync(join(runDir, "run_ct_third.jsonl"), [
      submittedLine("run_ct_third", "sol", t6, { parentRunId: "run_ct_child", rootRunId: "run_ct_root" }),
      sessionReuseLine("run_ct_third", "sol", t6, "run_ct_root", "resume"),
      deliveryStartedLine("run_ct_third", "sol", t6, { cwd: "C:/lane-stats-fixture" }),
      ...deliveryLines("run_ct_third", "sol", t6, { verdict: "accepted", commit: thirdCommit }),
    ].join("\n") + "\n");
    const compared = async (inWindowFn) => {
      diffCalls.length = 0;
      const { runs: facts } = await collectRunFacts({ runDir, diffAddedFilesFn, inWindowFn });
      return { facts, pairs: new Set(diffCalls.map((c) => `${c.fromCommit[0]}${c.toCommit[0]}`)) };
    };
    const outside = await compared((at) => at !== t1);
    assert.deepEqual(outside.pairs, new Set(), "根在窗外：整条谱系一次都不比对");
    assert.deepEqual(outside.facts.run_ct_child, { ...runs.run_ct_child, addedFiles: null }, "其余事实照收");
    const inside = await compared((at) => at === t1);
    assert.deepEqual(inside.pairs, new Set(["cb", "bd"]), "根在窗内：两轮续修都比对");
    assert.deepEqual(inside.facts.run_ct_child, runs.run_ct_child);

    const { lineages, relationIncomplete } = buildLineages({ runs, consults: [] });
    assert.equal(relationIncomplete, 1, "坏父边那条谱系单列");
    const byRoot = Object.fromEntries(lineages.map((l) => [l.rootRunId, l]));
    assert.equal(byRoot.run_ct_root.relationIncomplete, true);
    assert.equal(byRoot.run_ct_root.settled, false);
    assert.equal(byRoot.run_ct_root.rounds.length, 5, "根 + 两个子轮 + 两条父边读不出的子轮都在成员里");
    assert.deepEqual(byRoot.run_ct_root.rounds.map((r) => r.runId), ["run_ct_root", "run_ct_child", "run_ct_sub", "run_ct_badedge", "run_ct_twice"], "按派发时刻排（同一时刻按 runId）");
    assert.equal(byRoot.run_st_root.relationIncomplete, false);
    assert.equal(byRoot.run_st_root.transcriptIncomplete, false);
    assert.equal(byRoot.run_st_root.settled, true);
    assert.equal(byRoot.run_st_root.accepted, true);
    const summary = summarizeCodeLineages(lineages);
    assert.equal(summary.settledLineages, 1, "只有停滞那条收口且关系完整");
    assert.equal(summary.unsettledLineages, 0);
  } finally { cleanupDir(dir); }
});

test("坏子轮（末尾半行）不从谱系消失：读到多少用多少，标转录读不全并算未收口", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-partial-"));
  try {
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    const t1 = "2026-11-01T08:00:00.000Z";
    const t2 = "2026-11-02T08:00:00.000Z";
    writeFileSync(join(runDir, "run_pr_root.jsonl"), [
      deliveryStartedLine("run_pr_root", "sol", t1),
      sessionReuseLine("run_pr_root", "sol", t1, "run_pr_root", "first"),
      ...deliveryLines("run_pr_root", "sol", t1, { changedFiles: ["src/x.js"], verdict: "rejected" }),
      stateLine("run_pr_root", "sol", t1, "running", "completed", "finished"),
    ].join("\n") + "\n");
    // 子轮：派发、父边、会话证据都写完了，最后一行 JSON 没写完（半行、无换行）。
    const partialChild = [
      submittedLine("run_pr_child", "sol", t2, { parentRunId: "run_pr_root", rootRunId: "run_pr_root" }),
      stateLine("run_pr_child", "sol", t2, null, "pending", "background_spawned"),
      sessionReuseLine("run_pr_child", "sol", t2, "run_pr_root", "resume"),
      deliveryStartedLine("run_pr_child", "sol", t2),
    ].join("\n") + "\n" + '{"ts":"2026-11-02T09:00:00.000Z","runId":"run_pr_child","type":"run.ev';
    writeFileSync(join(runDir, "run_pr_child.jsonl"), partialChild);

    const { runs, unreadable } = await collectRunFacts({ runDir });
    assert.equal(unreadable, 0, "读得出事件的转录不算不可读");
    assert.ok(runs.run_pr_child, "子轮不能从谱系消失");
    assert.equal(runs.run_pr_child.transcriptIncomplete, true);
    assert.equal(runs.run_pr_child.parentEdge, "proven", "前面的派发/父边/会话证据够证明成员身份");
    assert.equal(runs.run_pr_child.terminal, false);

    const { lineages, transcriptIncomplete } = buildLineages({ runs, consults: [] });
    assert.equal(transcriptIncomplete, 1);
    const [lineage] = lineages;
    assert.equal(lineage.rootRunId, "run_pr_root");
    assert.equal(lineage.rounds.length, 2, "根轮裁决不能顶成最后一轮");
    assert.equal(lineage.transcriptIncomplete, true);
    assert.equal(lineage.settled, false, "转录读不全的谱系按未收口处理");
    const summary = summarizeCodeLineages(lineages);
    assert.equal(summary.settledLineages, 0);
    assert.equal(summary.unsettledLineages, 1, "转录读不全的谱系计入未收口总数（另在跳过面单列）");
  } finally { cleanupDir(dir); }
});

test("续修新增测试文件用父/子交付提交的 git 差异（A 才算，M/D 不算）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-git-"));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync("git", args, {
      cwd: repo, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 60000,
    }).toString("utf8").trim();
    git("init", "-q");
    git("config", "user.email", "lane-stats@example.invalid");
    git("config", "user.name", "lane stats");
    // 本机配置与判定无关：转义与非 ASCII 路径、rename 检测都开着，命令自己的
    // -c core.quotePath=false / --no-renames / -z 必须覆盖它们。
    git("config", "core.quotePath", "true");
    git("config", "diff.renames", "true");
    git("commit", "-q", "--allow-empty", "-m", "base");
    const baseCommit = git("rev-parse", "HEAD");
    mkdirSync(join(repo, "test"), { recursive: true });
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "test", "existing.test.js"), "old\n");
    writeFileSync(join(repo, "test", "modified.test.js"), "before\n");
    writeFileSync(join(repo, "src", "x.js"), "before\n");
    git("add", "-A");
    git("commit", "-q", "-m", "parent delivery");
    const parentCommit = git("rev-parse", "HEAD");
    // 子轮：新增一个测试、修改一个测试/业务文件、删除一个测试。
    writeFileSync(join(repo, "test", "new.test.js"), "new\n");
    writeFileSync(join(repo, "test", "modified.test.js"), "after\n");
    writeFileSync(join(repo, "src", "x.js"), "after\n");
    git("rm", "-q", "test/existing.test.js");
    git("add", "-A");
    git("commit", "-q", "-m", "child delivery");
    const childCommit = git("rev-parse", "HEAD");

    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    const t1 = "2026-11-01T08:00:00.000Z";
    const t2 = "2026-11-02T08:00:00.000Z";
    const consultAt = "2026-11-01T12:00:00.000Z";
    writeFileSync(join(runDir, "run_git_root.jsonl"), [
      deliveryStartedLine("run_git_root", "sol", t1, { cwd: repo, worktreePath: repo }),
      sessionReuseLine("run_git_root", "sol", t1, "run_git_root", "first"),
      ...deliveryLines("run_git_root", "sol", t1, {
        changedFiles: ["test/existing.test.js", "test/modified.test.js", "src/x.js"],
        verdict: "rejected",
        commit: parentCommit,
      }),
      stateLine("run_git_root", "sol", t1, "running", "completed", "finished"),
    ].join("\n") + "\n");
    writeFileSync(join(runDir, "run_git_child.jsonl"), [
      submittedLine("run_git_child", "sol", t2, { parentRunId: "run_git_root", rootRunId: "run_git_root" }),
      stateLine("run_git_child", "sol", t2, null, "pending", "background_spawned"),
      sessionReuseLine("run_git_child", "sol", t2, "run_git_root", "resume"),
      deliveryStartedLine("run_git_child", "sol", t2, { cwd: repo, worktreePath: repo }),
      ...deliveryLines("run_git_child", "sol", t2, {
        changedFiles: ["test/new.test.js", "test/modified.test.js", "src/x.js", "test/existing.test.js"],
        verdict: "accepted",
        commit: childCommit,
      }),
      stateLine("run_git_child", "sol", t2, "running", "completed", "finished"),
    ].join("\n") + "\n");

    const { runs, unreadable } = await collectRunFacts({ runDir });
    assert.equal(unreadable, 0);
    assert.deepEqual(runs.run_git_child.addedFiles, ["test/new.test.js"],
      "git diff A 只给新增：修改 M 与被删除的 D 不在结果里");
    const consults = [
      consultOf("c_git", "run_git_root", [seat("sol", "FIX_FIRST", consultAt), seat("kimi", "PASS", consultAt)]),
    ];
    const { lineages } = buildLineages({ runs, consults });
    const [lineage] = lineages;
    assert.deepEqual(lineage.forcedRounds.map((r) => r.newTestFiles), [["test/new.test.js"]]);
    const selection = selectWriteCodeCandidates(lineages);
    assert.deepEqual(selection.candidates, [], "只逼出一轮续修，不够两轮门槛");
    assert.deepEqual(selection.uncomparable, []);
    void baseCommit;
  } finally { cleanupDir(dir); }
});

// 一个 git 检查夹具的公共脚手架（临时仓库 + 两条交付转录）。
function makeGitFixtureRepo(dir) {
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync("git", args, {
    cwd: repo, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 60000,
  }).toString("utf8").trim();
  git("init", "-q");
  git("config", "user.email", "lane-stats@example.invalid");
  git("config", "user.name", "lane stats");
  // 本机配置与判定无关：转义、rename 检测都开着，命令自己的参数必须覆盖它们。
  // （个别用例另外把 diff.renameLimit 设成 1，钉住精确改名配对不受本机上限影响。）
  git("config", "core.quotePath", "true");
  git("config", "diff.renames", "true");
  // 提交后的后台维护会在 objects/ 里短暂留锁文件，搅乱对象清单的前后比对。
  git("config", "maintenance.auto", "false");
  git("commit", "-q", "--allow-empty", "-m", "base");
  return { repo, git };
}

/** 仓库对象库里的文件清单（统计命令不许改动任何仓库）。 */
function listObjectFiles(repo) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path); else out.push(path);
    }
  };
  walk(join(repo, ".git", "objects"));
  return out.sort();
}

function writeGitLineageTranscripts(runDir, { repo, rootRunId, childRunId, parentCommit, childCommit, dispatchAt, cwd = repo }) {
  const t1 = "2026-11-01T08:00:00.000Z";
  const t2 = dispatchAt ?? "2026-11-02T08:00:00.000Z";
  writeFileSync(join(runDir, `${rootRunId}.jsonl`), [
    deliveryStartedLine(rootRunId, "sol", t1, { cwd, worktreePath: cwd }),
    sessionReuseLine(rootRunId, "sol", t1, rootRunId, "first"),
    ...deliveryLines(rootRunId, "sol", t1, { changedFiles: ["src/root.js"], verdict: "rejected", commit: parentCommit }),
    stateLine(rootRunId, "sol", t1, "running", "completed", "finished"),
  ].join("\n") + "\n");
  writeFileSync(join(runDir, `${childRunId}.jsonl`), [
    submittedLine(childRunId, "sol", t2, { parentRunId: rootRunId, rootRunId }),
    stateLine(childRunId, "sol", t2, null, "pending", "background_spawned"),
    sessionReuseLine(childRunId, "sol", t2, rootRunId, "resume"),
    deliveryStartedLine(childRunId, "sol", t2, { cwd, worktreePath: cwd }),
    ...deliveryLines(childRunId, "sol", t2, { changedFiles: ["src/child.js"], verdict: "accepted", commit: childCommit }),
    stateLine(childRunId, "sol", t2, "running", "completed", "finished"),
  ].join("\n") + "\n");
}

test("新增测试文件判定与本机 git 配置无关：非 ASCII 路径照收、纯改名不算新增", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-git-unicode-"));
  try {
    const { repo, git } = makeGitFixtureRepo(dir);
    mkdirSync(join(repo, "test"), { recursive: true });
    writeFileSync(join(repo, "test", "旧名.test.js"), "same content\n");
    writeFileSync(join(repo, "test", "keep.test.js"), "keep\n");
    writeFileSync(join(repo, "src-root.js"), "root\n");
    git("add", "-A");
    git("commit", "-q", "-m", "parent delivery");
    const parentCommit = git("rev-parse", "HEAD");
    // 纯改名（内容不动）+ 真正新增一个非 ASCII 路径的测试文件。
    git("mv", "test/旧名.test.js", "test/新名.test.js");
    writeFileSync(join(repo, "test", "新增.test.js"), "new content\n");
    writeFileSync(join(repo, "src-child.js"), "child\n");
    git("add", "-A");
    git("commit", "-q", "-m", "child delivery");
    const childCommit = git("rev-parse", "HEAD");

    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    writeGitLineageTranscripts(runDir, {
      repo, rootRunId: "run_uni_root", childRunId: "run_uni_child", parentCommit, childCommit,
    });
    const objectsBefore = listObjectFiles(repo);
    const { runs, unreadable } = await collectRunFacts({ runDir });
    assert.equal(unreadable, 0);
    assert.deepEqual(runs.run_uni_child.addedFiles, ["src-child.js", "test/新增.test.js"],
      "非 ASCII 路径原样返回（不转义）；纯改名的新路径按内容相同不算新增");
    assert.equal(runs.run_uni_child.addedFiles.includes("test/新名.test.js"), false, "纯改名的新路径不是新增");
    assert.deepEqual(listObjectFiles(repo), objectsBefore, "统计命令不改动仓库对象库（不按需取对象）");
    const consults = [
      consultOf("c_uni", "run_uni_root", [seat("sol", "FIX_FIRST", "2026-11-01T12:00:00.000Z"), seat("kimi", "PASS", "2026-11-01T12:00:00.000Z")]),
    ];
    const { lineages } = buildLineages({ runs, consults });
    assert.deepEqual(lineages[0].forcedRounds.map((r) => r.newTestFiles), [["test/新增.test.js"]]);
  } finally { cleanupDir(dir); }
});

test("第 260 批: 同一轮改名 + 新增一个内容相同的测试 → 改名不算新增，新增的照算", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-git-rename-add-"));
  try {
    const { repo, git } = makeGitFixtureRepo(dir);
    mkdirSync(join(repo, "test"), { recursive: true });
    writeFileSync(join(repo, "test", "aaa-old.test.js"), "same content\n");
    writeFileSync(join(repo, "src-root.js"), "root\n");
    git("add", "-A");
    git("commit", "-q", "-m", "parent delivery");
    const parentCommit = git("rev-parse", "HEAD");
    // 子轮：把旧测试改名（内容不动），同时新增一个与旧测试内容完全相同的新测试。
    // 两条新路径的 blob 都与被删的旧路径相同——旧实现按 blob 集合排除，删掉的
    // 旧路径会把两条都抵消（新增的测试数不出来）。
    git("mv", "test/aaa-old.test.js", "test/bbb-renamed.test.js");
    writeFileSync(join(repo, "test", "zzz-new.test.js"), "same content\n");
    writeFileSync(join(repo, "src-child.js"), "child\n");
    git("add", "-A");
    git("commit", "-q", "-m", "child delivery");
    const childCommit = git("rev-parse", "HEAD");
    // 本机 rename 上限压到 1：只认内容完全相同的改名走 git 的精确配对，不受它影响。
    git("config", "diff.renameLimit", "1");

    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    writeGitLineageTranscripts(runDir, {
      repo, rootRunId: "run_ra_root", childRunId: "run_ra_child", parentCommit, childCommit,
    });
    const { runs } = await collectRunFacts({ runDir });
    assert.deepEqual(runs.run_ra_child.addedFiles, ["src-child.js", "test/zzz-new.test.js"],
      "git 的逐条状态：改名（R）不算新增，新增（A）照算——旧 blob 只抵消改名那一条");
    assert.deepEqual(runs.run_ra_child.addedFiles.includes("test/bbb-renamed.test.js"), false,
      "改名后的新路径不是新增");
    const consults = [
      consultOf("c_ra", "run_ra_root", [seat("sol", "FIX_FIRST", "2026-11-01T12:00:00.000Z"), seat("kimi", "PASS", "2026-11-01T12:00:00.000Z")]),
    ];
    const { lineages } = buildLineages({ runs, consults });
    assert.deepEqual(lineages[0].forcedRounds.map((r) => r.newTestFiles), [["test/zzz-new.test.js"]],
      "续修新增测试文件不因同轮改名被抵消");
  } finally { cleanupDir(dir); }
});

test("第 260 批续修 1: 只认内容完全相同的改名——删旧测试 + 加一个开头相同的新测试算新增", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-git-similar-"));
  try {
    const { repo, git } = makeGitFixtureRepo(dir);
    mkdirSync(join(repo, "test"), { recursive: true });
    // 旧测试：开头 import 相同，正文不同——默认相似度改名会把这一对判成 R0xx。
    writeFileSync(join(repo, "test", "aaa-original.test.js"),
      "import { test } from 'node:test';\ntest('one', () => {});\n");
    writeFileSync(join(repo, "src-root.js"), "root\n");
    git("add", "-A");
    git("commit", "-q", "-m", "parent delivery");
    const parentCommit = git("rev-parse", "HEAD");
    git("rm", "-q", "test/aaa-original.test.js");
    mkdirSync(join(repo, "test"), { recursive: true });
    writeFileSync(join(repo, "test", "bbb-replacement.test.js"),
      "import { test } from 'node:test';\ntest('two', () => {});\n");
    writeFileSync(join(repo, "src-child.js"), "child\n");
    git("add", "-A");
    git("commit", "-q", "-m", "child delivery");
    const childCommit = git("rev-parse", "HEAD");

    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    writeGitLineageTranscripts(runDir, {
      repo, rootRunId: "run_sim_root", childRunId: "run_sim_child", parentCommit, childCommit,
    });
    const { runs } = await collectRunFacts({ runDir });
    assert.deepEqual(runs.run_sim_child.addedFiles,
      ["src-child.js", "test/bbb-replacement.test.js"],
      "开头相同但内容不同的新测试是 A（新增），不是改名");
    const consults = [
      consultOf("c_sim", "run_sim_root", [seat("sol", "FIX_FIRST", "2026-11-01T12:00:00.000Z"), seat("kimi", "PASS", "2026-11-01T12:00:00.000Z")]),
    ];
    const { lineages } = buildLineages({ runs, consults });
    assert.deepEqual(lineages[0].forcedRounds.map((r) => r.newTestFiles), [["test/bbb-replacement.test.js"]],
      "相似改名不算少算一条新增测试");
  } finally { cleanupDir(dir); }
});

test("三种取法都读不出：不报错、不取对象，候选单列'无法比较'", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-git-missing-"));
  try {
    const { repo } = makeGitFixtureRepo(dir);
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    // 交付提交是仓库里不存在的对象（模拟部分克隆缺对象）：git 读不出，不报错。
    const fakeParent = "e".repeat(40);
    const fakeChild = "f".repeat(40);
    const t1 = "2026-11-01T08:00:00.000Z";
    const t2 = "2026-11-02T08:00:00.000Z";
    const t3 = "2026-11-03T08:00:00.000Z";
    writeFileSync(join(runDir, "run_miss_root.jsonl"), [
      deliveryStartedLine("run_miss_root", "sol", t1, { cwd: repo, worktreePath: repo }),
      sessionReuseLine("run_miss_root", "sol", t1, "run_miss_root", "first"),
      ...deliveryLines("run_miss_root", "sol", t1, { changedFiles: ["src/a.js"], verdict: "rejected", commit: fakeParent }),
      stateLine("run_miss_root", "sol", t1, "running", "completed", "finished"),
    ].join("\n") + "\n");
    writeFileSync(join(runDir, "run_miss_c1.jsonl"), [
      submittedLine("run_miss_c1", "sol", t2, { parentRunId: "run_miss_root", rootRunId: "run_miss_root" }),
      stateLine("run_miss_c1", "sol", t2, null, "pending", "background_spawned"),
      sessionReuseLine("run_miss_c1", "sol", t2, "run_miss_root", "resume"),
      deliveryStartedLine("run_miss_c1", "sol", t2, { cwd: repo, worktreePath: repo }),
      ...deliveryLines("run_miss_c1", "sol", t2, { changedFiles: ["test/a.test.js", "src/a.js"], verdict: "rejected", commit: fakeChild }),
      stateLine("run_miss_c1", "sol", t2, "running", "completed", "finished"),
    ].join("\n") + "\n");
    writeFileSync(join(runDir, "run_miss_c2.jsonl"), [
      submittedLine("run_miss_c2", "sol", t3, { parentRunId: "run_miss_c1", rootRunId: "run_miss_root" }),
      stateLine("run_miss_c2", "sol", t3, null, "pending", "background_spawned"),
      sessionReuseLine("run_miss_c2", "sol", t3, "run_miss_root", "resume"),
      deliveryStartedLine("run_miss_c2", "sol", t3, { cwd: repo, worktreePath: repo }),
      ...deliveryLines("run_miss_c2", "sol", t3, { changedFiles: ["test/b.test.js", "src/a.js"], verdict: "accepted", commit: fakeChild }),
      stateLine("run_miss_c2", "sol", t3, "running", "completed", "finished"),
    ].join("\n") + "\n");
    const objectsBefore = listObjectFiles(repo);
    const { runs, unreadable } = await collectRunFacts({ runDir }); // 不抛错
    assert.equal(unreadable, 0);
    assert.equal(runs.run_miss_c1.addedFiles, null, "对象缺失 → 无法比较，不猜");
    assert.equal(runs.run_miss_c2.addedFiles, null);
    assert.deepEqual(listObjectFiles(repo), objectsBefore, "对象缺失时也不按需取对象");
    const consults = [
      consultOf("c_miss_root", "run_miss_root", [seat("sol", "FIX_FIRST", "2026-11-01T12:00:00.000Z"), seat("kimi", "PASS", "2026-11-01T12:00:00.000Z")]),
      consultOf("c_miss_c1", "run_miss_c1", [seat("sol", "FIX_FIRST", "2026-11-02T12:00:00.000Z"), seat("kimi", "PASS", "2026-11-02T12:00:00.000Z")]),
    ];
    const { lineages } = buildLineages({ runs, consults });
    assert.deepEqual(lineages[0].forcedRounds.map((r) => r.newTestFiles), [null, null]);
    const selection = selectWriteCodeCandidates(lineages);
    assert.deepEqual(selection.candidates, [], "比较不成立就不报候选");
    assert.deepEqual(selection.uncomparable, [
      { rootRunId: "run_miss_root", lane: "sol", rounds: 2 },
    ], "单列'无法比较'");
  } finally { cleanupDir(dir); }
});

// ── 第 268 批：交付提交的两处难处（工作树被回收删掉 / 分支进了回收存档） ──

/** tmpdir 下取法 c 临时裸仓库前缀的目录（整个收集共用一个，收集结束必须删）。 */
function bundleTempLeftovers() {
  return readdirSync(tmpdir()).filter((name) => name.startsWith(BUNDLE_TEMP_PREFIX));
}

/**
 * 夹具：父、子两个交付提交只活在回收存档的 bundle 里——先各挂一条 wao/* 分支提交一次，
 * 打进 `<dir>/runs-archive/<月>/worktree-reclaim-<repo>-<时刻>/branches.bundle`（worktree reclaim
 * 的真实形状），再删分支、清 reflog 并 gc，让对象从源仓库消失。
 * heads: 1 = bundle 里只有父轮那个 head（取法 c 只认 head 列出的提交）。
 * split: 两个 head 分在两个月份的两个 bundle 里（父轮与子轮不同批次被回收）。
 */
function archiveDeliveryPair(dir, { heads = 2, split = false } = {}) {
  const { repo, git } = makeGitFixtureRepo(dir);
  const mainBranch = git("rev-parse", "--abbrev-ref", "HEAD");
  git("checkout", "-q", "-b", "wao/run_b268_parent");
  mkdirSync(join(repo, "test"), { recursive: true });
  writeFileSync(join(repo, "src-parent.js"), "parent\n");
  writeFileSync(join(repo, "test", "parent.test.js"), "parent\n");
  git("add", "-A");
  git("commit", "-q", "-m", "parent delivery");
  const parentCommit = git("rev-parse", "HEAD");
  git("checkout", "-q", "-b", "wao/run_b268_child");
  writeFileSync(join(repo, "src-child.js"), "child\n");
  writeFileSync(join(repo, "test", "after.test.js"), "after\n");
  git("add", "-A");
  git("commit", "-q", "-m", "child delivery");
  const childCommit = git("rev-parse", "HEAD");
  const bundleOf = (month, name, refs) => {
    const archiveDir = join(dir, "runs-archive", month, name);
    mkdirSync(archiveDir, { recursive: true });
    const bundle = join(archiveDir, "branches.bundle");
    git("bundle", "create", bundle, ...refs);
    return bundle;
  };
  const childRefs = heads === 2 ? ["refs/heads/wao/run_b268_child"] : [];
  if (split) {
    bundleOf("2026-11", "worktree-reclaim-x-1", ["refs/heads/wao/run_b268_parent"]);
    bundleOf("2026-12", "worktree-reclaim-x-2", childRefs);
  } else {
    bundleOf("2026-12", "worktree-reclaim-x-1", ["refs/heads/wao/run_b268_parent", ...childRefs]);
  }
  git("checkout", "-q", mainBranch);
  git("branch", "-D", "wao/run_b268_parent", "wao/run_b268_child");
  git("-c", "gc.reflogExpire=now", "reflog", "expire", "--all");
  git("gc", "--prune=now");
  const reachable = (commit) => {
    try {
      git("cat-file", "-e", commit);
      return true;
    } catch {
      return false;
    }
  };
  return { repo, parentCommit, childCommit, reachable };
}

test("第 268 批 取法 b：工作树目录已被回收删掉、交付提交还在仓库里 → 从最近的现存上级目录读", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-ancestor-"));
  try {
    const { repo, git } = makeGitFixtureRepo(dir);
    mkdirSync(join(repo, "test"), { recursive: true });
    writeFileSync(join(repo, "src-parent.js"), "parent\n");
    git("add", "-A");
    git("commit", "-q", "-m", "parent delivery");
    const parentCommit = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "src-child.js"), "child\n");
    writeFileSync(join(repo, "test", "after.test.js"), "after\n");
    git("add", "-A");
    git("commit", "-q", "-m", "child delivery");
    const childCommit = git("rev-parse", "HEAD");
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    // 记下的工作树 / cwd 已随回收被删掉；它的上级目录（仓库根）还在盘上。
    const gone = join(repo, "wao-worktree-gone");
    writeGitLineageTranscripts(runDir, {
      repo, cwd: gone, rootRunId: "run_anc_root", childRunId: "run_anc_child", parentCommit, childCommit,
    });
    const { runs } = await collectRunFacts({ runDir });
    assert.deepEqual(runs.run_anc_child.addedFiles, ["src-child.js", "test/after.test.js"],
      "取法 b：最近的现存上级目录里解析出仓库，照常按 A 取新增文件");
  } finally { cleanupDir(dir); }
});

test("第 268 批 取法 b：最近的现存上级目录是仓库里的子目录，diff.relative=true 也不丢新增", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-relative-"));
  try {
    const { repo, git } = makeGitFixtureRepo(dir);
    mkdirSync(join(repo, "test"), { recursive: true });
    writeFileSync(join(repo, "src-parent.js"), "parent\n");
    git("add", "-A");
    git("commit", "-q", "-m", "parent delivery");
    const parentCommit = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "src-child.js"), "child\n");
    writeFileSync(join(repo, "test", "after.test.js"), "after\n");
    git("add", "-A");
    git("commit", "-q", "-m", "child delivery");
    const childCommit = git("rev-parse", "HEAD");
    // 本机配置开着 diff.relative：从子目录跑 diff 时，目录外的改动会被整段排除，输出
    // 干净的"空清单"（不报错）——不钉 --no-relative 就会把这条谱系算成新增 0 个测试。
    git("config", "diff.relative", "true");
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    // 记下的工作树已随回收删掉；最近的现存上级目录是仓库里的子目录（工作树根）。
    const gone = join(repo, ".wao-worktrees", "run_b268_gone");
    mkdirSync(join(repo, ".wao-worktrees"), { recursive: true });
    writeGitLineageTranscripts(runDir, {
      repo, cwd: gone, rootRunId: "run_rel_root", childRunId: "run_rel_child", parentCommit, childCommit,
    });
    const { runs } = await collectRunFacts({ runDir });
    assert.deepEqual(runs.run_rel_child.addedFiles, ["src-child.js", "test/after.test.js"],
      "取法 b 在子目录里读：--no-relative 让新增清单不随 diff.relative 变成空");
  } finally { cleanupDir(dir); }
});

test("第 268 批 取法 c：对象与工作树都不在了、交付提交只在回收存档的 bundle 里 → 临时裸仓库取", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-archive-"));
  try {
    const fixture = archiveDeliveryPair(dir);
    assert.equal(fixture.reachable(fixture.parentCommit), false, "父交付提交已从源仓库对象库消失");
    assert.equal(fixture.reachable(fixture.childCommit), false, "子交付提交已从源仓库对象库消失（否则取法 a/b 就够）");
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    writeGitLineageTranscripts(runDir, {
      repo: fixture.repo, cwd: join(fixture.repo, "wao-worktree-gone"),
      rootRunId: "run_bun_root", childRunId: "run_bun_child",
      parentCommit: fixture.parentCommit, childCommit: fixture.childCommit,
    });
    const leftoversBefore = bundleTempLeftovers();
    const { runs } = await collectRunFacts({ runDir });
    assert.deepEqual(runs.run_bun_child.addedFiles, ["src-child.js", "test/after.test.js"],
      "取法 c：两端都作为 head 在 bundle 里 → 临时裸仓库 fetch 后取 A");
    assert.deepEqual(bundleTempLeftovers(), leftoversBefore, "临时裸仓库用完已删（tmpdir 下没有残留）");
  } finally { cleanupDir(dir); }
});

test("第 268 批 取法 c：两端在两个批次的 bundle 里 → 各从对应 bundle fetch 这两个 head", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-archive-split-"));
  try {
    const fixture = archiveDeliveryPair(dir, { split: true });
    assert.equal(fixture.reachable(fixture.parentCommit), false, "父交付提交只在 2026-11 那个 bundle 里");
    assert.equal(fixture.reachable(fixture.childCommit), false, "子交付提交只在 2026-12 那个 bundle 里");
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    writeGitLineageTranscripts(runDir, {
      repo: fixture.repo, cwd: join(fixture.repo, "wao-worktree-gone"),
      rootRunId: "run_split_root", childRunId: "run_split_child",
      parentCommit: fixture.parentCommit, childCommit: fixture.childCommit,
    });
    const leftoversBefore = bundleTempLeftovers();
    const { runs } = await collectRunFacts({ runDir });
    assert.deepEqual(runs.run_split_child.addedFiles, ["src-child.js", "test/after.test.js"],
      "两端各在自己的 bundle：按提交找到对应 bundle 后分别 fetch");
    assert.deepEqual(bundleTempLeftovers(), leftoversBefore, "临时裸仓库用完已删（tmpdir 下没有残留）");
  } finally { cleanupDir(dir); }
});

/**
 * 夹具：两条谱系、四个交付提交只挂在同一个 bundle 的四个 head 上，源仓库里对象已清掉。
 * 第一次比较 fetch 的 head 带不进第二次比较要用的提交——钉"每张 bundle 一次 fetch 时
 * 要把它的 head 一次取完"。
 */
function archiveTwoPairsToOneBundle(dir) {
  const { repo, git } = makeGitFixtureRepo(dir);
  const mainBranch = git("rev-parse", "--abbrev-ref", "HEAD");
  const build = (suffix) => {
    git("checkout", "-q", mainBranch);
    git("checkout", "-q", "-b", `wao/run_b268_${suffix}_root`);
    writeFileSync(join(repo, `${suffix}-root.js`), "root\n");
    git("add", "-A");
    git("commit", "-q", "-m", `${suffix} root delivery`);
    const rootCommit = git("rev-parse", "HEAD");
    git("checkout", "-q", "-b", `wao/run_b268_${suffix}_child`);
    mkdirSync(join(repo, "test"), { recursive: true }); // 切回基线时 git 会删掉空目录
    writeFileSync(join(repo, "test", `${suffix}.test.js`), `${suffix}\n`);
    git("add", "-A");
    git("commit", "-q", "-m", `${suffix} child delivery`);
    return { rootCommit, childCommit: git("rev-parse", "HEAD") };
  };
  const first = build("one");
  const second = build("two");
  const archiveDir = join(dir, "runs-archive", "2026-12", "worktree-reclaim-x-1");
  mkdirSync(archiveDir, { recursive: true });
  const branches = ["one_root", "one_child", "two_root", "two_child"].map((name) => `refs/heads/wao/run_b268_${name}`);
  git("bundle", "create", join(archiveDir, "branches.bundle"), ...branches);
  git("checkout", "-q", mainBranch);
  git("branch", "-D", ...branches.map((ref) => ref.replace(/^refs\/heads\//, "")));
  git("-c", "gc.reflogExpire=now", "reflog", "expire", "--all");
  git("gc", "--prune=now");
  const reachable = (commit) => {
    try {
      git("cat-file", "-e", commit);
      return true;
    } catch {
      return false;
    }
  };
  return { repo, first, second, reachable };
}

test("第 268 批 取法 c：两条谱系共用一张 bundle 的不同 head，一次 fetch 后两条都读得出", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-archive-shared-"));
  try {
    const fixture = archiveTwoPairsToOneBundle(dir);
    assert.equal(fixture.reachable(fixture.first.childCommit), false, "第一条谱系的提交只在 bundle 里");
    assert.equal(fixture.reachable(fixture.second.childCommit), false, "第二条谱系的提交也只在同一张 bundle 里");
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    const gone = join(fixture.repo, "wao-worktree-gone");
    for (const [n, pair] of [[1, fixture.first], [2, fixture.second]]) {
      writeGitLineageTranscripts(runDir, {
        repo: fixture.repo, cwd: gone, rootRunId: `run_shared${n}_root`, childRunId: `run_shared${n}_child`,
        parentCommit: pair.rootCommit, childCommit: pair.childCommit,
      });
    }
    const leftoversBefore = bundleTempLeftovers();
    const { runs } = await collectRunFacts({ runDir });
    assert.deepEqual(runs.run_shared1_child.addedFiles, ["test/one.test.js"], "第一条谱系从这张 bundle 读出");
    assert.deepEqual(runs.run_shared2_child.addedFiles, ["test/two.test.js"],
      "第二次比较用的是另一对 head：首次 fetch 必须已把整张 bundle 的 head 取完");
    assert.deepEqual(bundleTempLeftovers(), leftoversBefore, "临时裸仓库用完已删（tmpdir 下没有残留）");
  } finally { cleanupDir(dir); }
});

test("第 268 批 取法 c：只有一端在 bundle 里 → 仍记 null（不猜、不留临时仓库）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-archive-half-"));
  try {
    const fixture = archiveDeliveryPair(dir, { heads: 1 });
    assert.equal(fixture.reachable(fixture.childCommit), false, "子交付提交在源仓库与 bundle 里都不存在");
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    writeGitLineageTranscripts(runDir, {
      repo: fixture.repo, cwd: join(fixture.repo, "wao-worktree-gone"),
      rootRunId: "run_half_root", childRunId: "run_half_child",
      parentCommit: fixture.parentCommit, childCommit: fixture.childCommit,
    });
    const leftoversBefore = bundleTempLeftovers();
    const { runs } = await collectRunFacts({ runDir });
    assert.equal(runs.run_half_child.addedFiles, null, "只有一端是 head → 读不出，记 null 不猜");
    assert.deepEqual(bundleTempLeftovers(), leftoversBefore, "读不出时也不建/不留临时裸仓库");
  } finally { cleanupDir(dir); }
});

test("第 268 批：回收存档的 head 索引只在真有缺对象时才建，一次收集最多建一次", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-index-"));
  try {
    const { repo, git } = makeGitFixtureRepo(dir);
    mkdirSync(join(repo, "test"), { recursive: true });
    writeFileSync(join(repo, "src-parent.js"), "parent\n");
    git("add", "-A");
    git("commit", "-q", "-m", "parent delivery");
    const parentCommit = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "test", "after.test.js"), "after\n");
    git("add", "-A");
    git("commit", "-q", "-m", "child delivery");
    const childCommit = git("rev-parse", "HEAD");
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    writeGitLineageTranscripts(runDir, {
      repo, rootRunId: "run_idx_root", childRunId: "run_idx_child", parentCommit, childCommit,
    });
    const calls = [];
    const bundleIndexFn = (runDirArg) => {
      calls.push(runDirArg);
      return new Map();
    };
    const leftoversBefore = bundleTempLeftovers();
    const readable = await collectRunFacts({ runDir, bundleIndexFn });
    assert.deepEqual(readable.runs.run_idx_child.addedFiles, ["test/after.test.js"], "对象齐全：取法 a 就读出");
    assert.deepEqual(calls, [], "取法 a 读得出时不建回收存档索引");
    assert.deepEqual(bundleTempLeftovers(), leftoversBefore, "取法 a 读得出时不建临时裸仓库");
    // 同一份收集里两条缺对象的续修链：索引只建一次（第二次缺对象复用同一份索引）；
    // 两端都找不到 bundle head 时不建临时裸仓库。
    for (const n of [1, 2]) {
      writeGitLineageTranscripts(runDir, {
        repo, rootRunId: `run_idx_miss${n}_root`, childRunId: `run_idx_miss${n}_child`,
        parentCommit: String(n).repeat(40), childCommit: String(n + 5).repeat(40),
      });
    }
    calls.length = 0;
    const withMissing = await collectRunFacts({ runDir, bundleIndexFn });
    assert.equal(withMissing.runs.run_idx_miss1_child.addedFiles, null);
    assert.equal(withMissing.runs.run_idx_miss2_child.addedFiles, null);
    assert.deepEqual(calls, [runDir], "真有缺对象时才建，一次收集最多一次");
    assert.deepEqual(bundleTempLeftovers(), leftoversBefore, "没有 bundle 可读时不建临时裸仓库");
  } finally { cleanupDir(dir); }
});

test("第 268 批：整个收集共用一个临时裸仓库，同一张 bundle 只 fetch 一次", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-session-"));
  try {
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    // 两条互不相干的谱系，四个交付提交都只在同一张 bundle 里，且分属不同 head：第二次
    // 比较要用的提交不能靠第一次 fetch 的那两个 head 带进来。
    const commits = { a1: "1".repeat(40), b1: "2".repeat(40), a2: "3".repeat(40), b2: "4".repeat(40) };
    const refs = {
      a1: "refs/heads/wao/run_b268_a1", b1: "refs/heads/wao/run_b268_b1",
      a2: "refs/heads/wao/run_b268_a2", b2: "refs/heads/wao/run_b268_b2",
    };
    const bundle = join(dir, "runs-archive", "2026-12", "worktree-reclaim-x-1", "branches.bundle");
    for (const [n, ids] of [[1, ["a1", "b1"]], [2, ["a2", "b2"]]]) {
      writeGitLineageTranscripts(runDir, {
        repo: dir, cwd: join(dir, `gone-worktree-${n}`),
        rootRunId: `run_ses${n}_root`, childRunId: `run_ses${n}_child`,
        parentCommit: commits[ids[0]], childCommit: commits[ids[1]],
      });
    }
    const initCalls = [];
    const fetchCalls = [];
    const diffCalls = [];
    const bundleIndexFn = () => new Map(
      Object.entries(commits).map(([key, commit]) => [commit, { bundle, ref: refs[key] }]),
    );
    const bundleGitFn = ({ cwd, args }) => {
      if (args[0] === "init") initCalls.push(cwd);
      else if (args[0] === "fetch") fetchCalls.push({ cwd, args });
      return "";
    };
    // 候选目录（a/b 两种取法）一律读不出；只有临时裸仓库里的 diff 读得出。
    const diffAddedFilesFn = ({ cwd }) => {
      diffCalls.push(cwd);
      return cwd.includes(BUNDLE_TEMP_PREFIX) ? ["test/after.test.js"] : null;
    };
    const leftoversBefore = bundleTempLeftovers();
    const { runs } = await collectRunFacts({ runDir, diffAddedFilesFn, bundleIndexFn, bundleGitFn });
    assert.deepEqual(runs.run_ses1_child.addedFiles, ["test/after.test.js"], "第一条谱系走取法 c");
    assert.deepEqual(runs.run_ses2_child.addedFiles, ["test/after.test.js"], "第二条谱系复用同一个临时仓库");
    assert.equal(initCalls.length, 1, "一次收集只建一个临时裸仓库");
    assert.equal(fetchCalls.length, 1, "同一张 bundle 只 fetch 一次");
    // 固定形状的通配 refspec：参数长度不随 head 数变长（这里四个 head，参数仍是 5 个），
    // 取到的 ref 落在按 bundle 命名的命名空间里；--no-auto-maintenance 不触发自动整理。
    assert.equal(fetchCalls[0].args.length, 5, "fetch 参数个数固定，不随 head 数变长");
    assert.deepEqual(fetchCalls[0].args.slice(0, 3),
      ["fetch", "--no-tags", "--no-auto-maintenance"], "不触发自动整理");
    assert.equal(fetchCalls[0].args[3], bundle);
    assert.match(fetchCalls[0].args[4], /^\+refs\/\*:refs\/wao-bundle\/\d+\/\*$/, "带目标的通配 refspec");
    assert.deepEqual(fetchCalls.every((call) => call.cwd === initCalls[0]), true, "fetch 都在同一个临时仓库里");
    assert.equal(diffCalls.includes(initCalls[0]), true, "取法 c 的 diff 也在这个临时仓库里做");
    assert.deepEqual(bundleTempLeftovers(), leftoversBefore, "收集结束后临时裸仓库已删（tmpdir 下没有残留）");
  } finally { cleanupDir(dir); }
});

test("第 268 批：某张 bundle 首次 fetch 抛错时不记'已取过'，下一条谱系会重试同一张 bundle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-retry-"));
  try {
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    // 两条谱系、四个交付提交同挂一张 bundle 的四个 head（与上一个用例同一形状）。
    const commits = { a1: "5".repeat(40), b1: "6".repeat(40), a2: "7".repeat(40), b2: "8".repeat(40) };
    const refs = {
      a1: "refs/heads/wao/run_b268_r1", b1: "refs/heads/wao/run_b268_r2",
      a2: "refs/heads/wao/run_b268_r3", b2: "refs/heads/wao/run_b268_r4",
    };
    const bundle = join(dir, "runs-archive", "2026-12", "worktree-reclaim-x-1", "branches.bundle");
    for (const [n, ids] of [[1, ["a1", "b1"]], [2, ["a2", "b2"]]]) {
      writeGitLineageTranscripts(runDir, {
        repo: dir, cwd: join(dir, `gone-worktree-${n}`),
        rootRunId: `run_retry${n}_root`, childRunId: `run_retry${n}_child`,
        parentCommit: commits[ids[0]], childCommit: commits[ids[1]],
      });
    }
    const fetchAttempts = [];
    let fetchedOnce = false;
    const bundleIndexFn = () => new Map(
      Object.entries(commits).map(([key, commit]) => [commit, { bundle, ref: refs[key] }]),
    );
    const bundleGitFn = ({ args }) => {
      if (args[0] !== "fetch") return "";
      fetchAttempts.push(args);
      if (fetchAttempts.length === 1) throw new Error("bundle fetch failed once"); // 模拟超时/文件被占
      fetchedOnce = true;
      return "";
    };
    // 没有一次成功的 fetch 就什么也读不出——重试被跳过时第二条谱系也拿不到结果。
    const diffAddedFilesFn = ({ cwd }) => (
      cwd.includes(BUNDLE_TEMP_PREFIX) && fetchedOnce ? ["test/after.test.js"] : null
    );
    const leftoversBefore = bundleTempLeftovers();
    const { runs } = await collectRunFacts({ runDir, diffAddedFilesFn, bundleIndexFn, bundleGitFn });
    const results = [runs.run_retry1_child.addedFiles, runs.run_retry2_child.addedFiles];
    assert.equal(results.filter((result) => result === null).length, 1,
      "第一次 fetch 失败的那条谱系记 null（不猜）");
    assert.deepEqual(results.filter(Array.isArray), [["test/after.test.js"]],
      "第二条谱系重试同一张 bundle 后读得出");
    assert.equal(fetchAttempts.length, 2, "同一张 bundle fetch 两次：失败一次、重试一次");
    assert.deepEqual(fetchAttempts[0].slice(3), fetchAttempts[1].slice(3),
      "重试沿用同一张 bundle 与同一个命名空间");
    assert.deepEqual(bundleTempLeftovers(), leftoversBefore, "收集结束后临时裸仓库已删（tmpdir 下没有残留）");
  } finally { cleanupDir(dir); }
});

test("第 268 批 取法 c 不受 GIT_DIR 影响：定位变量不把 init/fetch 引到别的仓库", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-gitdir-"));
  try {
    const fixture = archiveDeliveryPair(dir);
    // 另一个仓库：环境里的 GIT_DIR 指向它。定位变量没被去掉时，取法 c 的 init/fetch 会
    // 写进它（对象与 FETCH_HEAD 都会变），而临时裸仓库反而空着。
    mkdirSync(join(dir, "victim"));
    const victim = makeGitFixtureRepo(join(dir, "victim"));
    const victimGitDir = join(victim.repo, ".git");
    const objectsBefore = listObjectFiles(victim.repo);
    const fetchHeadBefore = existsSync(join(victimGitDir, "FETCH_HEAD"));
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    writeGitLineageTranscripts(runDir, {
      repo: fixture.repo, cwd: join(fixture.repo, "wao-worktree-gone"),
      rootRunId: "run_gd_root", childRunId: "run_gd_child",
      parentCommit: fixture.parentCommit, childCommit: fixture.childCommit,
    });
    const leftoversBefore = bundleTempLeftovers();
    const previousGitDir = process.env.GIT_DIR;
    // GIT_DIR 只在这条用例里设；finally 一定恢复（其它用例与子进程都继承 process.env）。
    process.env.GIT_DIR = victimGitDir;
    try {
      const { runs } = await collectRunFacts({ runDir });
      assert.deepEqual(runs.run_gd_child.addedFiles, ["src-child.js", "test/after.test.js"],
        "取法 c 照常读得出：git -C 用的是临时裸仓库，不是 GIT_DIR 指的仓库");
    } finally {
      if (previousGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previousGitDir;
    }
    assert.deepEqual(listObjectFiles(victim.repo), objectsBefore, "GIT_DIR 指向的仓库对象一处没变");
    assert.equal(existsSync(join(victimGitDir, "FETCH_HEAD")), fetchHeadBefore,
      "也没在那里写 FETCH_HEAD");
    assert.deepEqual(bundleTempLeftovers(), leftoversBefore, "临时裸仓库用完已删（tmpdir 下没有残留）");
  } finally { cleanupDir(dir); }
});

test("collectRunFacts：明确声明没有可跑的验证（unavailable）且被收下 → 有交付但无可比验证", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-unavailable-"));
  try {
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    const t = "2026-11-02T08:00:00.000Z";
    const files = ["src/a.js"];
    const declared = { commands: [], unavailableReason: "no runnable verification declared" };
    const pendingRef = { ...deliveryRef("run_unv", "pending", files), verification: declared };
    const outcomeRef = { ...deliveryRef("run_unv", "unavailable", files), verification: { status: "unavailable", ...declared } };
    writeFileSync(join(runDir, "run_unv.jsonl"), [
      deliveryStartedLine("run_unv", "sol", t),
      sessionReuseLine("run_unv", "sol", t, "run_unv", "first"),
      envelope("run_unv", "sol", "run.delivery_created", t, { delivery: pendingRef }),
      envelope("run_unv", "sol", "run.delivery_verification_unavailable", t, { delivery: outcomeRef }),
      envelope("run_unv", "sol", "run.delivery_accepted", t, { delivery: { ...outcomeRef, acceptance: { status: "accepted" } } }),
      stateLine("run_unv", "sol", t, "running", "completed", "finished"),
    ].join("\n") + "\n");
    const { runs } = await collectRunFacts({ runDir });
    assert.equal(runs.run_unv.hasDelivery, true);
    assert.equal(runs.run_unv.verification, "unavailable", "明确声明没有可跑的验证");
    assert.equal(runs.run_unv.decision, "accepted");
    const { lineages } = buildLineages({ runs, consults: [] });
    const [lineage] = lineages;
    assert.equal(lineage.settled, true);
    assert.equal(lineage.rootHasComparableVerification, false, "unavailable 不可比");
    assert.equal(lineage.firstPassVerified, false);
    const total = summarizeCodeLineages(lineages).lanes.sol.total;
    assert.equal(total.rootWithDelivery, 1);
    assert.equal(total.firstRoundLanded, 1, "根轮直接收下仍然算一次落地");
    assert.equal(total.rootWithComparableVerification, 0, "不进首轮验证分母");
    assert.equal(total.rootNoComparableVerification, 1);
  } finally { cleanupDir(dir); }
});

test("collectRunFacts：空目录与没有交付记录的运行不炸、不猜", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-empty-"));
  try {
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    assert.deepEqual(await collectRunFacts({ runDir }), { runs: {}, unreadable: 0 });
    // 交付运行打包失败（没有 delivery_created）→ 无裁决、无改动文件，链未收口。
    writeFileSync(join(runDir, "run_nodel.jsonl"), [
      deliveryStartedLine("run_nodel", "sol", "2026-11-02T08:00:00.000Z"),
      sessionReuseLine("run_nodel", "sol", "2026-11-02T08:00:00.000Z", "run_nodel", "first"),
      envelope("run_nodel", "sol", "run.delivery_failed", "2026-11-02T08:05:00.000Z", { deliveryCode: "empty_diff" }),
      stateLine("run_nodel", "sol", "2026-11-02T08:05:00.000Z", "running", "failed", "delivery_failed"),
    ].join("\n") + "\n");
    const { runs } = await collectRunFacts({ runDir });
    assert.equal(runs.run_nodel.hasDelivery, false);
    assert.equal(runs.run_nodel.decision, null);
    assert.equal(runs.run_nodel.changedFiles, null);
    assert.equal(runs.run_nodel.verification, null);
    assert.equal(runs.run_nodel.deliveryCommit, null);
    const { lineages } = buildLineages({ runs, consults: [] });
    assert.equal(lineages[0].settled, false);
    assert.equal(summarizeCodeLineages(lineages).settledLineages, 0);
  } finally { cleanupDir(dir); }
});

test("第 331b 批：worker 提问轮单列 leadQuestionRounds——不算失败轮、不算审查逼出的续修轮，落地分母不变", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-wq-"));
  try {
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    writeJsonl(runDir, "run_wq_root", [
      deliveryStartedLine("run_wq_root", "sol", "2026-12-01T01:00:00.000Z"),
      sessionReuseLine("run_wq_root", "sol", "2026-12-01T01:00:00.000Z", "run_wq_root", "first"),
      ...deliveryLines("run_wq_root", "sol", "2026-12-01T01:05:00.000Z", { verdict: "accepted" }),
      stateLine("run_wq_root", "sol", "2026-12-01T01:06:00.000Z", "running", "completed", "done"),
    ]);
    writeJsonl(runDir, "run_wq_question", [
      submittedLine("run_wq_question", "sol", "2026-12-01T01:10:00.000Z", { parentRunId: "run_wq_root", rootRunId: "run_wq_root" }),
      stateLine("run_wq_question", "sol", "2026-12-01T01:10:01.000Z", null, "pending", "background_spawned"),
      deliveryStartedLine("run_wq_question", "sol", "2026-12-01T01:10:05.000Z"),
      sessionReuseLine("run_wq_question", "sol", "2026-12-01T01:10:06.000Z", "run_wq_root", "resume"),
      envelope("run_wq_question", "sol", "run.worker_question", "2026-12-01T01:12:00.000Z", { kind: "lead_decision_required" }),
      stateLine("run_wq_question", "sol", "2026-12-01T01:12:00.000Z", "running", "failed", "worker_question"),
    ]);
    writeJsonl(runDir, "run_wq_answer", [
      submittedLine("run_wq_answer", "sol", "2026-12-01T01:20:00.000Z", { parentRunId: "run_wq_question", rootRunId: "run_wq_root" }),
      deliveryStartedLine("run_wq_answer", "sol", "2026-12-01T01:20:05.000Z", { cwd: dir }),
      sessionReuseLine("run_wq_answer", "sol", "2026-12-01T01:20:06.000Z", "run_wq_root", "resume"),
      ...deliveryLines("run_wq_answer", "sol", "2026-12-01T01:25:00.000Z", { verdict: "accepted" }),
      stateLine("run_wq_answer", "sol", "2026-12-01T01:26:00.000Z", "running", "completed", "done"),
    ]);
    const { runs } = await collectRunFacts({ runDir, diffAddedFilesFn: async () => ["test/new.test.js"] });
    assert.deepEqual(runs.run_wq_answer.addedFiles, ["test/new.test.js"], "新增清单越过没有交付的提问轮，和根轮的交付比");
    assert.equal(runs.run_wq_question.addedFiles ?? null, null);
    assert.equal(runs.run_wq_root.workerQuestion, false);
    assert.equal(runs.run_wq_question.workerQuestion, true);
    assert.equal(runs.run_wq_answer.workerQuestion, false);
    const consults = [
      // 根轮被判 FIX_FIRST → 续修时先提问、答复后才修好：逼出的是一轮（答复轮），提问轮透明、不另计。
      { consultId: "c_root", reviewedRunId: "run_wq_root", seats: [{ lane: "astra", q1: "FIX_FIRST", at: "2026-12-01T01:09:00.000Z" }] },
      { consultId: "c_question", reviewedRunId: "run_wq_question", seats: [{ lane: "astra", q1: "FIX_FIRST", at: "2026-12-01T01:19:00.000Z" }] },
    ];
    const { lineages } = buildLineages({ runs, consults });
    assert.equal(lineages.length, 1);
    const lineage = lineages[0];
    assert.equal(lineage.settled, true);
    assert.equal(lineage.accepted, true);
    assert.equal(lineage.leadQuestionRounds, 1);
    assert.deepEqual(lineage.forcedRounds.map((r) => [r.runId, r.parentRunId]), [["run_wq_answer", "run_wq_root"]]);
    assert.deepEqual(buildLineages({ runs, consults: consults.slice(1) }).lineages[0].forcedRounds, [],
      "没人判根轮 FIX_FIRST：提问与答复都不是审查逼出的");
    const late = [{ ...consults[0], seats: [{ lane: "astra", q1: "FIX_FIRST", at: "2026-12-01T01:15:00.000Z" }] }];
    assert.deepEqual(buildLineages({ runs, consults: late }).lineages[0].forcedRounds, [],
      "提问之后、答复之前才判的 FIX_FIRST 没有逼出这条链");
    const codeStats = summarizeCodeLineages(lineages);
    const total = codeStats.lanes.sol.total;
    assert.equal(total.leadQuestionRounds, 1);
    assert.equal(total.forcedRounds, 1);
    assert.equal(total.accepted, 1);
    assert.equal(total.rootWithDelivery, 1);
    assert.equal(total.firstRoundLanded, 0, "一次落地口径不变：根轮有一次落地，谱系多轮就不算一次落地");
    assert.equal(total.firstPassVerified, 1);
    const text = renderLaneStats({
      codeStats, skipped: {}, consults: [], lanes: {},
      candidates: { writeCode: [], writeCodeUncomparable: [], firstFix: [], pass: [] },
    });
    assert.ok(text.includes("worker 提问 1 轮"), text);
    // 没有提问轮时文字里不出现这个数。
    const zeroStats = summarizeCodeLineages([{ ...lineage, leadQuestionRounds: 0 }]);
    const zeroText = renderLaneStats({
      codeStats: zeroStats, skipped: {}, consults: [], lanes: {},
      candidates: { writeCode: [], writeCodeUncomparable: [], firstFix: [], pass: [] },
    });
    assert.ok(!zeroText.includes("worker 提问"), zeroText);
  } finally { cleanupDir(dir); }
});

test("第 331b 批：旧转录 empty_diff + workerDeclared 不被当成 worker 提问轮", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-old-wq-"));
  try {
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    writeJsonl(runDir, "run_old_declared", [
      deliveryStartedLine("run_old_declared", "sol", "2026-12-02T01:00:00.000Z"),
      sessionReuseLine("run_old_declared", "sol", "2026-12-02T01:00:00.000Z", "run_old_declared", "first"),
      envelope("run_old_declared", "sol", "run.delivery_failed", "2026-12-02T01:05:00.000Z", {
        deliveryCode: "empty_diff", workerDeclared: "scope_expansion_required",
      }),
      stateLine("run_old_declared", "sol", "2026-12-02T01:05:00.000Z", "running", "failed", "delivery_failed"),
    ]);
    const { runs } = await collectRunFacts({ runDir });
    assert.equal(runs.run_old_declared.workerQuestion, false);
    assert.equal(runs.run_old_declared.hasDelivery, false);
    const { lineages } = buildLineages({ runs, consults: [] });
    assert.equal(lineages[0].leadQuestionRounds, 0);
    // 该轮是失败的打包运行，没有裁决，谱系照旧未收口；不因旧 workerDeclared 混进提问轮。
    const codeStats = summarizeCodeLineages(lineages);
    assert.equal(codeStats.settledLineages, 0);
    assert.equal(codeStats.unsettledLineages, 1);
  } finally { cleanupDir(dir); }
});

// ── 渲染与 CLI 三段 ──

test("renderLaneStats：三段按序输出，缺记录单列，候选只列事实", () => {
  const emptyTier = () => ({
    lineages: 0, accepted: 0, rootWithDelivery: 0, firstRoundLanded: 0,
    rootWithComparableVerification: 0, firstPassVerified: 0,
    rootNoDelivery: 0, rootNoComparableVerification: 0,
    forcedRounds: 0, forcedAverage: 0, forcedDistribution: {}, reReviewedBy: {},
  });
  const tier = (over) => ({ ...emptyTier(), ...over });
  const text = renderLaneStats({
    codeStats: {
      settledLineages: 2,
      unsettledLineages: 3,
      lanes: {
        sol: {
          small: tier({ lineages: 1, accepted: 1, rootWithDelivery: 1, firstRoundLanded: 1, rootWithComparableVerification: 1, firstPassVerified: 1 }),
          medium: tier({ lineages: 1, accepted: 1, rootWithDelivery: 1, rootWithComparableVerification: 1, firstPassVerified: 0, forcedRounds: 1, forcedAverage: 1, forcedDistribution: { "1": 1 }, reReviewedBy: { sol: { reviewed: 1, fixFirst: 1 } } }),
          large: tier({}),
          unknown: tier({}),
          total: tier({
            lineages: 2, accepted: 2, rootWithDelivery: 1, firstRoundLanded: 1, rootWithComparableVerification: 1, firstPassVerified: 1,
            rootNoDelivery: 1, rootNoComparableVerification: 1, forcedRounds: 1, forcedAverage: 0.5,
            forcedDistribution: { "0": 1, "1": 1 }, reReviewedBy: { sol: { reviewed: 1, fixFirst: 1 } },
          }),
        },
      },
    },
    skipped: { relationIncomplete: 1, transcriptIncomplete: 1, unreadable: 2 },
    consults: [{ seats: [{ lane: "sol", q1: "PASS" }] }],
    standaloneReviews: [],
    lanes: {
      sol: {
        seats: 1, answered: 1, declared: 1, inferred: 0, undeclared: 0, declaredUnfilled: 0,
        verdicts: { PASS: 1 }, stricterThan: {}, lenientThan: {}, sameAs: {},
      },
    },
    proxies: { sol: { splitLenientSeats: 2, missedFixFirst: 1, fixFirstAcceptedSeats: 1, fixFirstNotAdopted: 0 }, kimi: { splitLenientSeats: 1, missedFixFirst: 0, fixFirstAcceptedSeats: 0, fixFirstNotAdopted: 0 } },
    candidates: {
      writeCode: [{ rootRunId: "run_x", lane: "sol", rounds: 2, newTestFiles: 3 }],
      writeCodeUncomparable: [{ rootRunId: "run_w", lane: "sol", rounds: 2 }],
      firstFix: [{ consultId: "c_1", reviewedRunId: "run_y", seats: [{ lane: "sol", q1: "FIX_FIRST" }, { lane: "kimi", q1: "PASS" }] }],
      pass: [{ consultId: "c_2", reviewedRunId: "run_z", acceptedAt: "2026-09-01T00:00:00.000Z", seats: [{ lane: "sol", q1: "PASS" }] }],
    },
  });
  const i1 = text.indexOf("写代码（按谱系");
  const i2 = text.indexOf("会审席位");
  const i3 = text.indexOf("候选考题");
  assert.ok(i1 >= 0 && i2 > i1 && i3 > i2, "三段按 写代码 / 会审席位 / 候选考题 顺序");
  assert.match(text, /小（1–3 文件）：谱系 1，落地 1\/1，一次落地 1\/1，首轮验证一次通过 1\/1/);
  assert.match(text, /合计：谱系 2，落地 2\/2，一次落地 1\/1，首轮验证一次通过 1\/1，审查逼出续修平均 0\.50 轮/);
  assert.match(text, /复审仍 FIX_FIRST：sol 1\/1/);
  assert.match(text, /根轮无交付记录 1，根轮无可比验证 1（无可比验证 = 根轮没交付、没有验证结果，或明确声明没有可跑的验证；都不计入分母）/);
  assert.match(text, /另有 3 条谱系未收口（含未结束轮次；转录读不全的也计入），未计入/);
  assert.match(text, /另有 1 条谱系关系读不全（父边没有证据），未计入/);
  assert.match(text, /另有 1 条谱系转录读不全（读到多少用多少），按未收口处理、未计入/);
  assert.match(text, /另有 2 条转录读不出，未计入/);
  assert.match(text, /漏判 \/ 未被采纳（按完整会审记录、只计窗内谱系）：kimi 同场分歧放行席 1，漏判 0；先修席被收下 0，未被采纳 0；sol 同场分歧放行席 2，漏判 1；先修席被收下 1，未被采纳 0/);
  assert.match(text, /run_x：车道 sol，审查逼出续修 2 轮，续修新增测试文件 3/);
  assert.match(text, /写代码·无法比较（记下的路径、上级目录、回收存档都读不出；未按需取对象；候选资格不猜，单列）/);
  assert.match(text, /run_w：车道 sol，审查逼出续修 2 轮，续修新增测试文件无法比较/);
  assert.match(text, /c_1：被审 run_y，席位 sol=FIX_FIRST kimi=PASS/);
  assert.match(text, /c_2：被审 run_z，席位 sol=PASS，收下 2026-09-01T00:00:00.000Z/);
});

test("第 268 批：候选清单文本每类最多 2 条（写代码按难度带+新旧、会审按 id 倒序），无法比较全列", () => {
  // 写代码：2 轮带（最新两条）优先，然后 3 轮、更多轮；同档按根 runId 倒序（id 里带时刻）。
  const writeCode = [
    { rootRunId: "run_20261104000000000000a4", lane: "sol", rounds: 4, newTestFiles: 1 },
    { rootRunId: "run_20261102000000000000a1", lane: "sol", rounds: 2, newTestFiles: 1 },
    { rootRunId: "run_20261103000000000000a3", lane: "sol", rounds: 3, newTestFiles: 1 },
    { rootRunId: "run_20261105000000000000a5", lane: "sol", rounds: 2, newTestFiles: 1 },
  ];
  const writeCodeUncomparable = [
    { rootRunId: "run_u1", lane: "sol", rounds: 2 },
    { rootRunId: "run_u2", lane: "sol", rounds: 2 },
    { rootRunId: "run_u3", lane: "sol", rounds: 2 },
  ];
  const firstFix = ["consult_1", "consult_2", "consult_3"].map((id) => ({
    consultId: id, reviewedRunId: `run_${id}`, seats: [{ lane: "sol", q1: "FIX_FIRST" }],
  }));
  const pass = ["pass_a", "pass_b", "pass_c"].map((id) => ({
    consultId: id, reviewedRunId: `run_${id}`, acceptedAt: "2020-01-01T00:00:00.000Z", seats: [{ lane: "sol", q1: "PASS" }],
  }));
  const text = renderLaneStats({
    codeStats: { settledLineages: 0, unsettledLineages: 0, lanes: {} },
    consults: [],
    lanes: {},
    candidates: { writeCode, writeCodeUncomparable, firstFix, pass },
  });
  const count = (needle) => text.split(needle).length - 1;
  assert.equal(CANDIDATE_TEXT_LIMIT, 2, "文本每类上限是 2 条（超出的只留一行）");
  // 写代码：只列 a5（2 轮、最新）与 a1（2 轮、较旧）；3 轮、4 轮的两条折叠。
  assert.ok(text.includes("- run_20261105000000000000a5："), "2 轮带里最新的照列");
  assert.ok(text.includes("- run_20261102000000000000a1："), "2 轮带里的第二条照列");
  assert.ok(text.indexOf("run_20261105000000000000a5") < text.indexOf("run_20261102000000000000a1"),
    "同档越新越前（根 runId 倒序）");
  assert.equal(text.includes("run_20261103000000000000a3"), false, "3 轮排在 2 轮之后，超出上限不列");
  assert.equal(text.includes("run_20261104000000000000a4"), false, "更多轮排在最后，超出上限不列");
  assert.equal(count("另有 2 条（--json 看全表）"), 1, "写代码超出 2 条的部分只有一行带过");
  // 会审先修 / 会审放行：越新越前（consultId 倒序），只列 2 条。
  assert.ok(text.includes("- consult_3：被审 run_consult_3"), "会审先修列最新的");
  assert.ok(text.includes("- consult_2：被审 run_consult_2"), "会审先修列第二新的");
  assert.equal(text.includes("- consult_1：被审"), false, "会审先修最旧的折叠");
  assert.ok(text.includes("- pass_c：被审 run_pass_c"), "会审放行列最新的");
  assert.ok(text.includes("- pass_b：被审 run_pass_b"));
  assert.equal(text.includes("- pass_a：被审"), false, "会审放行最旧的折叠");
  assert.equal(count("另有 1 条（--json 看全表）"), 2, "会审两类各一行");
  // 无法比较：给 Lead 查数据缺口用，照旧全列。
  for (const row of writeCodeUncomparable) assert.ok(text.includes(`- ${row.rootRunId}：`), "无法比较全列");
  // 渲染只排序副本：--json 序列化的是同一份数组，顺序与条数都不能被文本渲染改掉。
  assert.deepEqual(writeCode.map((r) => r.rootRunId), [
    "run_20261104000000000000a4", "run_20261102000000000000a1",
    "run_20261103000000000000a3", "run_20261105000000000000a5",
  ]);
  assert.equal(writeCode.length, 4);
  assert.equal(pass.length, 3);
});

test("CLI：三段 --json 与文本输出；窗外谱系的代理两种输出同样不计", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-cli3-"));
  try {
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    const consultsDir = join(dir, "consults");
    mkdirSync(consultsDir, { recursive: true });
    const t1 = "2026-11-02T08:00:00.000Z";
    const t2 = "2026-11-02T10:00:00.000Z";
    const verdictAt = "2026-11-02T09:00:00.000Z";
    const consultCreated = "2026-11-03T08:00:00.000Z"; // 窗外（--until 2026-11-03）
    writeFileSync(join(runDir, "run_cli_root.jsonl"), [
      deliveryStartedLine("run_cli_root", "sol", t1, { cwd: dir }),
      sessionReuseLine("run_cli_root", "sol", t1, "run_cli_root", "first"),
      ...deliveryLines("run_cli_root", "sol", t1, { changedFiles: ["src/x.js"], verdict: "rejected" }),
      stateLine("run_cli_root", "sol", t1, "running", "completed", "finished"),
    ].join("\n") + "\n");
    writeFileSync(join(runDir, "run_cli_child.jsonl"), [
      submittedLine("run_cli_child", "sol", t2, { parentRunId: "run_cli_root", rootRunId: "run_cli_root" }),
      stateLine("run_cli_child", "sol", t2, null, "pending", "background_spawned"),
      sessionReuseLine("run_cli_child", "sol", t2, "run_cli_root", "resume"),
      deliveryStartedLine("run_cli_child", "sol", t2),
      ...deliveryLines("run_cli_child", "sol", t2, { changedFiles: ["test/after.test.js"], verdict: "accepted" }),
      stateLine("run_cli_child", "sol", t2, "running", "completed", "finished"),
    ].join("\n") + "\n");
    // 会审席位的转录：终态时刻 09:00 早于续修派发 10:00（判决先于续修）。
    writeFileSync(join(runDir, "run_cli_seat_a.jsonl"), [
      startedLine("run_cli_seat_a", "sol", verdictAt),
      replyLine("run_cli_seat_a", "sol", verdictAt, "Q1: FIX_FIRST\n理由"),
      stateLine("run_cli_seat_a", "sol", verdictAt, "running", "completed", "finished"),
    ].join("\n") + "\n");
    writeFileSync(join(runDir, "run_cli_seat_b.jsonl"), [
      startedLine("run_cli_seat_b", "kimi", verdictAt),
      replyLine("run_cli_seat_b", "kimi", verdictAt, "Q1: PASS\n理由"),
      stateLine("run_cli_seat_b", "kimi", verdictAt, "running", "completed", "finished"),
    ].join("\n") + "\n");
    writeFileSync(join(consultsDir, "consult_cli3.json"), JSON.stringify({
      consultId: "consult_cli3",
      createdAt: consultCreated,
      reviewedRunId: "run_cli_root",
      declaredFields: { Q1: MERGE_Q1 },
      seats: [{ agentId: "sol", runId: "run_cli_seat_a" }, { agentId: "kimi", runId: "run_cli_seat_b" }],
    }));
    const gitTrace = join(dir, "git-trace.log"); // git 自己写的调用记录
    const runCli = (args) => {
      rmSync(gitTrace, { force: true });
      const r = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "lane-stats-cli.mjs"), ...args], {
        encoding: "utf8",
        timeout: 120000,
        env: { ...process.env, GIT_TRACE: gitTrace },
      });
      assert.equal(r.status, 0, `CLI 退出码 0（stderr: ${r.stderr}）`);
      return r.stdout;
    };
    const ranGitDiff = () => existsSync(gitTrace) && /--name-status/.test(readFileSync(gitTrace, "utf8"));
    const window = ["--run-dir", runDir, "--since", "2026-11-01", "--until", "2026-11-03", consultsDir];
    const parsed = JSON.parse(runCli([...window, "--json"]));
    assert.equal(ranGitDiff(), true, "窗内谱系照常做 git 比对");
    assert.equal(parsed.code.settledLineages, 1);
    assert.equal(parsed.code.unsettledLineages, 0);
    assert.equal(parsed.code.relationIncompleteLineages, 0);
    assert.equal(parsed.code.transcriptIncompleteLineages, 0);
    assert.equal(parsed.code.unreadableTranscripts, 0);
    assert.equal(parsed.code.lanes.sol.total.lineages, 1);
    assert.equal(parsed.code.lanes.sol.total.accepted, 1);
    assert.equal(parsed.code.lanes.sol.total.forcedRounds, 1, "会审记录在时间窗外，但归因按完整谱系算 → 仍算审查逼出");
    assert.deepEqual(parsed.code.lanes.sol.total.reReviewedBy, {}, "根轮的会审是首审，不是复审");
    assert.deepEqual(parsed.candidates.writeCode, [], "只逼出一轮续修，不够两轮门槛");
    assert.deepEqual(parsed.candidates.writeCodeUncomparable, [], "交付提交都是真实对象 → 没有无法比较的谱系");
    assert.equal(parsed.seats.consults, 0, "会审席位段仍按时间窗筛选");
    assert.deepEqual(parsed.seats.proxies.kimi, {
      splitLenientSeats: 1, missedFixFirst: 1, fixFirstAcceptedSeats: 0, fixFirstNotAdopted: 0,
    }, "谱系在窗内 → 代理按完整会审记录算：kimi 的放行席漏判一次");
    assert.equal(parsed.seats.proxies.sol, undefined, "sol 的 FIX_FIRST 席没有被收下，不进代理计数");
    assert.deepEqual(parsed.candidates.firstFix, [{
      consultId: "consult_cli3",
      reviewedRunId: "run_cli_root",
      seats: [{ lane: "sol", q1: "FIX_FIRST" }, { lane: "kimi", q1: "PASS" }],
    }], "先修候选按完整会审记录算");
    const text = runCli(window);
    assert.match(text, /^写代码（按谱系/);
    assert.match(text, /会审席位/);
    assert.match(text, /候选考题/);
    assert.match(text, /漏判 \/ 未被采纳（按完整会审记录、只计窗内谱系）：kimi 同场分歧放行席 1，漏判 1；先修席被收下 0，未被采纳 0/,
      "文本与 JSON 的代理数据一致");
    // 把窗口放宽到会审记录之内：席位段才看到这场会审，归因不变。
    const wide = JSON.parse(runCli(["--run-dir", runDir, "--since", "2026-11-01", "--until", "2026-11-04", consultsDir, "--json"]));
    assert.equal(wide.seats.consults, 1, "窗放宽后席位段才计入这场会审");
    assert.equal(wide.code.lanes.sol.total.forcedRounds, 1, "移动时间窗不改变审查逼出的归因");
    // 谱系根也移出窗口：代理与文本一起清零（两种输出同样不计窗外谱系）。
    const outside = JSON.parse(runCli(["--run-dir", runDir, "--since", "2026-10-01", "--until", "2026-11-01", consultsDir, "--json"]));
    assert.equal(ranGitDiff(), false, "窗外谱系不做 git 比对");
    assert.equal(outside.code.settledLineages, 0);
    assert.deepEqual(outside.seats.proxies, {}, "窗外谱系不进代理");
    const outsideText = runCli(["--run-dir", runDir, "--since", "2026-10-01", "--until", "2026-11-01", consultsDir]);
    assert.match(outsideText, /漏判 \/ 未被采纳（按完整会审记录、只计窗内谱系）：-/, "文本同样不计窗外谱系");
  } finally { cleanupDir(dir); }
});

test("第 268 批 CLI：候选清单文本每类最多 2 条，--json 保持全表", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-stats-cli-b268-"));
  try {
    const runDir = join(dir, "runs");
    const consultsDir = join(dir, "consults");
    mkdirSync(runDir, { recursive: true });
    mkdirSync(consultsDir, { recursive: true });
    const ts = "2020-01-01T08:00:00.000Z"; // 收下距今 ≥14 天（放行候选的静置期）
    for (const index of [1, 2, 3]) {
      const runId = `run_b268_d${index}`;
      const seatRunId = `run_b268_seat_${index}`;
      writeFileSync(join(runDir, `${runId}.jsonl`), [
        deliveryStartedLine(runId, "sol", ts),
        ...deliveryLines(runId, "sol", ts, { changedFiles: ["src/a.js"], verdict: "accepted" }),
        stateLine(runId, "sol", ts, "running", "completed", "finished"),
      ].join("\n") + "\n");
      writeFileSync(join(runDir, `${seatRunId}.jsonl`), [
        startedLine(seatRunId, "sol", ts),
        replyLine(seatRunId, "sol", ts, "Q1: PASS\n理由"),
        stateLine(seatRunId, "sol", ts, "running", "completed", "finished"),
      ].join("\n") + "\n");
      writeFileSync(join(consultsDir, `consult_b268_${index}.json`), JSON.stringify({
        consultId: `consult_b268_${index}`,
        createdAt: ts,
        reviewedRunId: runId,
        declaredFields: { Q1: MERGE_Q1 },
        seats: [{ agentId: "sol", runId: seatRunId }],
      }));
    }
    const runCli = (args) => {
      const r = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "lane-stats-cli.mjs"), "--run-dir", runDir, ...args], {
        encoding: "utf8",
        timeout: 120000,
      });
      assert.equal(r.status, 0, `CLI 退出码 0（stderr: ${r.stderr}）`);
      return r.stdout;
    };
    const parsed = JSON.parse(runCli([consultsDir, "--json"]));
    assert.deepEqual(parsed.candidates.pass.map((c) => c.consultId),
      ["consult_b268_1", "consult_b268_2", "consult_b268_3"],
      "--json 保持全表：不截，也不改选择函数的顺序");
    const text = runCli([consultsDir]);
    // 文本只列最新两条（consultId 倒序），最旧一条折叠成一行。
    assert.ok(text.includes("- consult_b268_3：被审 run_b268_d3"), "列最新的放行候选");
    assert.ok(text.includes("- consult_b268_2：被审 run_b268_d2"), "列第二新的放行候选");
    assert.equal(text.includes("- consult_b268_1：被审"), false, "最旧的一条不列");
    assert.equal(text.split("另有 1 条（--json 看全表）").length - 1, 1, "超出的部分只有一行");
  } finally { cleanupDir(dir); }
});

function metricsLine(runId, agentId, ts, tokens, extra = {}) {
  return envelope(runId, agentId, "run.metrics", ts, { tokens, ...extra });
}

function sessionCreatedLine(runId, agentId, ts, sessionId) {
  return envelope(runId, agentId, "session.created", ts, { sessionId });
}

function providerBoundLine(runId, agentId, ts, providerSessionId) {
  return envelope(runId, agentId, "run.provider_session_bound", ts, { providerSessionId });
}

function writeJsonl(dir, runId, lines) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${runId}.jsonl`), `${lines.join("\n")}\n`, "utf8");
}

test("第 315 批：codex 会话续接只算每轮自身增量，缓存命中与新 token 分开统计且未落地不进中位数", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-cost-codex-"));
  const runDir = join(dir, "runs");
  try {
    // 落地谱系 1（两轮续接）：轮 1 累计 in=1000 cacheRead=400 out=200；轮 2 累计 in=2500 cacheRead=1400 out=500
    // codex 声明 inputIncludesCacheRead=true, outputIncludesReasoning=true
    // 轮 1 自身：fresh=(1000-400)+200=800, cached=400
    // 轮 2 增量：in=1500 cacheRead=1000 out=300 => fresh=(1500-1000)+300=800, cached=1000
    // 谱系合计：fresh=1600, cached=1400
    writeJsonl(runDir, "run_c1_r1", [
      deliveryStartedLine("run_c1_r1", "lane-codex", "2026-12-11T01:00:00.000Z", { backend: "codex" }),
      sessionReuseLine("run_c1_r1", "lane-codex", "2026-12-11T01:00:00.500Z", "run_c1_r1", "first"),
      sessionCreatedLine("run_c1_r1", "lane-codex", "2026-12-11T01:00:01.000Z", "thread_c1"),
      providerBoundLine("run_c1_r1", "lane-codex", "2026-12-11T01:00:01.000Z", "thread_c1"),
      metricsLine("run_c1_r1", "lane-codex", "2026-12-11T01:05:00.000Z",
        { input: 1000, cacheRead: 400, output: 200, reasoning: 50, total: 1200 },
        { backend: "codex" }),
      stateLine("run_c1_r1", "lane-codex", "2026-12-11T01:06:00.000Z", "running", "completed", "done"),
      ...deliveryLines("run_c1_r1", "lane-codex", "2026-12-11T01:07:00.000Z", { verdict: "rejected" }),
    ]);
    writeJsonl(runDir, "run_c1_r2", [
      submittedLine("run_c1_r2", "lane-codex", "2026-12-11T01:10:00.000Z", { parentRunId: "run_c1_r1", rootRunId: "run_c1_r1" }),
      stateLine("run_c1_r2", "lane-codex", "2026-12-11T01:10:01.000Z", null, "pending", "background_spawned"),
      sessionReuseLine("run_c1_r2", "lane-codex", "2026-12-11T01:10:02.000Z", "run_c1_r1", "resume"),
      deliveryStartedLine("run_c1_r2", "lane-codex", "2026-12-11T01:10:05.000Z", { backend: "codex" }),
      sessionCreatedLine("run_c1_r2", "lane-codex", "2026-12-11T01:10:06.000Z", "thread_c1"),
      providerBoundLine("run_c1_r2", "lane-codex", "2026-12-11T01:10:06.000Z", "thread_c1"),
      metricsLine("run_c1_r2", "lane-codex", "2026-12-11T01:15:00.000Z",
        { input: 2500, cacheRead: 1400, output: 500, reasoning: 150, total: 3000 },
        { backend: "codex" }),
      stateLine("run_c1_r2", "lane-codex", "2026-12-11T01:20:00.000Z", "running", "completed", "done"),
      ...deliveryLines("run_c1_r2", "lane-codex", "2026-12-11T01:22:00.000Z", { verdict: "accepted" }),
    ]);

    // 未落地谱系 2：用量很大，绝不能计入已落地中位数
    writeJsonl(runDir, "run_c2_rej", [
      deliveryStartedLine("run_c2_rej", "lane-codex", "2026-12-11T02:00:00.000Z", { backend: "codex" }),
      sessionReuseLine("run_c2_rej", "lane-codex", "2026-12-11T02:00:01.000Z", "run_c2_rej", "first"),
      metricsLine("run_c2_rej", "lane-codex", "2026-12-11T02:05:00.000Z",
        { input: 9_000_000, cacheRead: 1_000_000, output: 500_000, reasoning: 0, total: 9_500_000 },
        { backend: "codex" }),
      stateLine("run_c2_rej", "lane-codex", "2026-12-11T02:06:00.000Z", "running", "completed", "done"),
      ...deliveryLines("run_c2_rej", "lane-codex", "2026-12-11T02:07:00.000Z", { verdict: "rejected" }),
    ]);

    const { runs } = await collectRunFacts({ runDir });
    const { lineages } = buildLineages({ runs, consults: [] });
    const summary = summarizeCodeLineages(lineages);

    const lin1 = summary.lineages.find((l) => l.rootRunId === "run_c1_r1");
    assert.equal(lin1.accepted, true);
    assert.equal(lin1.missingUsage, false);
    assert.equal(lin1.freshTokens, 1600, "续接两轮只算每轮自身新 token，不重复累加轮 1");
    assert.equal(lin1.cachedTokens, 1400, "缓存命中只算每轮自身增量");

    const lin2 = summary.lineages.find((l) => l.rootRunId === "run_c2_rej");
    assert.equal(lin2.accepted, false);

    const smallTier = summary.lanes["lane-codex"].small;
    assert.equal(smallTier.usageSamples, 1);
    assert.equal(smallTier.medianFreshTokens, 1600);
    assert.equal(smallTier.medianCachedTokens, 1400);
    assert.equal(summary.lanes["lane-codex"].total.medianFreshTokens, 1600);
  } finally { cleanupDir(dir); }
});

test("第 315 批：不同后端声明（inputIncludesCacheRead 与 outputIncludesReasoning）口径分别折算", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-cost-backends-"));
  const runDir = join(dir, "runs");
  try {
    // 1. codex: inputIncludesCacheRead=true, outputIncludesReasoning=true
    // fresh = (1000 - 400) + 200 = 800, cached = 400
    writeJsonl(runDir, "run_bk_codex", [
      deliveryStartedLine("run_bk_codex", "b-codex", "2026-12-11T03:00:00.000Z", { backend: "codex" }),
      metricsLine("run_bk_codex", "b-codex", "2026-12-11T03:04:00.000Z",
        { input: 1000, cacheRead: 400, output: 200, reasoning: 50, total: 1200 },
        { backend: "codex" }),
      stateLine("run_bk_codex", "b-codex", "2026-12-11T03:05:00.000Z", "running", "completed", "done"),
      ...deliveryLines("run_bk_codex", "b-codex", "2026-12-11T03:06:00.000Z", { verdict: "accepted" }),
    ]);

    // 2. claude-code: inputIncludesCacheRead=false, outputIncludesReasoning=true
    // fresh = 1000 + 200 = 1200, cached = 400
    writeJsonl(runDir, "run_bk_claude", [
      deliveryStartedLine("run_bk_claude", "b-claude", "2026-12-11T03:10:00.000Z", { backend: "claude-code" }),
      metricsLine("run_bk_claude", "b-claude", "2026-12-11T03:14:00.000Z",
        { input: 1000, cacheRead: 400, output: 200, reasoning: 50, total: 1600 },
        { backend: "claude-code" }),
      stateLine("run_bk_claude", "b-claude", "2026-12-11T03:15:00.000Z", "running", "completed", "done"),
      ...deliveryLines("run_bk_claude", "b-claude", "2026-12-11T03:16:00.000Z", { verdict: "accepted" }),
    ]);

    // 3. zcode: inputIncludesCacheRead=false, outputIncludesReasoning="unknown"（保守加上 reasoning）
    // fresh = 1000 + 200 + 50 = 1250, cached = 400
    writeJsonl(runDir, "run_bk_zcode", [
      deliveryStartedLine("run_bk_zcode", "b-zcode", "2026-12-11T03:20:00.000Z", { backend: "zcode" }),
      metricsLine("run_bk_zcode", "b-zcode", "2026-12-11T03:24:00.000Z",
        { input: 1000, cacheRead: 400, output: 200, reasoning: 50, total: 1650 },
        { backend: "zcode" }),
      stateLine("run_bk_zcode", "b-zcode", "2026-12-11T03:25:00.000Z", "running", "completed", "done"),
      ...deliveryLines("run_bk_zcode", "b-zcode", "2026-12-11T03:26:00.000Z", { verdict: "accepted" }),
    ]);

    const { runs } = await collectRunFacts({ runDir });
    const { lineages } = buildLineages({ runs, consults: [] });
    const summary = summarizeCodeLineages(lineages);

    assert.equal(summary.lanes["b-codex"].small.medianFreshTokens, 800);
    assert.equal(summary.lanes["b-codex"].small.medianCachedTokens, 400);

    assert.equal(summary.lanes["b-claude"].small.medianFreshTokens, 1200);
    assert.equal(summary.lanes["b-claude"].small.medianCachedTokens, 400);

    assert.equal(summary.lanes["b-zcode"].small.medianFreshTokens, 1250);
    assert.equal(summary.lanes["b-zcode"].small.medianCachedTokens, 400);
  } finally { cleanupDir(dir); }
});

test("第 315 批：任一轮缺用量或口径未知时不进中位数，另记缺用量 N", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-cost-missing-"));
  const runDir = join(dir, "runs");
  try {
    // 谱系 1（small，两轮）：轮 1 有用量，轮 2 缺 run.metrics => 整个谱系不进中位数
    writeJsonl(runDir, "run_m1_r1", [
      deliveryStartedLine("run_m1_r1", "lane-m", "2026-12-11T04:00:00.000Z", { backend: "claude-code" }),
      sessionReuseLine("run_m1_r1", "lane-m", "2026-12-11T04:00:01.000Z", "run_m1_r1", "first"),
      metricsLine("run_m1_r1", "lane-m", "2026-12-11T04:04:00.000Z",
        { input: 99999, cacheRead: 0, output: 1, total: 100000 },
        { backend: "claude-code" }),
      stateLine("run_m1_r1", "lane-m", "2026-12-11T04:05:00.000Z", "running", "completed", "done"),
      ...deliveryLines("run_m1_r1", "lane-m", "2026-12-11T04:06:00.000Z", { verdict: "rejected" }),
    ]);
    writeJsonl(runDir, "run_m1_r2", [
      submittedLine("run_m1_r2", "lane-m", "2026-12-11T04:07:00.000Z", { parentRunId: "run_m1_r1", rootRunId: "run_m1_r1" }),
      stateLine("run_m1_r2", "lane-m", "2026-12-11T04:07:01.000Z", null, "pending", "background_spawned"),
      sessionReuseLine("run_m1_r2", "lane-m", "2026-12-11T04:07:02.000Z", "run_m1_r1", "resume"),
      deliveryStartedLine("run_m1_r2", "lane-m", "2026-12-11T04:07:05.000Z", { backend: "claude-code" }),
      stateLine("run_m1_r2", "lane-m", "2026-12-11T04:12:00.000Z", "running", "completed", "done"),
      ...deliveryLines("run_m1_r2", "lane-m", "2026-12-11T04:15:00.000Z", { verdict: "accepted" }),
    ]);

    // 谱系 2（small，正常用量）：fresh=2000, cached=1000
    writeJsonl(runDir, "run_m2_ok", [
      deliveryStartedLine("run_m2_ok", "lane-m", "2026-12-11T04:20:00.000Z", { backend: "claude-code" }),
      metricsLine("run_m2_ok", "lane-m", "2026-12-11T04:24:00.000Z",
        { input: 1500, cacheRead: 1000, output: 500, total: 3000 },
        { backend: "claude-code" }),
      stateLine("run_m2_ok", "lane-m", "2026-12-11T04:25:00.000Z", "running", "completed", "done"),
      ...deliveryLines("run_m2_ok", "lane-m", "2026-12-11T04:26:00.000Z", { verdict: "accepted" }),
    ]);

    // 谱系 3（medium，口径未知 backend）：有 run.metrics 但 backend 无声明 => 不进中位数，计入缺用量
    writeJsonl(runDir, "run_m3_unk", [
      deliveryStartedLine("run_m3_unk", "lane-m", "2026-12-11T04:30:00.000Z", { backend: "mystery-backend" }),
      metricsLine("run_m3_unk", "lane-m", "2026-12-11T04:34:00.000Z",
        { input: 5000, cacheRead: 500, output: 1000, total: 6500 },
        { backend: "mystery-backend" }),
      stateLine("run_m3_unk", "lane-m", "2026-12-11T04:35:00.000Z", "running", "completed", "done"),
      ...deliveryLines("run_m3_unk", "lane-m", "2026-12-11T04:36:00.000Z",
        { changedFiles: ["f1.js", "f2.js", "f3.js", "f4.js"], verdict: "accepted" }),
    ]);

    const { runs } = await collectRunFacts({ runDir });
    const { lineages } = buildLineages({ runs, consults: [] });
    const summary = summarizeCodeLineages(lineages);

    const mSmall = summary.lanes["lane-m"].small;
    assert.equal(mSmall.usageSamples, 1);
    assert.equal(mSmall.missingUsage, 1);
    assert.equal(mSmall.medianFreshTokens, 2000);
    assert.equal(mSmall.medianCachedTokens, 1000);

    const mMed = summary.lanes["lane-m"].medium;
    assert.equal(mMed.usageSamples, 0);
    assert.equal(mMed.missingUsage, 1);
    assert.equal(mMed.medianFreshTokens, null);

    const mTot = summary.lanes["lane-m"].total;
    assert.equal(mTot.usageSamples, 1);
    assert.equal(mTot.missingUsage, 2);
  } finally { cleanupDir(dir); }
});

test("第 315 批：worker 用时从派发算到该轮终态，不含交付验证与 Lead 等待", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-cost-duration-"));
  const runDir = join(dir, "runs");
  try {
    // 谱系 1（两轮）：
    // 轮 1：background_submitted 05:00:00 -> 终态 completed 05:10:00 (10m)；后续验证 05:45:00 不算
    // 轮 2：background_submitted 06:00:00 -> 终态 completed 06:15:00 (15m)；后续验收 09:00:00 不算
    // 谱系用时合计：25m = 1_500_000 ms
    writeJsonl(runDir, "run_d1_r1", [
      envelope("run_d1_r1", "lane-d", "run.background_submitted", "2026-12-11T05:00:00.000Z",
        { background: true, deliveryRequested: true }),
      deliveryStartedLine("run_d1_r1", "lane-d", "2026-12-11T05:00:10.000Z", { backend: "claude-code" }),
      sessionReuseLine("run_d1_r1", "lane-d", "2026-12-11T05:00:11.000Z", "run_d1_r1", "first"),
      metricsLine("run_d1_r1", "lane-d", "2026-12-11T05:09:50.000Z",
        { input: 1000, cacheRead: 0, output: 100, total: 1100 }, { backend: "claude-code" }),
      stateLine("run_d1_r1", "lane-d", "2026-12-11T05:10:00.000Z", "running", "completed", "done"),
      ...deliveryLines("run_d1_r1", "lane-d", "2026-12-11T05:45:00.000Z", { verdict: "rejected" }),
    ]);
    writeJsonl(runDir, "run_d1_r2", [
      submittedLine("run_d1_r2", "lane-d", "2026-12-11T06:00:00.000Z", { parentRunId: "run_d1_r1", rootRunId: "run_d1_r1" }),
      stateLine("run_d1_r2", "lane-d", "2026-12-11T06:00:01.000Z", null, "pending", "background_spawned"),
      sessionReuseLine("run_d1_r2", "lane-d", "2026-12-11T06:00:02.000Z", "run_d1_r1", "resume"),
      deliveryStartedLine("run_d1_r2", "lane-d", "2026-12-11T06:00:20.000Z", { backend: "claude-code" }),
      metricsLine("run_d1_r2", "lane-d", "2026-12-11T06:14:50.000Z",
        { input: 1000, cacheRead: 0, output: 100, total: 1100 }, { backend: "claude-code" }),
      stateLine("run_d1_r2", "lane-d", "2026-12-11T06:15:00.000Z", "running", "completed", "done"),
      ...deliveryLines("run_d1_r2", "lane-d", "2026-12-11T09:00:00.000Z", { verdict: "accepted" }),
    ]);

    const { runs } = await collectRunFacts({ runDir });
    const { lineages } = buildLineages({ runs, consults: [] });
    const summary = summarizeCodeLineages(lineages);

    const lin = summary.lineages[0];
    assert.equal(lin.durationMs, 25 * 60 * 1000);
    assert.equal(summary.lanes["lane-d"].small.medianDurationMs, 25 * 60 * 1000);
    assert.equal(formatDurationShort(lin.durationMs), "25m");
  } finally { cleanupDir(dir); }
});

test("第 315 批：文字渲染、格式辅助函数与 --json 统计完全一致", async () => {
  assert.equal(formatTokensShort(0), "0");
  assert.equal(formatTokensShort(850), "850");
  assert.equal(formatTokensShort(1500), "1.5K");
  assert.equal(formatTokensShort(123_000), "123K");
  assert.equal(formatTokensShort(1_240_000), "1.2M");
  assert.equal(formatTokensShort(18_400_000), "18M");
  assert.equal(formatDurationShort(45_000), "45s");
  assert.equal(formatDurationShort(23 * 60 * 1000), "23m");
  assert.equal(formatDurationShort(90 * 60 * 1000), "1h30m");
  assert.equal(formatDurationShort(12 * 3600 * 1000), "12h");

  const dir = mkdtempSync(join(tmpdir(), "wao-lane-cost-render-"));
  const runDir = join(dir, "runs");
  const consultsDir = join(dir, "consults");
  try {
    mkdirSync(consultsDir, { recursive: true });
    // 三条已落地谱系：两条有完整用量（中位数为两数均值），一条缺用量
    // small #1: fresh=1_000_000, cached=10_000_000, duration=10m
    // small #2: fresh=1_400_000, cached=26_000_000, duration=36m
    // => median fresh=1_200_000 (1.2M), cached=18_000_000 (18M), duration=23m
    // medium #3: missing usage, duration=50m
    // total median fresh=1.2M, cached=18M (missingUsage=1), duration median (10,36,50)=36m
    writeJsonl(runDir, "run_r1", [
      deliveryStartedLine("run_r1", "lane-x", "2026-12-11T07:00:00.000Z", { backend: "claude-code" }),
      metricsLine("run_r1", "lane-x", "2026-12-11T07:09:00.000Z",
        { input: 800_000, cacheRead: 10_000_000, output: 200_000, total: 11_000_000 }, { backend: "claude-code" }),
      stateLine("run_r1", "lane-x", "2026-12-11T07:10:00.000Z", "running", "completed", "done"),
      ...deliveryLines("run_r1", "lane-x", "2026-12-11T07:11:00.000Z", { verdict: "accepted" }),
    ]);
    writeJsonl(runDir, "run_r2", [
      deliveryStartedLine("run_r2", "lane-x", "2026-12-11T08:00:00.000Z", { backend: "claude-code" }),
      metricsLine("run_r2", "lane-x", "2026-12-11T08:35:00.000Z",
        { input: 1_100_000, cacheRead: 26_000_000, output: 300_000, total: 27_400_000 }, { backend: "claude-code" }),
      stateLine("run_r2", "lane-x", "2026-12-11T08:36:00.000Z", "running", "completed", "done"),
      ...deliveryLines("run_r2", "lane-x", "2026-12-11T08:37:00.000Z", { verdict: "accepted" }),
    ]);
    writeJsonl(runDir, "run_r3", [
      deliveryStartedLine("run_r3", "lane-x", "2026-12-11T09:00:00.000Z", { backend: "claude-code" }),
      stateLine("run_r3", "lane-x", "2026-12-11T09:50:00.000Z", "running", "completed", "done"),
      ...deliveryLines("run_r3", "lane-x", "2026-12-11T09:51:00.000Z",
        { changedFiles: ["a.js", "b.js", "c.js", "d.js"], verdict: "accepted" }),
    ]);

    const { runs } = await collectRunFacts({ runDir });
    const { lineages } = buildLineages({ runs, consults: [] });
    const code = summarizeCodeLineages(lineages);

    const text = renderLaneStats({
      codeStats: code,
      skipped: { unreadable: 0, relationIncomplete: 0, transcriptIncomplete: 0, unattachedConsults: 0 },
      consults: [],
      standaloneReviews: [],
      lanes: {},
      proxies: {},
      candidates: { writeCode: [], writeCodeUncomparable: [], firstFix: [], pass: [] },
    });

    assert.ok(text.includes("小（1–3 文件）"), "应包含小文件档");
    assert.ok(text.includes("小（1–3 文件）：") && text.includes("落地花费中位（n=2）新 1.2M · 缓存 18M，用时中位（n=2）23m"),
      `小改动行花费与用时应匹配：\n${text}`);
    assert.ok(text.includes("中（4–10 文件）：") && text.includes("落地花费中位（n=0）-；缺用量 1，用时中位（n=1）50m"),
      `中改动全缺用量时应带 n=0 与缺用量：\n${text}`);
    assert.ok(text.includes("大（>10 文件）：") && text.includes("落地花费中位（n=0）-，用时中位（n=0）-"),
      `大改动无样本时也应带 n=0：\n${text}`);
    assert.ok(text.includes("合计：") && text.includes("落地花费中位（n=2）新 1.2M · 缓存 18M；缺用量 1，用时中位（n=3）36m"),
      `合计行花费与用时样本数应各自带 n：\n${text}`);

    const cliJson = JSON.parse(execFileSync(
      process.execPath,
      ["scripts/lane-stats-cli.mjs", "--run-dir", runDir, "--since", "2026-12-10", consultsDir, "--json"],
      { encoding: "utf8" },
    ));
    const cliText = execFileSync(
      process.execPath,
      ["scripts/lane-stats-cli.mjs", "--run-dir", runDir, "--since", "2026-12-10", consultsDir],
      { encoding: "utf8" },
    );

    assert.equal(cliText.replace(/\r?\n$/, ""), text, "CLI 文本输出与 renderLaneStats 一致");
    assert.deepEqual(cliJson.code.lineages, [
      {
        rootRunId: "run_r1", lane: "lane-x", sizeTier: "small", accepted: true, rounds: 1,
        freshTokens: 1_000_000, cachedTokens: 10_000_000, missingUsage: false, durationMs: 10 * 60_000,
      },
      {
        rootRunId: "run_r2", lane: "lane-x", sizeTier: "small", accepted: true, rounds: 1,
        freshTokens: 1_400_000, cachedTokens: 26_000_000, missingUsage: false, durationMs: 36 * 60_000,
      },
      {
        rootRunId: "run_r3", lane: "lane-x", sizeTier: "medium", accepted: true, rounds: 1,
        freshTokens: null, cachedTokens: null, missingUsage: true, durationMs: 50 * 60_000,
      },
    ]);
    assert.equal(cliJson.code.lanes["lane-x"].small.medianFreshTokens, 1_200_000);
    assert.equal(cliJson.code.lanes["lane-x"].small.medianCachedTokens, 18_000_000);
    assert.equal(cliJson.code.lanes["lane-x"].small.usageSamples, 2);
    assert.equal(cliJson.code.lanes["lane-x"].small.missingUsage, 0);
    assert.equal(cliJson.code.lanes["lane-x"].small.medianDurationMs, 23 * 60_000);
    assert.equal(cliJson.code.lanes["lane-x"].small.durationSamples, 2);
    assert.equal(cliJson.code.lanes["lane-x"].medium.usageSamples, 0);
    assert.equal(cliJson.code.lanes["lane-x"].medium.missingUsage, 1);
    assert.equal(cliJson.code.lanes["lane-x"].total.medianFreshTokens, 1_200_000);
    assert.equal(cliJson.code.lanes["lane-x"].total.medianCachedTokens, 18_000_000);
    assert.equal(cliJson.code.lanes["lane-x"].total.usageSamples, 2);
    assert.equal(cliJson.code.lanes["lane-x"].total.missingUsage, 1);
    assert.equal(cliJson.code.lanes["lane-x"].total.medianDurationMs, 36 * 60_000);
    assert.equal(cliJson.code.lanes["lane-x"].total.durationSamples, 3);
  } finally { cleanupDir(dir); }
});

test("第 315 批：zcode session 口径续接保留 cacheRead 增量，run/session 混合超过半数为 0 时中位为 0", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-cost-zcode-session-"));
  const runDir = join(dir, "runs");
  try {
    // 1. session 口径续接两轮且都有 cacheRead：轮 1=2000，轮 2 累计=7000 => 增量=5000，谱系合计=7000
    writeJsonl(runDir, "run_zs_pos_r1", [
      deliveryStartedLine("run_zs_pos_r1", "glm-flash", "2026-12-08T01:00:00.000Z", { backend: "zcode" }),
      sessionReuseLine("run_zs_pos_r1", "glm-flash", "2026-12-08T01:00:01.000Z", "run_zs_pos_r1", "first"),
      envelope("run_zs_pos_r1", "glm-flash", "session.created", "2026-12-08T01:00:02.000Z", { backendSessionId: "sess_glm_1" }),
      metricsLine("run_zs_pos_r1", "glm-flash", "2026-12-08T01:04:00.000Z",
        { input: 1000, cacheRead: 2000, output: 200, reasoning: 50 }, { backend: "zcode", usageScope: "session" }),
      stateLine("run_zs_pos_r1", "glm-flash", "2026-12-08T01:05:00.000Z", "running", "completed", "done"),
      ...deliveryLines("run_zs_pos_r1", "glm-flash", "2026-12-08T01:06:00.000Z", { verdict: "rejected" }),
    ]);
    writeJsonl(runDir, "run_zs_pos_r2", [
      submittedLine("run_zs_pos_r2", "glm-flash", "2026-12-08T01:10:00.000Z", { parentRunId: "run_zs_pos_r1", rootRunId: "run_zs_pos_r1" }),
      stateLine("run_zs_pos_r2", "glm-flash", "2026-12-08T01:10:01.000Z", null, "pending", "background_spawned"),
      sessionReuseLine("run_zs_pos_r2", "glm-flash", "2026-12-08T01:10:02.000Z", "run_zs_pos_r1", "resume"),
      deliveryStartedLine("run_zs_pos_r2", "glm-flash", "2026-12-08T01:10:05.000Z", { backend: "zcode" }),
      envelope("run_zs_pos_r2", "glm-flash", "session.created", "2026-12-08T01:10:06.000Z", { backendSessionId: "sess_glm_1" }),
      metricsLine("run_zs_pos_r2", "glm-flash", "2026-12-08T01:14:00.000Z",
        { input: 2500, cacheRead: 7000, output: 500, reasoning: 150 }, { backend: "zcode", usageScope: "session" }),
      stateLine("run_zs_pos_r2", "glm-flash", "2026-12-08T01:15:00.000Z", "running", "completed", "done"),
      ...deliveryLines("run_zs_pos_r2", "glm-flash", "2026-12-08T01:16:00.000Z", { verdict: "accepted" }),
    ]);

    // 2. run 口径（step-finish）带缓存命中：cached=6000
    writeJsonl(runDir, "run_zr_pos", [
      deliveryStartedLine("run_zr_pos", "glm-flash", "2026-12-14T01:00:00.000Z", { backend: "zcode" }),
      metricsLine("run_zr_pos", "glm-flash", "2026-12-14T01:04:00.000Z",
        { input: 1000, cacheRead: 6000, output: 300, reasoning: 100 }, { backend: "zcode", usageScope: "run" }),
      stateLine("run_zr_pos", "glm-flash", "2026-12-14T01:05:00.000Z", "running", "completed", "done"),
      ...deliveryLines("run_zr_pos", "glm-flash", "2026-12-14T01:06:00.000Z", { verdict: "accepted" }),
    ]);

    // 3~5. 三条早期 session 口径无缓存命中（cacheRead=0，超过半数）
    for (let k = 1; k <= 3; k += 1) {
      const id = `run_zs_zero_${k}`;
      writeJsonl(runDir, id, [
        deliveryStartedLine(id, "glm-flash", `2026-12-0${k}T02:00:00.000Z`, { backend: "zcode" }),
        metricsLine(id, "glm-flash", `2026-12-0${k}T02:04:00.000Z`,
          { input: 1000, cacheRead: 0, output: 200, reasoning: 50 }, { backend: "zcode", usageScope: "session" }),
        stateLine(id, "glm-flash", `2026-12-0${k}T02:05:00.000Z`, "running", "completed", "done"),
        ...deliveryLines(id, "glm-flash", `2026-12-0${k}T02:06:00.000Z`, { verdict: "accepted" }),
      ]);
    }

    const { runs } = await collectRunFacts({ runDir });
    const { lineages } = buildLineages({ runs, consults: [] });
    const summary = summarizeCodeLineages(lineages);

    const sessionPos = summary.lineages.find((l) => l.rootRunId === "run_zs_pos_r1");
    assert.equal(sessionPos.cachedTokens, 7000, "session 口径续接保留并按增量正确还原 cacheRead=7000");
    assert.equal(sessionPos.freshTokens, 3150, "zcode outputIncludesReasoning=unknown 保守加上 reasoning");

    const runPos = summary.lineages.find((l) => l.rootRunId === "run_zr_pos");
    assert.equal(runPos.cachedTokens, 6000);
    assert.equal(runPos.freshTokens, 1400);

    // 5 条落地谱系缓存分别为 [0, 0, 0, 6000, 7000] => 中位数为 0，n=5
    assert.equal(summary.lanes["glm-flash"].total.usageSamples, 5);
    assert.equal(summary.lanes["glm-flash"].total.medianCachedTokens, 0);
  } finally { cleanupDir(dir); }
});

test("第 316 批：审查覆盖（有/无绑定审查、多席位、续修轮被审、无席位绑定也算覆盖、已拒收不计、原型键安全）", () => {
  const mediumFiles = ["src/m1.js", "src/m2.js", "src/m3.js", "src/m4.js"];
  const largeFiles = Array.from({ length: 11 }, (_, i) => `src/l${i + 1}.js`);
  const runs = runsOf(
    // hydrogen：2 条小改动已落地谱系，没有任何绑定审查（只有方案会审与无关运行会审）。
    runFact("run_h1", { lane: "hydrogen", dispatchAt: "2026-12-10T01:00:00.000Z", decision: "accepted" }),
    runFact("run_h2", { lane: "hydrogen", dispatchAt: "2026-12-10T02:00:00.000Z", decision: "accepted" }),
    // deepseek-flash：
    //   1) small #1（根轮被 sol + opus + sonnet 多席位审 1 场，且同场重复 sol 不双计）
    runFact("run_df1", { lane: "deepseek-flash", dispatchAt: "2026-12-10T03:00:00.000Z", decision: "accepted" }),
    //   2) small #2（根轮没绑审查，仅续修轮被 sol + opus 审 1 场 → 也算覆盖）
    runFact("run_df2_root", { lane: "deepseek-flash", dispatchAt: "2026-12-10T04:00:00.000Z", decision: "rejected", verification: "failed" }),
    runFact("run_df2_child", {
      lane: "deepseek-flash", rootRunId: "run_df2_root", parentRunId: "run_df2_root", parentEdge: "proven",
      dispatchAt: "2026-12-10T05:00:00.000Z", decision: "accepted",
    }),
    //   3) small #3（已落地、无任何绑定审查）
    runFact("run_df3", { lane: "deepseek-flash", dispatchAt: "2026-12-10T06:00:00.000Z", decision: "accepted" }),
    //   4) small #4（已拒收谱系，虽然绑定了 kimi 审查，但未落地不进审查覆盖分子或席位场次）
    runFact("run_df_rej", { lane: "deepseek-flash", dispatchAt: "2026-12-10T07:00:00.000Z", decision: "rejected", verification: "failed" }),
    //   5) medium #1（两轮分别开 2 场会审，sol 各审 1 场共 2 场）
    runFact("run_df4_root", { lane: "deepseek-flash", dispatchAt: "2026-12-10T08:00:00.000Z", decision: "rejected", verification: "failed", changedFiles: mediumFiles }),
    runFact("run_df4_child", {
      lane: "deepseek-flash", rootRunId: "run_df4_root", parentRunId: "run_df4_root", parentEdge: "proven",
      dispatchAt: "2026-12-10T09:00:00.000Z", decision: "accepted", changedFiles: mediumFiles,
    }),
    //   6) large #1（有 --reviewed-run 绑定记录但整场没有可计数席位 → 覆盖分子算 1/1 且无席位场次）
    runFact("run_df_empty", { lane: "deepseek-flash", dispatchAt: "2026-12-10T09:30:00.000Z", decision: "accepted", changedFiles: largeFiles }),
    //   7) unknown #1（整条无 changedFiles 事实，被 constructor / __proto__ 席位审查）
    runFact("run_df5_unk", { lane: "deepseek-flash", dispatchAt: "2026-12-10T10:00:00.000Z", decision: "accepted", changedFiles: null }),
  );
  const consults = [
    consultOf("c_plan", null, [seat("sol", "PASS")]),
    consultOf("c_other", "run_not_in_runs", [seat("sol", "PASS")]),
    consultOf("c_df1", "run_df1", [
      seat("sonnet", "PASS"), seat("opus", "PASS_WITH_NOTES"), seat("sol", "PASS"), seat("sol", "PASS_WITH_NOTES"),
    ]),
    consultOf("c_df2_child", "run_df2_child", [seat("opus", "PASS"), seat("sol", null)]),
    consultOf("c_df_empty", "run_df_empty", []),
    consultOf("c_df_rej", "run_df_rej", [seat("kimi", "FIX_FIRST")]),
    consultOf("c_df4_a", "run_df4_root", [seat("sol", "FIX_FIRST", "2026-12-10T08:30:00.000Z")]),
    consultOf("c_df4_b", "run_df4_child", [seat("sol", "PASS")]),
    consultOf("c_df5_proto", "run_df5_unk", [seat("constructor", "PASS"), seat("__proto__", "PASS")]),
  ];

  const { lineages } = buildLineages({ runs, consults });
  const code = summarizeCodeLineages(lineages);

  const hy = code.lanes.hydrogen;
  assert.equal(hy.small.accepted, 2);
  assert.equal(hy.small.reviewedAccepted, 0);
  assert.deepEqual(hy.small.reviewedBySeat, {});
  assert.equal(hy.total.accepted, 2);
  assert.equal(hy.total.reviewedAccepted, 0);
  assert.deepEqual(hy.total.reviewedBySeat, {});

  const df = code.lanes["deepseek-flash"];
  assert.equal(df.small.lineages, 4, "3 条已落地 + 1 条已拒收");
  assert.equal(df.small.accepted, 3);
  assert.equal(df.small.reviewedAccepted, 2, "run_df1 + 续修轮被审的 run_df2；无绑定与已拒收不计");
  assert.deepEqual(df.small.reviewedBySeat, { opus: 2, sol: 2, sonnet: 1 });
  assert.equal(df.medium.accepted, 1);
  assert.equal(df.medium.reviewedAccepted, 1);
  assert.deepEqual(df.medium.reviewedBySeat, { sol: 2 });
  assert.equal(df.large.accepted, 1);
  assert.equal(df.large.reviewedAccepted, 1, "整场没有可计数席位但带 --reviewed-run 绑定时仍算覆盖");
  assert.deepEqual(df.large.reviewedBySeat, {}, "没有有效席位时席位场次为空");
  assert.equal(df.unknown.accepted, 1);
  assert.equal(df.unknown.reviewedAccepted, 1);
  assert.equal(df.unknown.reviewedBySeat.constructor, 1);
  assert.equal(df.unknown.reviewedBySeat.__proto__, 1);
  assert.equal(df.total.accepted, 6);
  assert.equal(df.total.reviewedAccepted, 5);
  assert.equal(df.total.reviewedBySeat.sol, 4);
  assert.equal(df.total.reviewedBySeat.opus, 2);
  assert.equal(df.total.reviewedBySeat.sonnet, 1);
  assert.equal(df.total.reviewedBySeat.kimi, undefined, "已拒收谱系的审查不进已落地覆盖");

  const text = renderLaneStats({
    codeStats: code,
    skipped: {},
    consults: [],
    standaloneReviews: [],
    lanes: {},
    proxies: {},
    candidates: { writeCode: [], writeCodeUncomparable: [], firstFix: [], pass: [] },
  });
  assert.match(text, /^写代码（按谱系；归属于根运行的车道；审查覆盖斜杠两边是谱系数，括号内是各车道参与的会审场次，同场同车道算一次）$/m);
  const hyBlock = text.slice(text.indexOf("\nhydrogen\n"), text.indexOf("\n会审席位"));
  const dfBlock = text.slice(text.indexOf("\ndeepseek-flash\n"), text.indexOf("\nhydrogen\n"));
  assert.match(hyBlock, /小（1–3 文件）：[^\n]*审查覆盖 0\/2(?!（)/);
  assert.match(hyBlock, /中（4–10 文件）：[^\n]*审查覆盖 0\/0(?!（)/);
  assert.match(hyBlock, /大（>10 文件）：[^\n]*审查覆盖 0\/0(?!（)/);
  assert.match(hyBlock, /合计：[^\n]*审查覆盖 0\/2(?!（)/);
  assert.match(dfBlock, /小（1–3 文件）：[^\n]*审查覆盖 2\/3（opus 2 · sol 2 · sonnet 1）/);
  assert.match(dfBlock, /中（4–10 文件）：[^\n]*审查覆盖 1\/1（sol 2）/);
  assert.match(dfBlock, /大（>10 文件）：[^\n]*审查覆盖 1\/1(?!（)/);
  assert.match(dfBlock, /规模未知：[^\n]*审查覆盖 1\/1（__proto__ 1 · constructor 1）/);
  assert.match(dfBlock, /合计：[^\n]*审查覆盖 5\/6（sol 4 · opus 2 · __proto__ 1 · constructor 1 · sonnet 1）/);
});

test("第 316 批 CLI：窗口外会审记录仍参与审查覆盖归属，文本与 --json 一致", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lane-cov-cli-"));
  const runDir = join(dir, "runs");
  const consultsDir = join(dir, "consults");
  try {
    mkdirSync(runDir, { recursive: true });
    mkdirSync(consultsDir, { recursive: true });

    // lane-cov（全部根运行在 2026-12-05 ~ 2026-12-10 窗内）：
    //   1) small #1（根轮在窗后 2026-12-20 被 sol + opus 审）
    writeJsonl(runDir, "run_cov_s1", [
      deliveryStartedLine("run_cov_s1", "lane-cov", "2026-12-05T01:00:00.000Z"),
      ...deliveryLines("run_cov_s1", "lane-cov", "2026-12-05T01:05:00.000Z", { verdict: "accepted" }),
      stateLine("run_cov_s1", "lane-cov", "2026-12-05T01:06:00.000Z", "running", "completed", "done"),
    ]);
    //   2) small #2（根轮没绑审查；续修轮在窗前时间 2026-11-25 的会审记录里被 sol + sonnet 审）
    writeJsonl(runDir, "run_cov_s2_root", [
      deliveryStartedLine("run_cov_s2_root", "lane-cov", "2026-12-06T01:00:00.000Z"),
      sessionReuseLine("run_cov_s2_root", "lane-cov", "2026-12-06T01:00:01.000Z", "run_cov_s2_root", "first"),
      ...deliveryLines("run_cov_s2_root", "lane-cov", "2026-12-06T01:05:00.000Z", { verdict: "rejected" }),
      stateLine("run_cov_s2_root", "lane-cov", "2026-12-06T01:06:00.000Z", "running", "completed", "done"),
    ]);
    writeJsonl(runDir, "run_cov_s2_child", [
      submittedLine("run_cov_s2_child", "lane-cov", "2026-12-06T02:00:00.000Z", {
        parentRunId: "run_cov_s2_root", rootRunId: "run_cov_s2_root",
      }),
      stateLine("run_cov_s2_child", "lane-cov", "2026-12-06T02:00:01.000Z", null, "pending", "background_spawned"),
      sessionReuseLine("run_cov_s2_child", "lane-cov", "2026-12-06T02:00:02.000Z", "run_cov_s2_root", "resume"),
      deliveryStartedLine("run_cov_s2_child", "lane-cov", "2026-12-06T02:00:05.000Z"),
      ...deliveryLines("run_cov_s2_child", "lane-cov", "2026-12-06T02:05:00.000Z", { verdict: "accepted" }),
      stateLine("run_cov_s2_child", "lane-cov", "2026-12-06T02:06:00.000Z", "running", "completed", "done"),
    ]);
    //   3) medium #1（无绑定审查）
    writeJsonl(runDir, "run_cov_m1", [
      deliveryStartedLine("run_cov_m1", "lane-cov", "2026-12-07T01:00:00.000Z"),
      ...deliveryLines("run_cov_m1", "lane-cov", "2026-12-07T01:05:00.000Z", {
        changedFiles: ["a.js", "b.js", "c.js", "d.js"], verdict: "accepted",
      }),
      stateLine("run_cov_m1", "lane-cov", "2026-12-07T01:06:00.000Z", "running", "completed", "done"),
    ]);
    // lane-none：1 条已落地谱系，无绑定审查
    writeJsonl(runDir, "run_none_1", [
      deliveryStartedLine("run_none_1", "lane-none", "2026-12-08T01:00:00.000Z"),
      ...deliveryLines("run_none_1", "lane-none", "2026-12-08T01:05:00.000Z", { verdict: "accepted" }),
      stateLine("run_none_1", "lane-none", "2026-12-08T01:06:00.000Z", "running", "completed", "done"),
    ]);

    // 席位转录 + 两条均落在窗口外（--since 2026-12-01 --until 2026-12-15）的会审记录
    for (const [seatId, seatLane] of [
      ["seat_s1_sol", "sol"], ["seat_s1_opus", "opus"], ["seat_s2_sol", "sol"], ["seat_s2_sonnet", "sonnet"],
    ]) {
      writeJsonl(runDir, seatId, [
        startedLine(seatId, seatLane, "2026-12-05T02:00:00.000Z"),
        replyLine(seatId, seatLane, "2026-12-05T02:01:00.000Z", "Q1: PASS\n通过"),
        stateLine(seatId, seatLane, "2026-12-05T02:02:00.000Z", "running", "completed", "done"),
      ]);
    }
    writeFileSync(join(consultsDir, "consult_after.json"), JSON.stringify({
      consultId: "consult_after",
      createdAt: "2026-12-20T08:00:00.000Z", // 晚于 --until
      reviewedRunId: "run_cov_s1",
      declaredFields: { Q1: MERGE_Q1 },
      seats: [{ agentId: "sol", runId: "seat_s1_sol" }, { agentId: "opus", runId: "seat_s1_opus" }],
    }));
    writeFileSync(join(consultsDir, "consult_before.json"), JSON.stringify({
      consultId: "consult_before",
      createdAt: "2026-11-25T08:00:00.000Z", // 早于 --since
      reviewedRunId: "run_cov_s2_child",
      declaredFields: { Q1: MERGE_Q1 },
      seats: [{ agentId: "sol", runId: "seat_s2_sol" }, { agentId: "sonnet", runId: "seat_s2_sonnet" }],
    }));

    const baseArgs = ["scripts/lane-stats-cli.mjs", "--run-dir", runDir, "--since", "2026-12-01", "--until", "2026-12-15", consultsDir];
    const cliJson = JSON.parse(execFileSync(process.execPath, [...baseArgs, "--json"], { encoding: "utf8" }));
    const cliText = execFileSync(process.execPath, baseArgs, { encoding: "utf8" });

    assert.equal(cliJson.seats.consults, 0, "会审席位段受 --since/--until 截断");
    const cov = cliJson.code.lanes["lane-cov"];
    assert.equal(cov.small.accepted, 2);
    assert.equal(cov.small.reviewedAccepted, 2);
    assert.deepEqual(cov.small.reviewedBySeat, { sol: 2, opus: 1, sonnet: 1 });
    assert.equal(cov.medium.accepted, 1);
    assert.equal(cov.medium.reviewedAccepted, 0);
    assert.deepEqual(cov.medium.reviewedBySeat, {});
    assert.equal(cov.large.accepted, 0);
    assert.equal(cov.large.reviewedAccepted, 0);
    assert.deepEqual(cov.large.reviewedBySeat, {});
    assert.equal(cov.total.accepted, 3);
    assert.equal(cov.total.reviewedAccepted, 2);
    assert.deepEqual(cov.total.reviewedBySeat, { sol: 2, opus: 1, sonnet: 1 });

    const none = cliJson.code.lanes["lane-none"];
    assert.equal(none.small.accepted, 1);
    assert.equal(none.small.reviewedAccepted, 0);
    assert.deepEqual(none.small.reviewedBySeat, {});
    assert.equal(none.total.accepted, 1);
    assert.equal(none.total.reviewedAccepted, 0);
    assert.deepEqual(none.total.reviewedBySeat, {});

    const covBlock = cliText.slice(cliText.indexOf("lane-cov"), cliText.indexOf("lane-none"));
    const noneBlock = cliText.slice(cliText.indexOf("lane-none"), cliText.indexOf("会审席位"));
    assert.match(covBlock, /小（1–3 文件）：[^\n]*审查覆盖 2\/2（sol 2 · opus 1 · sonnet 1）/);
    assert.match(covBlock, /中（4–10 文件）：[^\n]*审查覆盖 0\/1(?!（)/);
    assert.match(covBlock, /大（>10 文件）：[^\n]*审查覆盖 0\/0(?!（)/);
    assert.match(covBlock, /合计：[^\n]*审查覆盖 2\/3（sol 2 · opus 1 · sonnet 1）/);
    assert.match(noneBlock, /小（1–3 文件）：[^\n]*审查覆盖 0\/1(?!（)/);
    assert.match(noneBlock, /合计：[^\n]*审查覆盖 0\/1(?!（)/);
  } finally { cleanupDir(dir); }
});

test("第 320 批：formatTokensShort 四舍五入到 1000 进到上一单位，其余现有输出不变", () => {
  // 进位边界（任务书四项 + 邻近值）
  assert.equal(formatTokensShort(999.4), "999");
  assert.equal(formatTokensShort(999.5), "1K");
  assert.equal(formatTokensShort(999_499), "999K");
  assert.equal(formatTokensShort(999_500), "1M");
  assert.equal(formatTokensShort(999_999), "1M");
  assert.equal(formatTokensShort(999_499_999), "999M");
  assert.equal(formatTokensShort(999_500_000), "1B");
  assert.equal(formatTokensShort(1_000_000_000), "1B");
  assert.equal(formatTokensShort(999_500_000_000), "1000B");

  // 现有口径与无效值保持不变
  assert.equal(formatTokensShort(0), "0");
  assert.equal(formatTokensShort(850), "850");
  assert.equal(formatTokensShort(1500), "1.5K");
  assert.equal(formatTokensShort(123_000), "123K");
  assert.equal(formatTokensShort(1_240_000), "1.2M");
  assert.equal(formatTokensShort(18_400_000), "18M");
  assert.equal(formatTokensShort(-1), "-");
  assert.equal(formatTokensShort(Number.NaN), "-");
  assert.equal(formatTokensShort(null), "-");
});


