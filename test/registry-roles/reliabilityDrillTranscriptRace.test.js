// test/registry-roles/reliabilityDrillTranscriptRace.test.js
//
// 2026-09-22 审计收口回归钉：交错发布误删证据（drill 转录清理）。
//
// 审计重放的漏洞（已实证，不再论证）：旧版发布路径在写盘后按【进程内】summary
// 的引用集清理 runs/reliability/，与其他发布者不协调——
//   A 写 summary（引用 run_a）→ B 写 summary（引用 run_b）并清理 run_a
//   → A 恢复清理删除 run_b ⇒ 磁盘上最终 summary 引用的 run_b 不存在。
//   B 写完 summary 后中断、A 再恢复清理亦复现。
// 根修：发布路径零删除（run-reliability.mjs 只写不删，结构钉在
// reliabilityCertification.test.js）；删除唯一入口 = sweepStaleDrillTranscripts
// （显式维护步骤），删除前重新读取磁盘上的当前 summary，只删「未被任何条目
// 引用 且 超过年龄阈值」的转录。
//
// 本文件三条行为钉（必须能红——变异验证记录见交付汇报）：
//   ① 审计反例重放（交错发布）：A 写→B 写→B 清→A 恢复清；
//   ② 审计反例重放（中断变体）：B 写完 summary 即中断，A 再收尾；
//   ③ 防退化：零删除不得退化成"永不清理"——超龄未引用会被维护步骤删除，
//      被引用的绝不删。
//
// 纪律：真实临时文件系统重放（mkdtemp + 真写盘），publish 复刻 run-reliability
// 的写盘序列（守卫 fresh → prior 悬空置 null → merge → summarize → write），
// 全部经 scripts/reliability 真实函数，不 mock 判定内核。

import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, utimesSync, readFileSync, readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// 第 219 批（TD-370）：台账发布的独占锁（命名管道锁 + 同目录临时文件 rename）+ 台账
// 读取（只有 ENOENT 算空台账；占用有界重试；读不出/解析失败 → 不发布）。
import {
  SummaryLedgerReadError,
  cleanupStaleSummaryTemps,
  readPriorSummaryCases,
  summaryPublishLockName,
  summaryTempFilePrefix,
  withSummaryPublishLock,
  writeSummaryAtomic,
} from "../../scripts/reliability/publish.mjs";
import {
  drillTranscriptsDir,
  collectReferencedDrillRunIds,
  missingDrillTranscripts,
  nullUnresolvableDrillRunIds,
  sweepStaleDrillTranscripts,
  DEFAULT_STALE_DRILL_TRANSCRIPT_AGE_MS,
} from "../../scripts/reliability/drillEvidence.mjs";
import { summarizeCertification, mergeCaseResults } from "../../scripts/reliability/certification.mjs";

// —— 夹具 ——

// 认证 case（判定字段与本钉无关——只消费 executionProfile.drillRunIds）。
// 同一 caseId 模拟"并发重认证同一 lane"：后写者在 merge 中覆盖前者。
function certCase(caseId, runId) {
  return {
    caseId,
    agentId: "auditor",
    backend: "zcode",
    providerID: "deepseek",
    modelId: "deepseek-v3.2",
    providerKey: null,
    requiredCategories: ["core"],
    drills: ["sentinel"],
    profile: "full",
    checks: [],
    lastHealthyRunAt: null,
    executionProfile: {
      modelId: "deepseek-v3.2",
      providerID: "deepseek",
      providerKey: null,
      effort: "high",
      runtime: { node: "v22.23.1", verified: true },
      codeRef: "0123456789abcdef",
      capturedAt: "2026-09-22T00:00:00.000Z",
      drillRunIds: { sentinel: runId, scorecard: null },
    },
  };
}

// 复刻 run-reliability.mjs 的发布序列（守卫 fresh → prior 悬空置 null → merge →
// summarize → 写盘）。返回进程内 summary 副本——【旧版清理的依据，审计反例中的
// "旧快照"】；新版发布路径到此为止，零删除。
// 第 219 批（TD-370）：写盘同样经独占锁 + 原子写（与入口一致）；priorCases 仍是
// 调用方显式传入的旧快照——这正是审计反例要重放的并发窗口，锁只保证写不交错。
async function publishCase({ transcriptsDir, summaryPath, priorCases, freshCases }) {
  const freshRunIds = collectReferencedDrillRunIds({ cases: freshCases });
  const missing = missingDrillTranscripts(freshRunIds, transcriptsDir);
  if (missing.length > 0) {
    throw new Error(`publish guard rejected (dangling fresh ids): ${missing.join(", ")}`);
  }
  return withSummaryPublishLock(summaryPath, async () => {
    const merged = mergeCaseResults(priorCases, freshCases);
    const { cases } = nullUnresolvableDrillRunIds(merged, { transcriptsDir });
    const summary = summarizeCertification(cases);
    await writeSummaryAtomic(summaryPath, summary);
    return summary;
  });
}

// 硬禁令断言：磁盘上【最终】summary 引用的每个转录都必须存在。
function assertDiskSummaryRefsResolvable(summaryPath, transcriptsDir, label) {
  const disk = JSON.parse(readFileSync(summaryPath, "utf8"));
  const refs = collectReferencedDrillRunIds(disk);
  assert.ok(refs.length > 0, `${label}: 前置自检——磁盘 summary 确实引用了转录（否则本钉空转）`);
  assert.deepEqual(
    missingDrillTranscripts(refs, transcriptsDir),
    [],
    `${label}: 磁盘最终 summary 引用的每个转录都必须存在（审计硬禁令：summary 引用已删除的证据）`,
  );
  return disk;
}

function setupStage() {
  const dir = mkdtempSync(join(tmpdir(), "wao-td186-race-"));
  const runsRoot = join(dir, "runs");
  const transcriptsDir = drillTranscriptsDir(runsRoot);
  mkdirSync(transcriptsDir, { recursive: true });
  const summaryPath = join(runsRoot, "reliability-summary.json");
  const now = Date.now();
  // 把转录 mtime 拨到【阈值之外 1 天】：年龄闸救不了任何文件，"是否被磁盘 summary
  // 引用"是唯一防线——变异（删除不重读磁盘 summary）必须直接红，不被年龄闸掩盖。
  const beyondAge = new Date(now - DEFAULT_STALE_DRILL_TRANSCRIPT_AGE_MS - 24 * 60 * 60 * 1000);
  return { dir, runsRoot, transcriptsDir, summaryPath, now, beyondAge };
}

function writeTranscript(transcriptsDir, runId, mtime) {
  const p = join(transcriptsDir, `${runId}.jsonl`);
  writeFileSync(p, `{"runId":"${runId}"}\n`, "utf8");
  if (mtime) utimesSync(p, mtime, mtime);
  return p;
}

// —— 钉①：审计反例重放（交错发布）——

test("审计反例钉①（交错发布）: A 写→B 写→B 清→A 恢复清——最终 summary 引用的转录全部在场", async () => {
  const { dir, transcriptsDir, summaryPath, now, beyondAge } = setupStage();
  try {
    writeTranscript(transcriptsDir, "run_a", beyondAge);
    writeTranscript(transcriptsDir, "run_b", beyondAge);

    // A、B 并发起跑：各自启动时读到的磁盘 prior 相同（空）——A 先收尾写盘。
    const priorAtStart = [];
    // A 收尾：写 summary_A（引用 run_a）。发布路径零删除——A 不清理。
    const summaryA = await publishCase({
      transcriptsDir, summaryPath,
      priorCases: priorAtStart,
      freshCases: [certCase("auditor+effort-high", "run_a")],
    });
    // B 收尾：写 summary_B（引用 run_b；同 caseId 重认证，覆盖 A 的 case——
    // 此刻磁盘 summary 只引用 run_b）。
    await publishCase({
      transcriptsDir, summaryPath,
      priorCases: priorAtStart,
      freshCases: [certCase("auditor+effort-high", "run_b")],
    });

    // 反例活性自检（非被测行为）：A 的进程内旧快照不含 run_b——旧版算法
    // （按进程内快照清理）在本夹具上必删 run_b，证明本钉针对的反例是活的。
    assert.equal(
      collectReferencedDrillRunIds(summaryA).includes("run_b"), false,
      "夹具活性：A 的旧快照不含 run_b（旧版 A 恢复清理必删它——反例在场）",
    );

    // B 的清理步骤 + A 恢复执行的清理步骤：新版里两者都是同一个显式维护 sweep，
    // 删除决策只看【删除时刻磁盘上的 summary】（此刻 = summary_B，引用 run_b）。
    sweepStaleDrillTranscripts(transcriptsDir, summaryPath, { now });
    sweepStaleDrillTranscripts(transcriptsDir, summaryPath, { now });

    const disk = assertDiskSummaryRefsResolvable(summaryPath, transcriptsDir, "交错发布");
    assert.deepEqual(collectReferencedDrillRunIds(disk), ["run_b"],
      "磁盘最终 summary 引用 run_b（B 后写覆盖同 caseId）");
    assert.equal(existsSync(join(transcriptsDir, "run_b.jsonl")), true,
      "run_b 在场（旧版：A 恢复清理按旧快照删掉它 ⇒ summary 引用已删除证据）");
    assert.equal(existsSync(join(transcriptsDir, "run_a.jsonl")), false,
      "run_a 未被引用且超龄——维护步骤确实清理（零删除不等于永不清理）");
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

// —— 钉②：审计反例重放（中断变体）——

test("审计反例钉②（中断变体）: B 写完 summary 即中断，A 再收尾——最终 summary 引用的转录全部在场", async () => {
  const { dir, transcriptsDir, summaryPath, now, beyondAge } = setupStage();
  try {
    writeTranscript(transcriptsDir, "run_a", beyondAge);
    writeTranscript(transcriptsDir, "run_b", beyondAge);

    const priorAtStart = [];
    // A 收尾：写 summary_A（引用 run_a）。
    const summaryA = await publishCase({
      transcriptsDir, summaryPath,
      priorCases: priorAtStart,
      freshCases: [certCase("auditor+effort-high", "run_a")],
    });
    // B 收尾：写 summary_B（引用 run_b）——随后【中断】：不再执行任何步骤
    // （旧版的 B 进程内清理没有发生）。
    await publishCase({
      transcriptsDir, summaryPath,
      priorCases: priorAtStart,
      freshCases: [certCase("auditor+effort-high", "run_b")],
    });

    assert.equal(
      collectReferencedDrillRunIds(summaryA).includes("run_b"), false,
      "夹具活性：A 的旧快照不含 run_b（旧版 A 恢复清理必删它——中断变体反例在场）",
    );

    // A 恢复收尾。发布路径零删除——A 手里没有任何删除步骤；它仅能做的清理 =
    // 显式维护 sweep（删除前重读磁盘 summary = summary_B，引用 run_b）。
    const sweep = sweepStaleDrillTranscripts(transcriptsDir, summaryPath, { now });
    assert.equal(sweep.keptReferenced, 1, "run_b 作为被磁盘 summary 引用的转录保留");

    assertDiskSummaryRefsResolvable(summaryPath, transcriptsDir, "中断变体");
    assert.equal(existsSync(join(transcriptsDir, "run_b.jsonl")), true,
      "run_b 在场（旧版：A 按进程内旧快照清理 ⇒ 删 run_b，磁盘 summary 引用已删除证据）");
    assert.equal(sweep.removed, 1, "run_a（超龄未引用）仍被清理——A 的收尾推进了维护，没有借零删除逃避");
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

// —— 钉③：防退化（零删除 ≠ 永不清理）——

test("维护钉③（防零删除退化）: 超龄未引用转录被维护步骤删除；被引用的绝不删（无论多老）；未超龄不删", async () => {
  const { dir, transcriptsDir, summaryPath, now, beyondAge } = setupStage();
  try {
    writeTranscript(transcriptsDir, "run_ref", beyondAge);   // 超龄 + 被引用
    writeTranscript(transcriptsDir, "run_stale1", beyondAge); // 超龄 + 未引用
    writeTranscript(transcriptsDir, "run_fresh1");      // 新鲜 + 未引用（不传 mtime）
    writeFileSync(summaryPath, JSON.stringify({
      version: 1,
      cases: [certCase("auditor+effort-high", "run_ref")],
    }), "utf8");

    const sweep = sweepStaleDrillTranscripts(transcriptsDir, summaryPath, { now });
    assert.equal(sweep.status, "pruned");
    assert.equal(sweep.removed, 1, "超龄未引用转录被删除——显式维护步骤仍有效");
    assert.equal(sweep.keptReferenced, 1, "被引用的保留");
    assert.equal(sweep.keptYoung, 1, "未超龄的保留（年龄阈值兜底并发发布窗口）");
    assert.equal(existsSync(join(transcriptsDir, "run_ref.jsonl")), true,
      "被引用的绝不删——即使已超龄（引用判定优先于年龄）");
    assert.equal(existsSync(join(transcriptsDir, "run_stale1.jsonl")), false,
      "超龄未引用的被删（否则目录无限增长）");
    assert.equal(existsSync(join(transcriptsDir, "run_fresh1.jsonl")), true,
      "未超龄未引用的不删（并发发布者可能正要引用它）");

    // 维护后再跑一次发布（重认证引用 run_fresh1——模拟慢一拍的发布者）：
    // 该转录当时未删，发布守卫通过，新 summary 引用可解析。
    await publishCase({
      transcriptsDir, summaryPath,
      priorCases: [],
      freshCases: [certCase("auditor+effort-high", "run_fresh1")],
    });
    assertDiskSummaryRefsResolvable(summaryPath, transcriptsDir, "慢一拍发布者");
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

// ════ 第 219 批（TD-370）：台账发布的独占锁 ════
//
// 事故形态：旧发布器是"读旧 summary → 合并 → 写回"的不加锁读改写——两个实例交错
// 发布时，后写者写的是它先读到的旧内容，先写者的结果被静默丢掉。根修：整段读改写
// 进一把命名管道独占锁，锁内重新读盘；写盘 = 同目录临时文件 + rename。

test("第 219 批（TD-370）发布锁: 两个交错发布都在锁内重读——两边结果都在（无锁的读改写会丢一个）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-reliability-publish-lock-"));
  const summaryPath = join(dir, "reliability-summary.json");
  try {
    // 与入口同款：锁内重新读盘（publish.mjs 的读取函数）→ 合并 → 原子写回。
    const publish = (caseId, holdMs) => withSummaryPublishLock(summaryPath, async () => {
      const priorCases = await readPriorSummaryCases(summaryPath);
      // 把"陈旧快照"的窗口放大：先读、再慢写。无锁时另一个发布者会在这个窗口插进来，
      // 各自写回只看得到自己 + 起跑前的快照，先写者的结果被覆盖丢失。
      await new Promise((resolve) => setTimeout(resolve, holdMs));
      await writeSummaryAtomic(summaryPath, summarizeCertification(
        mergeCaseResults(priorCases, [certCase(caseId, null)]),
      ));
    });
    const first = publish("case-a", 120);
    await new Promise((resolve) => setTimeout(resolve, 20)); // 让 A 先拿到锁
    const second = publish("case-b", 0);
    await Promise.all([first, second]);
    const disk = JSON.parse(readFileSync(summaryPath, "utf8"));
    assert.deepEqual(
      disk.cases.map((c) => c.caseId).sort(),
      ["case-a", "case-b"],
      "交错发布后两边结果都在（后写者在锁内重读，看得见先写者）",
    );
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test("第 219 批（TD-370）发布写盘: 同目录临时文件 + rename（不留 .tmp、内容可解析）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-reliability-publish-atomic-"));
  const summaryPath = join(dir, "reliability-summary.json");
  try {
    writeFileSync(summaryPath, JSON.stringify({ version: 1, cases: [{ caseId: "old" }] }, null, 2), "utf8");
    await writeSummaryAtomic(summaryPath, { version: 1, cases: [{ caseId: "new" }] });
    assert.deepEqual(readdirSync(dir), ["reliability-summary.json"],
      "临时文件已 rename 掉——目录里只剩台账（读者不会读到半截 JSON）");
    assert.deepEqual(JSON.parse(readFileSync(summaryPath, "utf8")).cases.map((c) => c.caseId), ["new"],
      "目标文件被整体替换为新内容");
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test("第 219 批（TD-370）发布锁名: 按 summaryPath 所在目录 + 文件名派生（同文件同锁，别的文件/目录不同锁）", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-reliability-publish-name-"));
  try {
    const summaryPath = join(dir, "reliability-summary.json");
    assert.equal(summaryPublishLockName(summaryPath), summaryPublishLockName(summaryPath),
      "同一文件 = 同一把锁");
    assert.notEqual(
      summaryPublishLockName(summaryPath),
      summaryPublishLockName(join(dir, "other-summary.json")),
      "同目录不同文件 = 不同锁",
    );
    const nested = join(dir, "nested");
    mkdirSync(nested, { recursive: true });
    assert.notEqual(
      summaryPublishLockName(summaryPath),
      summaryPublishLockName(join(nested, "reliability-summary.json")),
      "不同目录 = 不同锁",
    );
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

// ════ 第 219 批续修（TD-370）：台账读取绝不把失败当空台账 ════
//
// 会审实测：另一个进程独占打开文件时读取报 EBUSY；句柄随后释放，旧实现照常发布，
// 台账里只剩本轮 case——其他车道（含被跳过的暂停车道）的旧记录全丢。根修：只有
// ENOENT 算空台账；EBUSY/EPERM/EACCES 在锁内有界重试（约 2 秒）；仍读不出、或
// JSON 解析失败 → 不发布、打印台账路径与原因、非零退出（旧文件一个字节不动）。

// 与入口同款的最小发布序列：锁内清旧临时文件 → 读台账（可注入）→ 合并 → 原子写。
async function publishLikeEntry(summaryPath, freshCases, readOptions) {
  return withSummaryPublishLock(summaryPath, async () => {
    cleanupStaleSummaryTemps(summaryPath);
    const priorCases = await readPriorSummaryCases(summaryPath, readOptions);
    const summary = summarizeCertification(mergeCaseResults(priorCases, freshCases));
    await writeSummaryAtomic(summaryPath, summary);
    return summary;
  });
}

function busyError(code = "EBUSY") {
  return Object.assign(new Error(`simulated ${code}`), { code });
}

test("第 219 批续修（TD-370）台账读取: 文件不存在 = 空台账（唯一能当全新的失败），正常发布", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-reliability-ledger-missing-"));
  const summaryPath = join(dir, "reliability-summary.json");
  try {
    assert.deepEqual(await readPriorSummaryCases(summaryPath), [], "ENOENT = 全新认证（空台账）");
    const summary = await publishLikeEntry(summaryPath, [certCase("case-new", null)]);
    assert.deepEqual(summary.cases.map((c) => c.caseId), ["case-new"], "全新认证照常发布");
    assert.deepEqual(JSON.parse(readFileSync(summaryPath, "utf8")).cases.map((c) => c.caseId), ["case-new"]);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test("第 219 批续修（TD-370）台账读取: 先报 EBUSY 后恢复 → 有界重试读到旧记录，合并后旧记录都在", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-reliability-ledger-retry-"));
  const summaryPath = join(dir, "reliability-summary.json");
  try {
    // 上一轮已发布的旧台账（含一条"其他车道"的旧 case）。
    await writeSummaryAtomic(summaryPath, summarizeCertification([certCase("case-old", null)]));
    let attempts = 0;
    const flakyRead = (path, encoding) => {
      attempts += 1;
      if (attempts <= 2) throw busyError("EBUSY"); // 模拟另一个进程独占打开文件（句柄随后释放）
      return readFileSync(path, encoding);
    };
    const summary = await publishLikeEntry(
      summaryPath,
      [certCase("case-new", null)],
      { readFile: flakyRead, sleep: async () => {} },
    );
    assert.equal(attempts, 3, "EBUSY 被有界重试（不当作空台账）");
    assert.deepEqual(summary.cases.map((c) => c.caseId).sort(), ["case-new", "case-old"],
      "重试后读到旧记录，合并后新旧都在");
    assert.deepEqual(
      JSON.parse(readFileSync(summaryPath, "utf8")).cases.map((c) => c.caseId).sort(),
      ["case-new", "case-old"],
      "发布后的台账保留旧记录",
    );
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test("第 219 批续修（TD-370）台账读取: 一直 EBUSY → 不发布、旧文件字节不变", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-reliability-ledger-busy-"));
  const summaryPath = join(dir, "reliability-summary.json");
  try {
    await writeSummaryAtomic(summaryPath, summarizeCertification([certCase("case-old", null)]));
    const beforeBytes = readFileSync(summaryPath);
    await assert.rejects(
      publishLikeEntry(
        summaryPath,
        [certCase("case-new", null)],
        { readFile: () => { throw busyError("EBUSY"); }, budgetMs: 60 },
      ),
      (error) => {
        assert.ok(error instanceof SummaryLedgerReadError, "读不出 = SummaryLedgerReadError（不是空台账）");
        assert.equal(error.code, "SUMMARY_LEDGER_UNREADABLE");
        assert.ok(error.message.includes(summaryPath), "说明行带台账路径");
        assert.match(error.message, /EBUSY/, "说明行带原因");
        return true;
      },
    );
    assert.deepEqual(readFileSync(summaryPath), beforeBytes, "不发布：旧文件字节不变（旧记录不丢）");
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test("台账读取: cases 在场却不是数组 → 不发布、旧文件字节不变", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-reliability-ledger-cases-obj-"));
  const summaryPath = join(dir, "reliability-summary.json");
  try {
    const odd = '{"cases": {"case-old": {"caseId": "case-old"}}}';
    writeFileSync(summaryPath, odd, "utf8");
    await assert.rejects(
      publishLikeEntry(summaryPath, [certCase("case-new", null)]),
      (error) => {
        assert.ok(error instanceof SummaryLedgerReadError);
        assert.match(error.message, /cases 不是数组/);
        return true;
      },
    );
    assert.equal(readFileSync(summaryPath, "utf8"), odd, "不发布：旧文件字节不变");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("第 219 批续修（TD-370）台账读取: JSON 损坏 → 不发布、旧文件字节不变、报错不回显文件内容", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-reliability-ledger-corrupt-"));
  const summaryPath = join(dir, "reliability-summary.json");
  try {
    const corrupt = '{"cases": [{"caseId": "SENTINEL_IN_FILE"';
    writeFileSync(summaryPath, corrupt, "utf8");
    await assert.rejects(
      publishLikeEntry(summaryPath, [certCase("case-new", null)]),
      (error) => {
        assert.ok(error instanceof SummaryLedgerReadError);
        assert.match(error.message, /JSON 解析失败/);
        assert.ok(error.message.includes(summaryPath), "说明行带台账路径");
        assert.ok(!error.message.includes("SENTINEL_IN_FILE"), "不打印文件内容");
        return true;
      },
    );
    assert.equal(readFileSync(summaryPath, "utf8"), corrupt, "不发布：旧文件字节不变");
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test("第 219 批续修（TD-370）: 发布前清掉本发布路径的旧临时文件（别的写入者的临时文件不动）", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-reliability-publish-temps-"));
  const summaryPath = join(dir, "reliability-summary.json");
  try {
    const prefix = summaryTempFilePrefix(summaryPath);
    const staleA = `${prefix}111-aaa.tmp`;
    const staleB = `${prefix}222-bbb.tmp`;
    const foreignAtomicWriteTemp = ".wao-tmp-999-deadbeef"; // src/atomicWriteSync.js 的临时文件（别的写入者）
    const foreignFile = "reliability-summary.json"; // 目录里的正常文件
    writeFileSync(join(dir, staleA), "{}");
    writeFileSync(join(dir, staleB), "{}");
    writeFileSync(join(dir, foreignAtomicWriteTemp), "{}");
    writeFileSync(join(dir, foreignFile), "{}");
    const removed = cleanupStaleSummaryTemps(summaryPath).sort();
    assert.deepEqual(removed, [staleA, staleB].sort(), "只清符合本模块命名规则的旧临时文件");
    assert.equal(existsSync(join(dir, staleA)), false);
    assert.equal(existsSync(join(dir, staleB)), false);
    assert.equal(existsSync(join(dir, foreignAtomicWriteTemp)), true, "别的写入者的临时文件不动");
    assert.equal(existsSync(join(dir, foreignFile)), true, "台账文件本身不动");
    assert.deepEqual(cleanupStaleSummaryTemps(summaryPath), [], "再清为空（幂等）");
    assert.deepEqual(cleanupStaleSummaryTemps(join(dir, "missing", "s.json")), [],
      "目录不存在也安全（没有残留）");
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test("第 219 批续修（TD-370）源级钉: 入口读台账走 publish.mjs；读不出→打结论+路径原因并非零退出（不写盘）", () => {
  const entry = readFileSync(new URL("../../scripts/run-reliability.mjs", import.meta.url), "utf8");
  assert.match(entry, /await readPriorSummaryCases\(summaryPath\)/, "入口只调用可测小函数");
  assert.doesNotMatch(entry, /priorCases = \[\];/, "读失败不得被当成空台账");
  assert.doesNotMatch(entry, /const prior = JSON\.parse\(readFileSync\(summaryPath/, "入口不得内联读台账");
  // 锁内先清本发布路径的旧临时文件，再读台账。
  const cleanupAt = entry.indexOf("cleanupStaleSummaryTemps(summaryPath)");
  const readAt = entry.indexOf("readPriorSummaryCases(summaryPath)");
  assert.ok(cleanupAt > 0 && readAt > cleanupAt, "清旧临时文件在读取之前（同在锁内）");
  assert.match(entry, /withSummaryPublishLock\(summaryPath, publishSummaryInLock\)/,
    "读取/合并/写回整段在独占锁里");
  // 读失败分支：先打印本轮结论，再打带路径+原因的一行，非零退出（写盘在成功路径上）。
  assert.match(
    entry,
    /printFinalVerdict\(\);\s*console\.error\(`\[reliability\] ERROR: \$\{error\?\.message \?\? String\(error\)\}`\);\s*process\.exit\(2\);/s,
    "读不出：结论照出 + 报错 + 非零退出",
  );
  // 成功路径的写盘在读取之后（读失败分支已 exit，够不到写）。
  assert.ok(entry.indexOf("await writeSummaryAtomic(summaryPath, summary)") > readAt);
});
