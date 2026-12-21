// test/commands/lanesCommand.test.js
//
// 0064：`wao lanes` 命令适配层钉（夹具面——registry 与车道表）：
//   - 第 160 批：--lanes-file 删除（传它报未知选项）；任何 --registry 都与本次请求
//     的车道表合成——没有配对/停用规则，也没有 drift 栏；
//   - 车道表不可用：先报告表不可用（不对原始条目 listAgents() 抛缺 backend）；
//   - --json 白名单投影：不泄漏 cwd/sessionReuse/missingCredentialEnvNames；
//   - 车道表权威失败：exitCode 1 + 不渲染正常车道面；
//   - 未知选项 fail-fast。
//   - 287 批：注册表自包含条目（私有车道）列进"本机私有车道"节；探测与
//     --quota 覆盖它们；额度窗口的 nextRegen 与 balances 写法。
// readyState 断言只验闭集成员（真探测随机器环境变化——不断言具体值）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lanesCommand, quotaReadingFor } from "../../src/commands/lanes.js";
// 222 批：共用额度固定说明（生产现行字符串逐字取 SSOT——文案一改测试即红）。
import { QUOTA_POOL_NOTE } from "../../src/application/lanesView.js";
import { displayWidth } from "../../src/application/onboarding.js";
import { loadLanesConfig } from "../../src/dispatchResolution.js";
import { makeLaneFactsHandle, readRegistry, validateRegistryBlocks } from "../../src/registry.js";
import { createQuotaCache } from "../../src/application/laneQuota.js";
import { noQuotaSource, quotaReadingFailed } from "../../src/backends/quotaRead.js";

function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

const READY_STATES = new Set([
  "ready", "missing_cli", "missing_key", "missing_both", "login_based",
  "key_only_present", "key_only_missing", "unknown",
]);

function makeEnv() {
  const dir = mkdtempSync(join(tmpdir(), "wao-lanescmd-"));
  mkdirSync(join(dir, "runs"), { recursive: true });
  // 夹具车道表：两条车道（l1 与 registry 四轴一致；l2 漂移）。
  writeFileSync(join(dir, "lanes.json"), JSON.stringify({
    schema: 2,
    lanes: [
      { id: "l1", backend: "zcode", model: { id: "bigmodel-api/GLM-5.3" }, reasoning: { effort: "max" }, aliases: {} },
      { id: "l2", backend: "codex", model: { id: "gpt-6.1-sol" }, reasoning: { effort: "high" }, aliases: {} },
    ],
  }), "utf8");
  // 夹具 registry：l1 接线一致；l2 的 model 漂移（私有残留观察=drift）。
  // 第 160 批：车道条目的四轴与默认接线来自车道表；注册表只写这台机器的差异。
  writeFileSync(join(dir, "agents.json"), JSON.stringify({
    laneOverrides: {
      l1: { binary: "C:/wao-test-zcode/zcode.cjs", cwd: dir },
      l2: { cwd: dir },
    },
  }), "utf8");
  // 夹具台账：l1 匹配记录（certified）；l2 记录身份与 registry 不匹配（→null）。
  writeFileSync(join(dir, "runs", "reliability-summary.json"), JSON.stringify({
    ledgerKeySpace: "lane-v1",
    workers: {
      "lane:deadbeef": {
        status: "certified", backend: "zcode", modelId: "bigmodel-api/GLM-5.3",
        lastHealthyRunAt: "2026-10-06T00:00:00.000Z",
      },
    },
  }), "utf8");
  return dir;
}

/** 把夹具 lanes.json 读成 loadLanesConfig 形状（配置缝注入；不读真实仓库表）。 */
function lanesDocOf(dir) {
  const parsed = JSON.parse(readFileSync(join(dir, "lanes.json"), "utf8"));
  return {
    ok: true, path: join(dir, "lanes.json"), sha256: "a".repeat(64),
    lanes: parsed.lanes, issues: [], rolesHint: [],
  };
}

test("wao lanes：合并启用渲染——drift 判定/cert null 语义/readyState 闭集（0065：seatRole 列退役）", async () => {
  const dir = makeEnv();
  try {
    const lines = [];
    const origLog = console.log;
    console.log = (...a) => { lines.push(a.join(" ")); };
    try {
      await lanesCommand(
        ["--registry", join(dir, "agents.json"), "--run-dir", join(dir, "runs")],
        {
          registry: join(dir, "agents.json"),
          runDir: join(dir, "runs"),
          loadLanesConfigFn: () => lanesDocOf(dir),
        },
      );
    } finally { console.log = origLog; }
    const text = lines.join("\n");
    assert.ok(text.includes("lane l1") && text.includes("lane l2"), "启用车道的行都在场");
    assert.match(text, /^lane l1 — .+ · 推断族系 \S+$/m, "车道行带推断族系（决定 0090）");
    assert.ok(!text.includes("漂移"), "drift 栏已删除（四轴只从车道表来，注册表无第二份轴可漂移）");
    assert.ok(!text.includes("私有残留四轴"), "不再有残留四轴观察");
    assert.ok(!text.includes("seatRole:"), "seatRole 列已退役（0065）");
    // 153 批：认证与就绪合一行；null 语义收成「无匹配记录」（原因未区分的解释
    // 移到表头 sourceNotes.certification）——原断言测旧的逐行英文标签与解释句。
    assert.match(text, /认证: certified（lastHealthy 2026-10-06T00:00:00\.000Z）；就绪: \S+/,
      "台账匹配记录并入认证/就绪一行");
    assert.ok(text.includes("认证: 无匹配记录"), "l2 身份不匹配→null 的收敛文案");
    assert.equal(process.exitCode, undefined, "正常面不改退出码");
  } finally { cleanupDir(dir); }
});

test("wao lanes b158a 修复二：车道表不可用 → 先报表不可用，不被原始条目缺 backend 盖住", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lanescmd-badtable-"));
  mkdirSync(join(dir, "runs"), { recursive: true });
  try {
    // 原始条目去掉四轴（只剩 cwd）；共享表非法（缺 lanes 数组）。
    writeFileSync(join(dir, "agents.json"), JSON.stringify({ laneOverrides: { l1: { cwd: dir } } }), "utf8");
    const badDoc = {
      ok: false, path: "<fixture>", sha256: null, issues: ["lanes 数组缺席（空表须显式 lanes: []）"],
      lanes: [], rolesHint: [],
    };
    const lines = [];
    const origLog = console.log;
    const savedExitCode = process.exitCode;
    process.exitCode = undefined;
    console.log = (...a) => { lines.push(a.join(" ")); };
    try {
      await lanesCommand(
        ["--run-dir", join(dir, "runs")],
        { registry: join(dir, "agents.json"), runDir: join(dir, "runs"), loadLanesConfigFn: () => badDoc },
      );
    } finally {
      console.log = origLog;
      process.exitCode = savedExitCode;
    }
    const text = lines.join("\n");
    assert.ok(text.includes("车道表不可用"), "先报告车道表不可用");
    assert.ok(text.includes("lanes 数组缺席"), "带表的结构原因");
    assert.ok(!/missing backend/.test(text), "不再先抛私有条目缺 backend");
  } finally { cleanupDir(dir); }
});

test("wao lanes --json：白名单投影——不泄漏 cwd/sessionReuse/missingCredentialEnvNames", async () => {
  const dir = makeEnv();
  try {
    let payload = null;
    const origLog = console.log;
    console.log = (s) => { payload = JSON.parse(s); };
    try {
      await lanesCommand(
        ["--json", "--registry", join(dir, "agents.json"), "--run-dir", join(dir, "runs")],
        { registry: "config/agents.json", runDir: join(dir, "runs"), loadLanesConfigFn: () => lanesDocOf(dir) },
      );
    } finally { console.log = origLog; }
    const l1 = payload.lanes.find((r) => r.id === "l1");
    assert.equal(l1.wiring, "wired");
    assert.equal(l1.certification, "certified");
    assert.ok(READY_STATES.has(l1.readyState), `readyState 闭集成员（got ${l1.readyState}）`);
    const serialized = JSON.stringify(payload);
    assert.ok(!serialized.includes("sessionReuse"), "不泄漏 sessionReuse");
    assert.ok(!serialized.includes("missingCredentialEnvNames"), "不泄漏凭据名");
    assert.ok(!serialized.includes("credentialAvailability"), "不泄漏凭据可用性");
    assert.ok(!/"cwd"/.test(serialized), "不泄漏 cwd");
    assert.ok(payload.registryPath.endsWith("agents.json"));
  } finally { cleanupDir(dir); }
});

test("wao lanes：--lanes-file 已删除（报未知选项）；未知选项 fail-fast", async () => {
  const dir = makeEnv();
  try {
    // 第 160 批：任何 --registry 都与本安装车道表合成——没有"另选展示表"的入口。
    await assert.rejects(
      lanesCommand(["--registry", join(dir, "agents.json"), "--lanes-file", join(dir, "lanes.json")], {
        registry: "config/agents.json",
        runDir: join(dir, "runs"),
        loadLanesConfigFn: () => lanesDocOf(dir),
      }),
      /unknown option/,
      "--lanes-file 报未知选项（不再有配对/停用规则）",
    );
    await assert.rejects(
      lanesCommand(["--bogus"], { registry: "config/agents.json", runDir: join(dir, "runs") }),
      /unknown option/,
      "未知选项 fail-fast",
    );
  } finally { cleanupDir(dir); }
});
// ── 0097 §5：开头对照表 + 成本档/Owner 规则段（夹具画像经 config.readLaneTraitsFn
//    注入——不读真实画像，改数据不红这里）──────────────────────────────────

const SCALE = { "5": "最强", "4": "强", "3": "堪用", "2": "弱", "1": "不适合" };
const unrated = () => ({ stars: null, basis: null });
const baseEntry = (over = {}) => ({
  ratings: {
    research: unrated(), code: unrated(), review: unrated(), design: unrated(),
    longHorizon: unrated(), writing: unrated(), visual: unrated(),
  },
  ratedAgainst: null,
  cost: "按量计费",
  costTier: null,
  caveats: [],
  contextWindow: { tokens: 1000000, source: "official（测试）" },
  multimodal: { image: true, video: false, source: "official" },
  ...over,
});

/** 夹具车道表：声明序 t1(实测三格带 score，声明了 peak)、t2(全未评)、
 *  t3(带 dispatchHold)、t4(无画像)、t5(打分身份不一致——159 批起待复核的唯一
 *  来源)。t1 与 registry 四轴一致（current）；t2 全未评（unrated→未评，不是
 *  待复核）；t5 待复核（review）。quotaPools（153 批）：lane id → quotaPool，
 *  给了才带该键。 */
function makeTableEnv(quotaPools = {}) {
  const pool = (id) => (quotaPools[id] !== undefined ? { quotaPool: quotaPools[id] } : {});
  const dir = mkdtempSync(join(tmpdir(), "wao-lanescmd-tbl-"));
  mkdirSync(join(dir, "runs"), { recursive: true });
  writeFileSync(join(dir, "lanes.json"), JSON.stringify({
    schema: 2,
    lanes: [
      { id: "t1", backend: "zcode", model: { id: "p1/m1" }, reasoning: { effort: "max" }, aliases: {} },
      { id: "t2", backend: "zcode", model: { id: "p1/m2" }, reasoning: { effort: "max" }, aliases: {} },
      { id: "t3", backend: "codex", model: { id: "m3" }, reasoning: { effort: "high" }, aliases: {} },
      { id: "t4", backend: "codex", model: { id: "m4" }, reasoning: { effort: "high" }, aliases: {} },
      { id: "t5", backend: "codex", model: { id: "m5" }, reasoning: { effort: "high" }, aliases: {} },
    ],
  }), "utf8");
  // 275 批：Owner 规则与每条车道的成本档/暂停说明住私有注册表两键（夹具注册表）。
  writeFileSync(join(dir, "agents.json"), JSON.stringify({
    ownerRules: ["规则一（先）", "规则二（后）"],
    lanePolicy: {
      t1: { costTier: 0.5 },
      t3: { costTier: 4, dispatchHold: "夹具：暂停" },
    },
    laneOverrides: {
      t1: { binary: "C:/wao-test-zcode/zcode.cjs", cwd: dir },
      t2: { binary: "C:/wao-test-zcode/zcode.cjs", cwd: dir },
      t3: { cwd: dir },
      t4: { cwd: dir },
      t5: { cwd: dir },
    },
  }), "utf8");
  const traitsResult = {
    state: "ok", path: join(dir, "traits.json"), sha256: "b".repeat(64), scale: SCALE,
    costTierScale: "成本档：Owner 给的相对档位，0.5–5，数越小越便宜；不是价格倍数",
    observations: [],
    traits: {
      t1: baseEntry({
        ...pool("t1"),
        peak: { days: "weekdays", hours: ["14:00-18:00"], effect: "非高峰消耗减半" },
        ratings: {
          research: { stars: 3, basis: "measured", n: 99, evidence: "e", score: { hits: 68, total: 99, label: "与终裁一致" } },
          code: { stars: 3, basis: "measured", n: 2, evidence: "e", score: { hits: 27, total: 28, label: "隐藏测试通过" } },
          review: { stars: 3, basis: "measured", n: 19, evidence: "e" }, // 实测无分数
          design: { stars: 4, basis: "owner", note: "advisor" },
          longHorizon: unrated(), writing: unrated(), visual: unrated(),
        },
        ratedAgainst: { backend: "zcode", modelId: "p1/m1", providerID: null, effort: "max" },
      }),
      t2: baseEntry({ ...pool("t2") }),
      t3: baseEntry({
        ...pool("t3"),
        ratings: {
          code: { stars: 5, basis: "owner", note: "后端强" },
          research: unrated(), review: unrated(), design: unrated(),
          longHorizon: unrated(), writing: unrated(), visual: unrated(),
        },
        ratedAgainst: { backend: "codex", modelId: "m3", providerID: null, effort: "high" },
      }),
      // 159 批：t5 的待复核来自身份不一致（打分时 m5-old，车道表现为 m5）——
      // 手写 reviewPending 已撤，夹具改用唯一合法来源。
      t5: baseEntry({
        ...pool("t5"),
        ratings: {
          code: { stars: 3, basis: "owner", note: "换代前旧档" },
          research: unrated(), review: unrated(), design: unrated(),
          longHorizon: unrated(), writing: unrated(), visual: unrated(),
        },
        ratedAgainst: { backend: "codex", modelId: "m5-old", providerID: null, effort: "high" },
      }),
    },
    invalidIds: [], issues: [],
  };
  return { dir, traitsResult };
}

// 152 批：对照表"此刻"的时钟缝注入（生产缺省 Date.now）。夹具钉在
// 2026-11-26（周四）12:30 北京时间——GLM 高峰外、DeepSeek 两段之间。
const TBL_NOW = (Date.UTC(2026, 10, 26, 12, 30) - 8 * 60 * 60 * 1000);

async function runLanesCapture(dir, traitsResult, args = [], over = {}) {
  const chunks = [];
  const origLog = console.log;
  console.log = (...a) => { chunks.push(a.join(" ")); };
  try {
    await lanesCommand(
      ["--registry", join(dir, "agents.json"), "--run-dir", join(dir, "runs"), ...args],
      {
        registry: "config/agents.json", runDir: join(dir, "runs"),
        // 车道表经配置缝注入（--lanes-file 已删除；生产读 config/lanes.json）。
        loadLanesConfigFn: () => lanesDocOf(dir),
        readLaneTraitsFn: () => traitsResult,
        nowMsFn: () => TBL_NOW,
        ...over,
      },
    );
  } finally { console.log = origLog; }
  // 人读面是单次 console.log(join("\n"))——按换行拆回逐行。
  return chunks.join("\n").split("\n");
}

test("0097 wao lanes：对照表在最前、声明序、四种格写法、暂停/待复核/未评/无画像、宽度 ≤120", async () => {
  const { dir, traitsResult } = makeTableEnv();
  try {
    const lines = await runLanesCapture(dir, traitsResult);
    const text = lines.join("\n");
    // 表在细节之前：第一条含 lane 细节的行（"lane t1 —"）晚于表头行。
    const headerIdx = lines.findIndex((l) => l.includes("车道对照表"));
    assert.ok(headerIdx > 0, "对照表在场");
    assert.ok(headerIdx < lines.findIndex((l) => /^lane t1 — /.test(l)), "对照表在细节之前");
    assert.ok(lines[headerIdx].includes("只列三个实测维度"), "表头注明只列三个实测维度");
    // 表头上方的"此刻"行（152 批，注入时钟=周四 12:30）。
    assert.match(lines[headerIdx + 1], /^  此刻：北京时间 周四 12:30（法定节假日不识别，按工作日算）$/,
      "表头上方的此刻行（北京时间 + 节假日口径）");
    // 表头八列（152 批起含"此刻"）。
    assert.match(lines[headerIdx + 2], /车道\s+族系\s+写代码\s+把关\s+调研\s+成本档\s+此刻\s+状态/);
    // 声明序：t1 行在 t2 行之前，以此类推。
    const rowIdx = (id) => lines.findIndex((l) => new RegExp(`^\\s*${id}\\s`).test(l));
    assert.ok(rowIdx("t1") < rowIdx("t2") && rowIdx("t2") < rowIdx("t3") && rowIdx("t3") < rowIdx("t4"),
      "表行序=声明序");
    // 格写法（152 批起不折算百分比）：实测（3★ n=…）、Owner 评（5★ 主观）、未评（—）。
    const t1Row = lines[rowIdx("t1")];
    assert.match(t1Row, /3★ n=2/, "实测格只带星级与 n（27/28 不折算百分比）");
    assert.match(t1Row, /3★ n=99/, "调研格只带 n");
    assert.match(t1Row, /3★ n=19/, "实测无分数只带 n");
    assert.ok(!/\d+%/.test(lines.slice(headerIdx, rowIdx("t5") + 1).join("\n")),
      "对照表块内不再出现百分比");
    const t3Row = lines[rowIdx("t3")];
    assert.match(t3Row, /5★ 主观/, "Owner 评写主观");
    assert.match(t3Row, /—/, "未评格写 —");
    // 成本档列。
    assert.match(t1Row, /0\.5/, "t1 成本档 0.5");
    assert.match(t3Row, / 4\s/, "t3 成本档 4");
    // "此刻"列（152 批）：t1 声明了 peak（周四 12:30 → 高峰外，至 14:00）；
    // 其余车道未声明 → —（整表恰一格带"高峰/非高峰，至"字样）。
    assert.match(t1Row, /非高峰，至 14:00/, "t1 此刻=非高峰，至 14:00（同一天不带星期）");
    assert.equal(
      lines.slice(headerIdx, rowIdx("t5") + 1).filter((l) => /(高峰|非高峰)，至/.test(l)).length,
      1, "只有声明了 peak 的车道带此刻状态格，其余都是 —",
    );
    // 状态列：t3 暂停（dispatchHold）、t2 未评（unrated 不写成待复核）、t4 无画像、
    // t5 待复核（打分身份不一致）、t1 空。
    assert.match(t3Row, /暂停/, "dispatchHold → 暂停");
    assert.match(lines[rowIdx("t2")], /未评$/, "ratingsState unrated → 未评");
    assert.ok(!lines[rowIdx("t2")].includes("待复核"), "没评过不写成待复核");
    assert.match(lines[rowIdx("t4")], /无画像$/, "画像文件无该车道键 → 无画像");
    assert.match(lines[rowIdx("t5")], /待复核$/, "ratingsState review → 待复核");
    for (const word of ["暂停", "待复核", "未评", "无画像"]) {
      assert.ok(!lines[rowIdx("t1")].includes(word), `current 且无暂停 → 状态空（不含 ${word}）`);
    }
    // 表尾图例（152 批：无百分比句；此刻列 — 注明=未声明高峰）。
    const legendIdx = rowIdx("t5") + 1;
    assert.match(lines[legendIdx], /^\s+格：星级、n=样本量；主观=Owner 评；—=无评分（未评或画像不可用）；此刻列 —=车道未声明高峰时段$/, "表尾图例");
    // 宽度：对照表块内每行（含图例）≤120 显示列（中文字符按 2 列计）。
    for (let i = headerIdx; i <= legendIdx; i++) {
      assert.ok(displayWidth(lines[i]) <= 120, `对照表行宽 ≤120（超宽行：${lines[i].slice(0, 30)}…）`);
    }
    // 成本档说明与 Owner 规则段在表后、细节前；说明串自带"成本档："前缀，不再加第二个标签。
    assert.ok(text.includes("成本档：Owner 给的相对档位"), "costTierScale 说明串在场");
    assert.ok(!text.includes("成本档: 成本档："), "不重复标签");
    const rulesIdx = lines.findIndex((l) => l.includes("Owner 规则（排在前面的优先）"));
    assert.ok(rulesIdx > headerIdx, "Owner 规则段在表后");
    assert.ok(lines.some((l) => l.includes("- 规则一（先）")), "规则按序列出");
    assert.ok(lines.some((l) => l.includes("- 规则二（后）")), "第二条规则");
    // 细节里的评分格显示 score（68/99 与 label）。
    assert.ok(text.includes("调研整理: 3 星（measured，n=99，68/99 与终裁一致）"), "细节格带 score");
  } finally { cleanupDir(dir); }
});

test("152 wao lanes：此刻列——高峰内写「高峰，至 HH:MM」；周五晚写到下周一（跨天带星期）", async () => {
  const { dir, traitsResult } = makeTableEnv();
  try {
    // 周四 15:00：t1 在声明高峰内。
    const inPeak = await runLanesCapture(dir, traitsResult, [], {
      nowMsFn: () => (Date.UTC(2026, 10, 26, 15, 0) - 8 * 60 * 60 * 1000),
    });
    const rowIdxIn = inPeak.findIndex((l) => /^\s*t1\s/.test(l));
    assert.match(inPeak[rowIdxIn], /高峰，至 18:00/, "高峰内：至当日结束钟点");
    assert.ok(inPeak.some((l) => l.includes("此刻：北京时间 周四 15:00（法定节假日不识别，按工作日算）")));

    // 周五 20:00（高峰已过，下一边界=周一 14:00，跨天带星期）。
    const friday = await runLanesCapture(dir, traitsResult, [], {
      nowMsFn: () => (Date.UTC(2026, 10, 27, 20, 0) - 8 * 60 * 60 * 1000),
    });
    const rowIdxFri = friday.findIndex((l) => /^\s*t1\s/.test(l));
    assert.match(friday[rowIdxFri], /非高峰，至 周一 14:00/, "跨天带星期");
    assert.ok(friday.some((l) => l.includes("此刻：北京时间 周五 20:00（法定节假日不识别，按工作日算）")));
  } finally { cleanupDir(dir); }
});

test("0097 wao lanes --json：带 costTierScale/ownerRules/costTier/score，不另造表格字符串", async () => {
  const { dir, traitsResult } = makeTableEnv();
  try {
    let payload = null;
    const origLog = console.log;
    console.log = (s) => { payload = JSON.parse(s); };
    try {
      await lanesCommand(
        ["--json", "--registry", join(dir, "agents.json"), "--run-dir", join(dir, "runs")],
        { registry: "config/agents.json", runDir: join(dir, "runs"), loadLanesConfigFn: () => lanesDocOf(dir), readLaneTraitsFn: () => traitsResult },
      );
    } finally { console.log = origLog; }
    assert.equal(payload.costTierScale, traitsResult.costTierScale);
    assert.deepEqual(payload.ownerRules, ["规则一（先）", "规则二（后）"]);
    const t1 = payload.lanes.find((r) => r.id === "t1");
    assert.equal(t1.traits.costTier, 0.5);
    assert.deepEqual(t1.traits.ratings.code.score, { hits: 27, total: 28, label: "隐藏测试通过" });
    assert.ok(!("score" in t1.traits.ratings.review), "无 score 的格不带键");
    assert.equal(payload.lanes.find((r) => r.id === "t4").traitsState, "absent");
    // 不另造表格字符串：--json 不含对照表的渲染行。
    assert.ok(!JSON.stringify(payload).includes("车道对照表"), "--json 不带表格字符串");
  } finally { cleanupDir(dir); }
});

// 208 批（回执瘦身）：wao lanes 是完整画像的出口——预检行变短不连累这里；
// 注意事项与成本原文照旧逐条打印。
test("208 批 wao lanes：完整画像出口不变——注意事项与成本原文照旧打印", async () => {
  const { dir, traitsResult } = makeTableEnv();
  traitsResult.traits.t1.caveats = ["注意甲", "注意乙"];
  traitsResult.traits.t1.cost = "按量计费（完整原文）";
  try {
    const lines = await runLanesCapture(dir, traitsResult);
    const text = lines.join("\n");
    assert.ok(text.includes("注意事项:"), "注意事项块在场");
    assert.ok(text.includes("- 注意甲") && text.includes("- 注意乙"), "注意事项逐条打印");
    assert.ok(text.includes("成本: 按量计费（完整原文）"), "成本原文打印");
  } finally { cleanupDir(dir); }
});

test("wao lanes：车道表权威失败（结构非法）→ exitCode 1 + 不渲染车道面", async () => {
  const dir = makeEnv();
  try {
    // 结构非法反例：未知顶层键（TOP_KEYS 白名单违规 → ok:false）。
    // 注：lanes 非数组会被 loadLanesConfig 静默归 []（合法空表面）——不是结构
    // 非法形状；结构非法走白名单违规。
    writeFileSync(join(dir, "lanes.json"), JSON.stringify({ schema: 2, lanes: [], bogusKey: 1 }), "utf8");
    const lines = [];
    const origLog = console.log;
    console.log = (...a) => { lines.push(a.join(" ")); };
    const prevExit = process.exitCode;
    try {
      await lanesCommand(
        ["--registry", join(dir, "agents.json"), "--run-dir", join(dir, "runs")],
        { registry: "config/agents.json", runDir: join(dir, "runs"), loadLanesConfigFn: () => loadLanesConfig(join(dir, "lanes.json")) },
      );
    } finally { console.log = origLog; }
    const text = lines.join("\n");
    assert.ok(text.includes("车道表不可用"), "失败面标题");
    assert.ok(!text.includes("lane l1"), "不渲染正常车道面");
    assert.equal(process.exitCode, 1, "exitCode 1");
    process.exitCode = prevExit;
  } finally { cleanupDir(dir); }
});

// TD-318（二）：JSON.parse 的 V8 报错自带源文本片段——坏 JSON 的 lanes.json
// 原文不得进 wao lanes 的文本或 JSON 输出（JSON.stringify 转义换行，但旧实现
// 的 issue 文案本身携带原文片段）。
test("TD-318（二）：wao lanes 遇坏 JSON 车道表——文本与 JSON 输出都不带源文本", async () => {
  const dir = makeEnv();
  try {
    writeFileSync(join(dir, "lanes.json"), '{"lanes": [{"LEAK_SENTINEL_LANES": undefined}]}', "utf8");
    const runLanes = async (asJson) => {
      const lines = [];
      const origLog = console.log;
      console.log = (...a) => { lines.push(a.join(" ")); };
      const prevExit = process.exitCode;
      try {
        await lanesCommand(
          [
            ...(asJson ? ["--json"] : []),
            "--registry", join(dir, "agents.json"),
            "--run-dir", join(dir, "runs"),
          ],
          { registry: "config/agents.json", runDir: join(dir, "runs"), loadLanesConfigFn: () => loadLanesConfig(join(dir, "lanes.json")) },
        );
      } finally {
        console.log = origLog;
        process.exitCode = prevExit;
      }
      return asJson ? JSON.parse(lines.join("\n")) : lines.join("\n");
    };
    const text = await runLanes(false);
    assert.ok(text.includes("车道表不可用"), "失败面标题照常");
    assert.ok(!text.includes("LEAK_SENTINEL_LANES"), `文本输出不含源文本哨兵（实际：${text.slice(0, 400)}）`);
    const payload = await runLanes(true);
    const serialized = JSON.stringify(payload);
    assert.ok(!serialized.includes("LEAK_SENTINEL_LANES"), "JSON 输出不含源文本哨兵");
    assert.ok(
      (payload.issues ?? []).some((i) => /lanes\.json不是合法的 JSON/.test(i)),
      `issue 是固定文案（实际：${JSON.stringify(payload.issues ?? [])}）`,
    );
  } finally { cleanupDir(dir); }
});

// 决定 0074（车道就绪事实如实呈现）：声明 kimiHome 的 kimi-web 车道，就绪按
// <kimiHome>/server.token 文件推导（key_only_present/key_only_missing——复用
// 现有八态闭集，不新增状态），不探 tokenEnv（那个变量不会被派发读到）；人读
// 输出点名文件路径。
test("wao lanes：kimiHome 车道就绪按 token 文件推导（不探 tokenEnv）；人读面点名文件路径", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lanescmd-kimi-"));
  try {
    mkdirSync(join(dir, "runs"), { recursive: true });
    mkdirSync(join(dir, "home"), { recursive: true });
    const home = join(dir, "home");
    writeFileSync(join(dir, "lanes.json"), JSON.stringify({
      schema: 2,
      lanes: [{ id: "kimi_lane", backend: "kimi-web", model: { id: "kimi-code/k3-256k" }, reasoning: { effort: "high" }, aliases: {} }],
    }), "utf8");
    writeFileSync(join(dir, "agents.json"), JSON.stringify({
      laneOverrides: {
        kimi_lane: { serveUrl: "http://127.0.0.1:58628", tokenEnv: "TEST_LANES_KIMI_TOKEN", cwd: dir, kimiHome: home },
      },
    }), "utf8");
    const runLanes = async (asJson) => {
      const lines = [];
      const origLog = console.log;
      console.log = (...a) => { lines.push(a.join(" ")); };
      try {
        await lanesCommand(
          [
            ...(asJson ? ["--json"] : []),
            "--registry", join(dir, "agents.json"),
            "--run-dir", join(dir, "runs"),
          ],
          { registry: "config/agents.json", runDir: join(dir, "runs"), loadLanesConfigFn: () => lanesDocOf(dir) },
        );
      } finally { console.log = origLog; }
      return asJson ? JSON.parse(lines.join("\n")) : lines.join("\n");
    };
    // tokenEnv 已设置在环境里——若引擎仍探它，缺失文件也会得出 key_only_present；
    // 断言 key_only_missing 即钉住"不探 tokenEnv，按文件推导"。
    process.env.TEST_LANES_KIMI_TOKEN = "test-key-lanes-kimi";
    try {
      const tokenFile = join(home, "server.token");

      let payload = await runLanes(true);
      let row = payload.lanes.find((r) => r.id === "kimi_lane");
      assert.equal(row.wiring, "wired", "四轴一致（就绪轴在场）");
      assert.equal(row.readyState, "key_only_missing", "文件缺失 → key_only_missing（tokenEnv 在场也不探）");
      assert.ok(String(row.readyTokenFile).endsWith("server.token"), "行携带 token 文件路径（--json 同源）");

      writeFileSync(tokenFile, "   \n", "utf8");
      payload = await runLanes(true);
      row = payload.lanes.find((r) => r.id === "kimi_lane");
      assert.equal(row.readyState, "key_only_missing", "文件为空（纯空白） → key_only_missing");

      writeFileSync(tokenFile, "  tok-lanes-live  ", "utf8");
      payload = await runLanes(true);
      row = payload.lanes.find((r) => r.id === "kimi_lane");
      assert.equal(row.readyState, "key_only_present", "文件在且非空 → key_only_present（key_only 纪律：不声称令牌有效）");

      const text = await runLanes(false);
      // 153 批：认证与就绪合一行——原断言测旧的「readyState: …」独立行标签。
      assert.ok(text.includes("就绪: key_only_present"), "人读面就绪值在场（认证/就绪合行）");
      assert.ok(
        text.includes(`credential: token 文件 ${join(home, "server.token")}`),
        "人读面点名 token 文件路径（操作员知道去哪看）",
      );
    } finally {
      delete process.env.TEST_LANES_KIMI_TOKEN;
      cleanupDir(dir);
    }
  } finally { cleanupDir(dir); }
});

// ── TD-283：wao lanes 显示车道的 Owner 暂停派发说明 ──────────────────────────

test("wao lanes：车道带 dispatchHold → 人读行与 --json 都显示；无说明不出现该行", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lanescmd-hold-"));
  mkdirSync(join(dir, "runs"), { recursive: true });
  writeFileSync(join(dir, "lanes.json"), JSON.stringify({
    schema: 2,
    lanes: [
      { id: "h1", backend: "zcode", model: { id: "bigmodel-api/GLM-5.3" }, reasoning: { effort: "max" }, aliases: {} },
      { id: "h2", backend: "codex", model: { id: "gpt-6-astra" }, reasoning: { effort: "high" }, aliases: {} },
    ],
  }), "utf8");
  // 275 批：暂停说明原话住私有注册表 lanePolicy。
  writeFileSync(join(dir, "agents.json"), JSON.stringify({
    lanePolicy: { h1: { dispatchHold: "夹具：暂停说明" } },
    laneOverrides: {
      h1: { binary: "C:/wao-test-zcode/zcode.cjs", cwd: dir },
      h2: { cwd: dir },
    },
  }), "utf8");
  try {
    const lines = [];
    const origLog = console.log;
    console.log = (...a) => { lines.push(a.join(" ")); };
    try {
      await lanesCommand(
        ["--registry", join(dir, "agents.json"), "--run-dir", join(dir, "runs")],
        { registry: "config/agents.json", runDir: join(dir, "runs"), loadLanesConfigFn: () => lanesDocOf(dir) },
      );
      await lanesCommand(
        ["--json", "--registry", join(dir, "agents.json"), "--run-dir", join(dir, "runs")],
        { registry: "config/agents.json", runDir: join(dir, "runs"), loadLanesConfigFn: () => lanesDocOf(dir) },
      );
    } finally { console.log = origLog; }
    const text = lines.join("\n");
    assert.ok(text.includes('dispatchHold: 夹具：暂停说明'), "人读面显示 Owner 原话");
    // 153 批：行只写 Owner 原话——原断言测行尾的「（Owner 暂停说明，仅提示不
    // 拦截…）」后缀；该层意思改由 sourceNotes.dispatchHold 说一次（--json 里断言）。
    const holdLine = text.split("\n").find((l) => l.includes("dispatchHold: 夹具：暂停说明"));
    assert.equal(holdLine.trim(), "dispatchHold: 夹具：暂停说明", "行内只有 Owner 原话，无后缀解释");
    assert.ok(!text.includes("仅提示不拦截——派发决定权在 Lead）"), "旧后缀不复现");
    assert.ok(!/lane h2[\s\S]*?dispatchHold:/.test(text.split("lane h2")[1]?.split("lane ")[0] ?? ""), "无说明车道不带该行");
    const jsonStart = lines.findIndex((l) => l.trim().startsWith("{"));
    const payload = JSON.parse(lines.slice(jsonStart).join("\n"));
    const h1 = payload.lanes.find((r) => r.id === "h1");
    const h2 = payload.lanes.find((r) => r.id === "h2");
    assert.equal(h1.dispatchHold, "夹具：暂停说明");
    assert.equal(h2.dispatchHold, null);
    assert.ok(payload.sourceNotes.dispatchHold, "--json 同源带来源注记");
    assert.ok(payload.sourceNotes.dispatchHold.includes("不拦截"), "「只告知不拦截」由注记说一次");
  } finally { cleanupDir(dir); }
});

// ── TD-318（三）：文本输出的行伪造防线 ────────────────────────────────────────

// 车道表 model.id 是无内容校验的自由文本（dispatchHold 已被 TD-283 结构校验拒绝
// 控制字符，modelId 是仍能流到文本面的注入缝）。值里的换行必须在 join 前可见化
// ——不能在终端伪造一行检查结果。
test("TD-318（三）：wao lanes 文本模式——modelId 含换行不伪造行；正常车道行照常", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lanescmd-forge-"));
  mkdirSync(join(dir, "runs"), { recursive: true });
  writeFileSync(join(dir, "lanes.json"), JSON.stringify({
    schema: 2,
    lanes: [
      { id: "f1", backend: "zcode", model: { id: "bigmodel-api/GLM-5.3" }, reasoning: { effort: "max" }, aliases: {} },
      { id: "f2", backend: "codex", model: { id: "x\n[FAIL] forged" }, reasoning: { effort: "high" }, aliases: {} },
    ],
  }), "utf8");
  writeFileSync(join(dir, "agents.json"), JSON.stringify({
    laneOverrides: { f1: { binary: "C:/wao-test-zcode/zcode.cjs", cwd: dir } },
  }), "utf8");
  try {
    const lines = [];
    const origLog = console.log;
    console.log = (...a) => { lines.push(a.join(" ")); };
    try {
      await lanesCommand(
        ["--registry", join(dir, "agents.json"), "--run-dir", join(dir, "runs")],
        { registry: "config/agents.json", runDir: join(dir, "runs"), loadLanesConfigFn: () => lanesDocOf(dir) },
      );
    } finally { console.log = origLog; }
    const text = lines.join("\n");
    assert.ok(
      !text.split("\n").some((l) => l.startsWith("[FAIL] forged")),
      "值内换行不得伪造一行",
    );
    assert.ok(text.includes("lane f1 —"), "正常车道行照常在场");
    assert.ok(text.includes("lane f2 —"), "带载荷车道照常渲染");
    assert.ok(text.includes("x\\n[FAIL] forged"), "载荷以可见转义留在原行内");
  } finally { cleanupDir(dir); }
});

// ── 153 批：默认一屏只报例外 + --evidence 出处档 + 额度池结构化 ──────────────

test("153 wao lanes：默认输出不印出处（evidence/source/sha256），常态行不占行，「非推荐」只一次", async () => {
  const { dir, traitsResult } = makeTableEnv();
  try {
    const lines = await runLanesCapture(dir, traitsResult);
    const text = lines.join("\n");
    for (const banned of ["evidence:", "[source:", "sha256=", "接线: 一致", "注意事项: 无", "评分状态: 当前"]) {
      assert.ok(!text.includes(banned), `默认输出不印「${banned}」`);
    }
    // 夹具 t1–t5 全部接线一致 → 连「接线:」都不出现；车道行照常在场。
    assert.ok(!text.includes("接线:"), "接线一致的常态行不占行");
    assert.ok(text.includes("lane t1"), "车道行照常在场");
    // 认证与就绪合一行（夹具无台账 → 无匹配记录；原因解释只在表头注记）。
    assert.ok(text.includes("认证: 无匹配记录；就绪: "), "认证与就绪合一行");
    // 修正一（会审补盖）：null 的原因解释句有测试守卫——删掉 lanesView 里那句即红。
    // 注记按 120 列硬折行，展平空白后再断言整句。
    const flat = text.replace(/\s+/g, "");
    assert.ok(flat.includes("无匹配记录的原因未区分：无记录/身份不匹配/台账缺失或不可读"),
      "sourceNotes.certification 含「原因未区分」解释（默认面可见一次）");
    assert.equal(lines.filter((l) => l.includes("非推荐")).length, 1, "「非推荐」只在标题行出现一次");
    assert.equal(lines.filter((l) => l.includes("行序")).length, 1, "行序只由对照表标题说一次（sourceNotes.order 已删）");
  } finally { cleanupDir(dir); }
});

test("153 wao lanes：没评的维度合成一行；七格全没评只留评分状态行；部分已评+待复核两条事实都在（修正一）", async () => {
  const { dir, traitsResult } = makeTableEnv();
  try {
    const lines = await runLanesCapture(dir, traitsResult);
    const text = lines.join("\n");
    assert.ok(text.includes("  未评: 长程自主、文案、视觉设计"), "t1 未评合成一行（维度原序、顿号）");
    assert.ok(text.includes("  未评: 调研整理、抓 bug/把关、方案设计、长程自主、文案、视觉设计"),
      "t3 只评了一格，其余六格合一行");
    assert.ok(!lines.some((l) => /^\s+\S+: 未评$/.test(l)), "不再每格一行「X: 未评」");
    // t2 七格全没评、无待复核：无评分块、无未评行，只有评分状态行（唯一例外）。
    const t2Block = text.split("lane t2")[1].split("lane t3")[0];
    assert.ok(!t2Block.includes("评分（刻度见表头）"), "七格全没评不铺评分块");
    assert.ok(!t2Block.includes("未评:"), "全没评（评分状态=未评）不再列维度行");
    assert.ok(t2Block.includes("评分状态: 未评（七格全未评——未评不折算成任何星数）"), "只有评分状态行");
    // 例外照旧：t1 评分当前不占行。
    const t1Block = text.split("lane t1")[1].split("lane t2")[0];
    assert.ok(!t1Block.includes("评分状态"), "评分状态「当前」不占行");
    // 修正一（会审 FIX_FIRST）：t5 一格已评 + 身份不一致待复核（159 批起这是
    // 待复核的唯一来源）——待复核原因与「未评: 六项」两条事实都要显示，不能
    // 只剩待复核。
    const t5Block = text.split("lane t5")[1];
    assert.ok(t5Block.includes("评分状态: 待复核——"), "待复核照旧写");
    assert.ok(t5Block.includes("modelId：打分时 m5-old，现为 m5"), "待复核原因=身份不一致串");
    assert.ok(t5Block.includes("未评: 调研整理、抓 bug/把关、方案设计、长程自主、文案、视觉设计"),
      "部分已评+待复核时未评一行也在场（六项按原顺序）");
  } finally { cleanupDir(dir); }
});

test("153 wao lanes --evidence：evidence 行、[source:]、sha256 行在场；细节例外口径两档一致", async () => {
  const { dir, traitsResult } = makeTableEnv();
  try {
    const lines = await runLanesCapture(dir, traitsResult, ["--evidence"]);
    const text = lines.join("\n");
    assert.ok(text.includes("evidence: e"), "实测格 evidence 行照旧在场");
    assert.match(text, /上下文: 1000000 tokens \[source: official（测试）\] · 图片 是 · 视频 否 \[source: official\]/,
      "context/multimodal 合行，--evidence 时 source 跟在各自后面");
    assert.match(text, /lanes\.json sha256=[0-9a-f]{64}；画像文件 .*traits\.json sha256=b{64}/, "尾部出处行照旧在场");
    for (const stillBanned of ["接线: 一致", "注意事项: 无", "评分状态: 当前"]) {
      assert.ok(!text.includes(stillBanned), `--evidence 也不复活常态行（${stillBanned}）`);
    }
    // 修正一：--evidence 档同样要双事实并存（t5 一格已评 + 身份不一致待复核）。
    const t5Evidence = text.split("lane t5")[1];
    assert.ok(t5Evidence.includes("评分状态: 待复核——"), "待复核在场");
    assert.ok(t5Evidence.includes("未评: 调研整理、抓 bug/把关、方案设计、长程自主、文案、视觉设计"),
      "未评一行在 --evidence 档同样在场");
  } finally { cleanupDir(dir); }
});

test("153 wao lanes：共用额度一行——只列两条及以上的池（池序/池内序=声明序）；成本行带池名；--json 行带 quotaPool", async () => {
  const { dir, traitsResult } = makeTableEnv({ t1: "池甲", t2: "池甲", t3: "池乙", t5: "池乙" });
  try {
    const lines = await runLanesCapture(dir, traitsResult);
    const text = lines.join("\n");
    const poolsIdx = lines.findIndex((l) => l.trim() === "共用额度:");
    const scaleIdx = lines.findIndex((l) => l.includes("成本档：Owner 给的相对档位"));
    const rulesIdx = lines.findIndex((l) => l.includes("Owner 规则（排在前面的优先）"));
    assert.ok(poolsIdx > -1, "共用额度块标题在场");
    assert.ok(poolsIdx > scaleIdx && poolsIdx < rulesIdx, "位置=成本档说明之后、Owner 规则之前");
    // 修正一（会审）：一池一行，不再整行硬折把车道名劈开。
    assert.equal(lines[poolsIdx], "  共用额度:", "标题行独占");
    // 222 批：标题下加一行固定说明（与 laneProfile QUOTA_POOL_NOTE 逐字一致；
    // 缩进与块内各行一致）。
    assert.equal(lines[poolsIdx + 1], `    ${QUOTA_POOL_NOTE}`, "说明行在标题下、池行前");
    assert.equal(lines[poolsIdx + 2], "    池甲：t1、t2", "第一池一行（池内=声明序）");
    assert.equal(lines[poolsIdx + 3], "    池乙：t3、t5", "第二池一行");
    assert.ok(text.includes("成本（池甲）: 按量计费"), "成本行带池名");
    // --json 车道行同样带 quotaPool（traits 原样投影）；顶层带固定说明。
    let payload = null;
    const origLog = console.log;
    console.log = (s) => { payload = JSON.parse(s); };
    try {
      await lanesCommand(
        ["--json", "--registry", join(dir, "agents.json"), "--run-dir", join(dir, "runs")],
        { registry: "config/agents.json", runDir: join(dir, "runs"), loadLanesConfigFn: () => lanesDocOf(dir), readLaneTraitsFn: () => traitsResult },
      );
    } finally { console.log = origLog; }
    assert.equal(payload.lanes.find((r) => r.id === "t1").traits.quotaPool, "池甲");
    assert.equal(payload.lanes.find((r) => r.id === "t4").traits, undefined, "无画像车道无 traits（quotaPool 也在其中）");
    assert.equal(payload.quotaPoolNote, QUOTA_POOL_NOTE, "--json 顶层带 quotaPoolNote");
  } finally { cleanupDir(dir); }
});

test("153 wao lanes：只有单车道池（或全部没给 quotaPool）时不写共用额度行；成本行照旧不带池名", async () => {
  // 三个池各只一条车道 → 没有共用池。
  const solo = makeTableEnv({ t1: "独池甲", t3: "独池乙", t5: "独池丙" });
  try {
    const lines = await runLanesCapture(solo.dir, solo.traitsResult);
    const text = lines.join("\n");
    assert.ok(!text.includes("共用额度"), "单车道池不列共用额度行");
    assert.ok(!text.includes(QUOTA_POOL_NOTE), "整块不写——说明行也不在场");
    assert.ok(text.includes("成本（独池甲）: 按量计费"), "成本行仍带单车道池名");
  } finally { cleanupDir(solo.dir); }
  // 全部没给 quotaPool → 成本行照旧「成本: …」。
  const bare = makeTableEnv();
  try {
    const lines = await runLanesCapture(bare.dir, bare.traitsResult);
    const text = lines.join("\n");
    assert.ok(!text.includes("共用额度"), "没有共用池不写这一行");
    assert.ok(!text.includes(QUOTA_POOL_NOTE), "整块不写——说明行也不在场");
    assert.ok(!text.includes("成本（"), "无池名后缀");
    assert.ok(text.includes("成本: 按量计费"), "成本行照旧");
  } finally { cleanupDir(bare.dir); }
});

// 153 修正一（deepseek-flash 会审 §4 补盖）：未接线与画像无效两条命令级渲染
// 分支此前无测试——误删不红。夹具：v1 接线一致、u1 不在 registry（未接线）、
// iv 在 registry 但画像形状错误（经 issues 注入降级）。
test("153 修正一 wao lanes：未接线车道与画像无效车道照常渲染例外行", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lanescmd-x-"));
  mkdirSync(join(dir, "runs"), { recursive: true });
  writeFileSync(join(dir, "lanes.json"), JSON.stringify({
    schema: 2,
    lanes: [
      { id: "v1", backend: "zcode", model: { id: "p1/m1" }, reasoning: { effort: "max" }, aliases: {} },
      { id: "u1", backend: "codex", model: { id: "m9" }, reasoning: { effort: "high" }, aliases: {} },
      { id: "iv", backend: "codex", model: { id: "m8" }, reasoning: { effort: "high" }, aliases: {} },
    ],
  }), "utf8");
  writeFileSync(join(dir, "agents.json"), JSON.stringify({
    laneOverrides: {
      v1: { binary: "C:/wao-test-zcode/zcode.cjs", cwd: dir },
      iv: { cwd: dir },
    },
  }), "utf8");
  const traitsResult = {
    state: "ok", path: join(dir, "traits.json"), sha256: "b".repeat(64), scale: SCALE,
    costTierScale: "成本档：Owner 给的相对档位，0.5–5，数越小越便宜；不是价格倍数",
    ownerRules: [], observations: [],
    traits: { v1: baseEntry() },
    invalidIds: ["iv"],
    issues: ["车道 iv 画像形状错误（cost）"],
  };
  try {
    const lines = await runLanesCapture(dir, traitsResult);
    const text = lines.join("\n");
    const u1Block = text.split("lane u1")[1].split("lane iv")[0];
    const ivBlock = text.split("lane iv")[1];
    assert.ok(
      u1Block.includes("接线: 未启用"),
      "未启用车道渲染例外行",
    );
    assert.ok(!u1Block.includes("认证:"), "未启用车道无认证/就绪行（探测跳过）");
    assert.ok(u1Block.includes("画像: 未提供（画像文件无该车道键）"), "未启用车道画像缺席照常报告");
    assert.ok(ivBlock.includes("画像: 形状错误（见尾部 issues）"), "画像无效车道渲染例外行");
    assert.ok(text.includes("车道 iv 画像形状错误（cost）"), "尾部 issues 点名字段");
    // 接线一致的 v1 仍不占接线行（只报例外口径不被这两条破坏）。
    const v1Block = text.split("lane v1")[1].split("lane u1")[0];
    assert.ok(!v1Block.includes("接线:"), "接线一致不占行");
  } finally { cleanupDir(dir); }
});

// ── 第 220 批（TD-408 第一刀）：--quota ──────────────────────────────────────
//
// 额度由命令层读好后注入（lanesView 保持纯函数）：不带 --quota 时行为与此前逐字节
// 一致，且不去读；带 --quota 时每条车道多一行"额度"（--json 多一个 quota 字段），
// 共用额度池的车道只读一次并注明共用，读失败不改变其余输出与退出码。
// 这里的读取器一律是注入的假读取器——本文件不起任何子进程、绝不启动真实 codex；
// 真实工厂 + 真实后端 + 假 app-server 的端到端在 test/commands/lanesQuotaProcess.test.js。

const GOLDEN_TEXT_BEFORE_QUOTA = "wao lanes — 车道一屏参考（只读；事实陈列，非推荐；细节只列例外，出处加 --evidence）\n\n车道对照表（只列三个实测维度，其余见下方；行序=声明序）:\n  此刻：北京时间 周四 12:30（法定节假日不识别，按工作日算）\n  车道   族系      写代码  把关  调研  成本档  此刻  状态\n  sol    GPT       —       —     —     3       —     未评\n  astra  GPT       —       —     —     3       —     未评\n  other  未知族系  —       —     —     1       —     未评\n  格：星级、n=样本量；主观=Owner 评；—=无评分（未评或画像不可用）；此刻列 —=车道未声明高峰时段\n  成本档：Owner 给的相对档位，0.5–5，数越小越便宜；不是价格倍数\n  共用额度:\n    同一 quotaPool 的车道共用一份额度：派其中一条会消耗同池其它车道的额度，限流或用尽时多半一起受限；不同池互不影响；各池的消耗倍数未测。\n    codex 订阅：sol、astra\n  Owner 规则（排在前面的优先）:\n    - 规则一（先）\n    - 规则二（后）\n\n  profile: 画像=分项星级与依据（measured 是 Lead 实测，owner 是 Owner 写在私有注册表的评分；有实测的维度以实测为准）；与\n  车道表身份不一致即待复核\n  certification: 认证=reliability 台账简表口径（不比较 effort，非当前执行画像适用性结论）；无匹配记录的原因未区分：无记\n  录/身份不匹配/台账缺失或不可读\n  readyState: 就绪=环境探测（口径同 wao onboarding；未接线/条目无效=跳过探测）\n  dispatchHold: 暂停说明=私有注册表 lanePolicy 的 dispatchHold（Owner 原话；只告知不拦截，派发决定权在 Lead）\n  刻度: 5 最强；4 强；3 堪用；2 弱；1 不适合；null 未评\n\nlane sol — codex · gpt-test-sol · effort high · 推断族系 GPT\n  接线: 未启用——启用它请运行：npm run cli -- wao onboarding --agent sol --apply（会先核实本机必需值）；认证/就绪跳过\n  评分状态: 未评（七格全未评——未评不折算成任何星数）\n  成本（codex 订阅）: codex 订阅额度\n  上下文: 1000000 tokens · 图片 是 · 视频 否\n\nlane astra — codex · gpt-test-astra · effort medium · 推断族系 GPT\n  接线: 未启用——启用它请运行：npm run cli -- wao onboarding --agent astra --apply（会先核实本机必需值）；认证/就绪跳过\n  评分状态: 未评（七格全未评——未评不折算成任何星数）\n  成本（codex 订阅）: codex 订阅额度\n  上下文: 1000000 tokens · 图片 是 · 视频 否\n\nlane other — zcode · p1/m1 · effort max · 推断族系 未知族系\n  接线: 未启用——启用它请运行：npm run cli -- wao onboarding --agent other --apply（会先核实本机必需值）；认证/就绪跳过\n  评分状态: 未评（七格全未评——未评不折算成任何星数）\n  成本（GLM Coding Plan）: GLM Coding Plan 订阅\n  上下文: 1000000 tokens · 图片 是 · 视频 否";
const GOLDEN_JSON_BEFORE_QUOTA = "{\"state\":\"ok\",\"lanes\":[{\"id\":\"sol\",\"backend\":\"codex\",\"modelId\":\"gpt-test-sol\",\"providerID\":null,\"effort\":\"high\",\"family\":\"GPT\",\"wiring\":\"unwired\",\"traitsState\":\"present\",\"traits\":{\"ratings\":{\"research\":{\"stars\":null,\"basis\":null},\"code\":{\"stars\":null,\"basis\":null},\"review\":{\"stars\":null,\"basis\":null},\"design\":{\"stars\":null,\"basis\":null},\"longHorizon\":{\"stars\":null,\"basis\":null},\"writing\":{\"stars\":null,\"basis\":null},\"visual\":{\"stars\":null,\"basis\":null}},\"ratedAgainst\":null,\"cost\":\"codex 订阅额度\",\"costTier\":3,\"caveats\":[],\"contextWindow\":{\"tokens\":1000000,\"source\":\"official（测试）\"},\"multimodal\":{\"image\":true,\"video\":false,\"source\":\"official\"},\"quotaPool\":\"codex 订阅\"},\"ratingsState\":\"unrated\",\"reviewReasons\":[],\"certification\":null,\"certificationLastHealthyAt\":null,\"certificationNote\":null,\"readyState\":null,\"readyTokenFile\":null,\"dispatchHold\":null},{\"id\":\"astra\",\"backend\":\"codex\",\"modelId\":\"gpt-test-astra\",\"providerID\":null,\"effort\":\"medium\",\"family\":\"GPT\",\"wiring\":\"unwired\",\"traitsState\":\"present\",\"traits\":{\"ratings\":{\"research\":{\"stars\":null,\"basis\":null},\"code\":{\"stars\":null,\"basis\":null},\"review\":{\"stars\":null,\"basis\":null},\"design\":{\"stars\":null,\"basis\":null},\"longHorizon\":{\"stars\":null,\"basis\":null},\"writing\":{\"stars\":null,\"basis\":null},\"visual\":{\"stars\":null,\"basis\":null}},\"ratedAgainst\":null,\"cost\":\"codex 订阅额度\",\"costTier\":3,\"caveats\":[],\"contextWindow\":{\"tokens\":1000000,\"source\":\"official（测试）\"},\"multimodal\":{\"image\":true,\"video\":false,\"source\":\"official\"},\"quotaPool\":\"codex 订阅\"},\"ratingsState\":\"unrated\",\"reviewReasons\":[],\"certification\":null,\"certificationLastHealthyAt\":null,\"certificationNote\":null,\"readyState\":null,\"readyTokenFile\":null,\"dispatchHold\":null},{\"id\":\"other\",\"backend\":\"zcode\",\"modelId\":\"p1/m1\",\"providerID\":null,\"effort\":\"max\",\"family\":\"未知族系\",\"wiring\":\"unwired\",\"traitsState\":\"present\",\"traits\":{\"ratings\":{\"research\":{\"stars\":null,\"basis\":null},\"code\":{\"stars\":null,\"basis\":null},\"review\":{\"stars\":null,\"basis\":null},\"design\":{\"stars\":null,\"basis\":null},\"longHorizon\":{\"stars\":null,\"basis\":null},\"writing\":{\"stars\":null,\"basis\":null},\"visual\":{\"stars\":null,\"basis\":null}},\"ratedAgainst\":null,\"cost\":\"GLM Coding Plan 订阅\",\"costTier\":1,\"caveats\":[],\"contextWindow\":{\"tokens\":1000000,\"source\":\"official（测试）\"},\"multimodal\":{\"image\":true,\"video\":false,\"source\":\"official\"},\"quotaPool\":\"GLM Coding Plan\"},\"ratingsState\":\"unrated\",\"reviewReasons\":[],\"certification\":null,\"certificationLastHealthyAt\":null,\"certificationNote\":null,\"readyState\":null,\"readyTokenFile\":null,\"dispatchHold\":null}],\"registryLanes\":[],\"issues\":[],\"lanesSha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"registryError\":null,\"traitsSha256\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"traitsScale\":\"5 最强；4 强；3 堪用；2 弱；1 不适合；null 未评\",\"costTierScale\":\"成本档：Owner 给的相对档位，0.5–5，数越小越便宜；不是价格倍数\",\"ownerRules\":[\"规则一（先）\",\"规则二（后）\"],\"quotaPoolNote\":\"同一 quotaPool 的车道共用一份额度：派其中一条会消耗同池其它车道的额度，限流或用尽时多半一起受限；不同池互不影响；各池的消耗倍数未测。\",\"dimensionLabels\":{\"research\":\"调研整理\",\"code\":\"写代码\",\"review\":\"抓 bug/把关\",\"design\":\"方案设计\",\"longHorizon\":\"长程自主\",\"writing\":\"文案\",\"visual\":\"视觉设计\"},\"sourceNotes\":{\"profile\":\"画像=分项星级与依据（measured 是 Lead 实测，owner 是 Owner 写在私有注册表的评分；有实测的维度以实测为准）；与车道表身份不一致即待复核\",\"certification\":\"认证=reliability 台账简表口径（不比较 effort，非当前执行画像适用性结论）；无匹配记录的原因未区分：无记录/身份不匹配/台账缺失或不可读\",\"readyState\":\"就绪=环境探测（口径同 wao onboarding；未接线/条目无效=跳过探测）\",\"dispatchHold\":\"暂停说明=私有注册表 lanePolicy 的 dispatchHold（Owner 原话；只告知不拦截，派发决定权在 Lead）\"}}";

const Q_NOW_ISO = "2026-12-04T12:00:00.000Z";
const Q_RESETS = [1_800_000_000, 1_800_000_600]; // 2027-01-15 08:00 / 08:10 UTC
const QUOTA_KEYS = ["status", "reasonCode", "limits", "resetCredits", "ordinaryUsageAllowed", "balances", "observedAt", "source"];

const qOkReading = (over = {}) => ({
  status: "ok",
  reasonCode: null,
  limits: [{
    limitId: "codex",
    limitName: "Codex",
    windows: [
      { windowMins: 300, usedPercent: 37, resetsAt: Q_RESETS[0], nextRegen: null },
      { windowMins: 10080, usedPercent: 81, resetsAt: Q_RESETS[1], nextRegen: null },
    ],
  }],
  resetCredits: 2,
  ordinaryUsageAllowed: true,
  balances: [],
  observedAt: Q_NOW_ISO,
  source: "codex-app-server",
  ...over,
});

/** 夹具：sol、astra（codex，共用额度池「codex 订阅」）与 other（zcode）。
 *  wired=false：三条都未接线——不跑就绪探测，输出与机器环境无关（逐字节对照用）。
 *  wired=true：三条都接线——就绪探测随机器变，断言只看额度行与"其余行不变"。
 *  privateAgent=true：注册表 agents 另带一个自包含条目 solo（zcode——无 PATH CLI
 *  探测面，readyState 恒 unknown，输出与机器环境无关）。 */
function makeQuotaEnv({ wired = false, privateAgent = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wao-lanescmd-quota-"));
  mkdirSync(join(dir, "runs"), { recursive: true });
  writeFileSync(join(dir, "lanes.json"), JSON.stringify({
    schema: 2,
    lanes: [
      { id: "sol", backend: "codex", model: { id: "gpt-test-sol" }, reasoning: { effort: "high" }, aliases: {} },
      { id: "astra", backend: "codex", model: { id: "gpt-test-astra" }, reasoning: { effort: "medium" }, aliases: {} },
      { id: "other", backend: "zcode", model: { id: "p1/m1" }, reasoning: { effort: "max" }, aliases: {} },
    ],
  }), "utf8");
  const laneOverrides = wired
    ? { sol: { cwd: dir }, astra: { cwd: dir }, other: { binary: "C:/wao-test-zcode/zcode.cjs", cwd: dir } }
    : {};
  // 275 批：成本档与 Owner 规则住私有注册表两键（值不变，取值来源换了）。
  writeFileSync(join(dir, "agents.json"), JSON.stringify({
    ownerRules: ["规则一（先）", "规则二（后）"],
    lanePolicy: { sol: { costTier: 3 }, astra: { costTier: 3 }, other: { costTier: 1 } },
    laneOverrides,
    ...(privateAgent ? {
      agents: {
        solo: { backend: "zcode", cwd: dir, binary: "C:/wao-test-zcode/zcode.cjs", model: { id: "p1/m1" }, reasoning: { effort: "max" } },
      },
    } : {}),
  }), "utf8");
  const traitsResult = {
    state: "ok", path: join(dir, "traits.json"), sha256: "b".repeat(64), scale: SCALE,
    costTierScale: "成本档：Owner 给的相对档位，0.5–5，数越小越便宜；不是价格倍数",
    observations: [],
    traits: {
      sol: baseEntry({ quotaPool: "codex 订阅", cost: "codex 订阅额度" }),
      astra: baseEntry({ quotaPool: "codex 订阅", cost: "codex 订阅额度" }),
      other: baseEntry({ quotaPool: "GLM Coding Plan", cost: "GLM Coding Plan 订阅" }),
    },
    invalidIds: [],
    issues: [],
  };
  return { dir, traitsResult };
}

/** 假读取器（经 config.laneQuota 缝注入）：只给 codex 后端的车道；作用域按车道名给
 *  （默认同一个 = 读的是同一份），上下文由能力调用一次算出。 */
function fakeQuotaReaders(produce = () => qOkReading(), scopeOf = () => "home-a") {
  const calls = [];
  return {
    calls,
    laneQuota: {
      cache: createQuotaCache(),
      userEnvReader: async () => undefined,
      readerFor: (agent) => {
        calls.push({ phase: "reader", id: agent.id, backend: agent.backend });
        if (agent.backend !== "codex") return null;
        return {
          source: "codex-app-server",
          contextOf: async () => ({
            ok: true, scopeKey: scopeOf(agent), childEnv: { LANE_FAKE_ENV: "1" }, cwd: agent.cwd,
          }),
          read: async (a, opts) => {
            calls.push({ phase: "read", id: a.id, context: opts.context });
            return produce(a);
          },
        };
      },
    },
  };
}

async function runQuotaLanes(dir, traitsResult, args, over = {}) {
  const chunks = [];
  const origLog = console.log;
  console.log = (...a) => { chunks.push(a.join(" ")); };
  const prevExit = process.exitCode;
  process.exitCode = undefined;
  let exitCode;
  try {
    await lanesCommand(
      ["--registry", join(dir, "agents.json"), "--run-dir", join(dir, "runs"), ...args],
      {
        registry: "config/agents.json", runDir: join(dir, "runs"),
        loadLanesConfigFn: () => lanesDocOf(dir),
        readLaneTraitsFn: () => traitsResult,
        nowMsFn: () => TBL_NOW,
        ...over,
      },
    );
  } finally {
    exitCode = process.exitCode;
    process.exitCode = prevExit;
    console.log = origLog;
  }
  const text = chunks.join("\n");
  return {
    text,
    lines: text.split("\n"),
    payload: args.includes("--json") ? JSON.parse(text) : null,
    exitCode,
  };
}

/** 文本面按车道切块：{ laneId: 该车道块（从 "lane X — " 行到下一块之前）}。 */
function laneBlocks(text) {
  const blocks = {};
  let current = null;
  for (const line of text.split("\n")) {
    const m = /^lane (\S+) — /.exec(line);
    if (m) {
      current = m[1];
      blocks[current] = [];
    }
    if (current) blocks[current].push(line);
  }
  return Object.fromEntries(Object.entries(blocks).map(([id, lines]) => [id, lines.join("\n")]));
}

/** 取车道块里"额度:"的值：单行直接取；折行时续行（4 空格缩进）拼回原文。 */
function quotaValueOf(block) {
  const lines = block.split("\n");
  const at = lines.findIndex((l) => l === "  额度:" || l.startsWith("  额度: "));
  assert.ok(at >= 0, `车道块里有额度行（实际块：\n${block}）`);
  if (lines[at] !== "  额度:") return lines[at].slice("  额度: ".length);
  const segs = [];
  for (let i = at + 1; i < lines.length && lines[i].startsWith("    "); i++) segs.push(lines[i].slice(4));
  assert.ok(segs.length > 0, "折行的额度行有续行");
  return segs.join("");
}

/** 去掉额度行（及其续行）后的行——用来比对"其余输出不变"。 */
function withoutQuotaLines(lines) {
  const out = [];
  let skipping = false;
  for (const line of lines) {
    if (line === "  额度:") {
      skipping = true;
      continue;
    }
    if (line.startsWith("  额度: ")) continue;
    if (skipping && line.startsWith("    ")) continue;
    skipping = false;
    out.push(line);
  }
  return out;
}

test("第 220 批 wao lanes：不带 --quota 时文本与 --json 输出与此前逐字节一致，且不去读额度", async () => {
  const { dir, traitsResult } = makeQuotaEnv();
  const readers = fakeQuotaReaders();
  try {
    const text = await runQuotaLanes(dir, traitsResult, [], { laneQuota: readers.laneQuota });
    assert.equal(text.text, GOLDEN_TEXT_BEFORE_QUOTA, "文本输出逐字节不变");
    assert.equal(readers.calls.length, 0, "不带 --quota 不问读取器、不起任何进程");

    const json = await runQuotaLanes(dir, traitsResult, ["--json"], { laneQuota: readers.laneQuota });
    const { registryPath: _registryPath, traitsPath: _traitsPath, ...rest } = json.payload;
    assert.equal(JSON.stringify(rest), GOLDEN_JSON_BEFORE_QUOTA, "--json 输出逐字节不变（只去掉临时目录路径）");
    for (const row of json.payload.lanes) assert.ok(!("quota" in row), `车道 ${row.id} 不带 quota 字段`);
    assert.equal(readers.calls.length, 0);
    assert.equal(text.exitCode, undefined, "退出码不变");
  } finally { cleanupDir(dir); }
});

test("第 220 批 wao lanes --quota：sol、astra 只读一次，两条显示同样内容并注明共用；非 codex 车道显示无数据源；其余输出不变", async () => {
  const { dir, traitsResult } = makeQuotaEnv({ wired: true });
  const readers = fakeQuotaReaders();
  try {
    const plain = await runQuotaLanes(dir, traitsResult, [], { laneQuota: readers.laneQuota });
    const withQuota = await runQuotaLanes(dir, traitsResult, ["--quota"], { laneQuota: readers.laneQuota });

    assert.deepEqual(readers.calls.filter((c) => c.phase === "read").map((c) => c.id), ["sol"],
      "sol、astra 共用一份额度——读取器只被调一次");
    assert.deepEqual(readers.calls.filter((c) => c.phase === "reader").map((c) => c.id), ["sol", "astra", "other"],
      "三条接线车道各问了一次能力（按声明序）");

    const blocks = laneBlocks(withQuota.text);
    assert.deepEqual(Object.keys(blocks), ["sol", "astra", "other"], "三条车道块都在");
    const solQuota = quotaValueOf(blocks.sol);
    const astraQuota = quotaValueOf(blocks.astra);
    assert.ok(solQuota.endsWith("；与 astra 共用"), `sol 注明与 astra 共用（实际：${solQuota}）`);
    assert.ok(astraQuota.endsWith("；与 sol 共用"), `astra 注明与 sol 共用（实际：${astraQuota}）`);
    assert.equal(
      solQuota.replace(/；与 astra 共用$/, ""),
      astraQuota.replace(/；与 sol 共用$/, ""),
      "两条车道显示同样的额度内容（只有共用对象的名字不同）",
    );
    assert.equal(quotaValueOf(blocks.other), "无数据源", "非 codex 车道显示无数据源");

    // 其余输出一字不改：去掉额度行后与不带开关时逐行相同；退出码不变。
    assert.deepEqual(withoutQuotaLines(withQuota.lines), plain.lines, "带 --quota 不改变其余输出");
    assert.equal(withQuota.exitCode, plain.exitCode, "退出码不变");

    // --json：每条车道多一个 quota 字段（闭集形状）。
    const json = await runQuotaLanes(dir, traitsResult, ["--json", "--quota"], { laneQuota: readers.laneQuota });
    for (const row of json.payload.lanes) assert.deepEqual(Object.keys(row.quota), QUOTA_KEYS, `车道 ${row.id} 的 quota 字段`);
    const byId = Object.fromEntries(json.payload.lanes.map((r) => [r.id, r.quota]));
    assert.deepEqual(byId.sol, qOkReading(), "sol 的 quota 就是读数闭集形状");
    assert.deepEqual(byId.astra, byId.sol, "共用额度池的两条车道是同一份读数（JSON 各自序列化，比内容）");
    assert.deepEqual(byId.other, {
      status: "no_source", reasonCode: null, limits: [], resetCredits: null, ordinaryUsageAllowed: null,
      balances: [], observedAt: byId.other.observedAt, source: null,
    }, "非 codex 车道：无数据源");
    assert.match(byId.other.observedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  } finally { cleanupDir(dir); }
});

test("第 220 批 wao lanes --quota：额度行写法——读数时间、每个窗口（长度说人话、本地重置时间）、重置券、可正常用量", async () => {
  const { dir, traitsResult } = makeQuotaEnv({ wired: true });
  const prevTz = process.env.TZ;
  process.env.TZ = "Asia/Shanghai"; // 固定时区：本地时间的写法可以逐字断言（UTC+8，无夏令时）
  try {
    const partial = qOkReading({
      resetCredits: null,
      ordinaryUsageAllowed: null,
      limits: [
        { limitId: "review", limitName: "Code Review", windows: [{ windowMins: null, usedPercent: 0, resetsAt: null, nextRegen: null }] },
        { limitId: null, limitName: null, windows: [] },
        ...qOkReading().limits,
      ],
    });
    const readers = fakeQuotaReaders(() => partial);
    const { text } = await runQuotaLanes(dir, traitsResult, ["--quota"], { laneQuota: readers.laneQuota });
    assert.equal(
      quotaValueOf(laneBlocks(text).sol),
      "读于 2026-12-04 20:00；Code Review: 窗口长度未知 已用 0%（重置时间未知）；额度: 无窗口数据；"
      + "Codex: 5 小时 已用 37%（重置 2027-01-15 16:00 UTC+08:00），"
      + "每周 已用 81%（重置 2027-01-15 16:10 UTC+08:00）；"
      + "与 astra 共用",
      "多个额度项才写名字；300 分钟=5 小时、10080 分钟=每周；重置只留本地时间；重置券与可正常用量为 null 时整段不写",
    );
  } finally {
    if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
    cleanupDir(dir);
  }
});

test("第 220 批 wao lanes --quota：读失败 → 读取失败（原因码），不改变其余输出与退出码；未接线车道 → 无数据源（不读）", async () => {
  const { dir, traitsResult } = makeQuotaEnv({ wired: true });
  const readers = fakeQuotaReaders(() => quotaReadingFailed("timeout", Q_NOW_ISO, "codex-app-server"));
  try {
    const plain = await runQuotaLanes(dir, traitsResult, [], { laneQuota: readers.laneQuota });
    const failed = await runQuotaLanes(dir, traitsResult, ["--quota"], { laneQuota: readers.laneQuota });
    const blocks = laneBlocks(failed.text);
    assert.equal(quotaValueOf(blocks.sol), "读取失败（timeout）；与 astra 共用");
    assert.equal(quotaValueOf(blocks.astra), "读取失败（timeout）；与 sol 共用");
    assert.equal(quotaValueOf(blocks.other), "无数据源");
    assert.deepEqual(withoutQuotaLines(failed.lines), plain.lines, "读失败不改变其余输出");
    assert.equal(failed.exitCode, plain.exitCode, "退出码不变");
    const json = await runQuotaLanes(dir, traitsResult, ["--json", "--quota"], { laneQuota: readers.laneQuota });
    assert.deepEqual(Object.keys(json.payload.lanes.find((r) => r.id === "sol").quota), QUOTA_KEYS);
  } finally { cleanupDir(dir); }

  // 未接线：不问读取器；文本写明为什么不读。
  const off = makeQuotaEnv();
  const idle = fakeQuotaReaders();
  try {
    const asJson = await runQuotaLanes(off.dir, off.traitsResult, ["--quota", "--json"], { laneQuota: idle.laneQuota });
    assert.equal(idle.calls.length, 0, "未接线的车道不去问读取器");
    for (const row of asJson.payload.lanes) assert.equal(row.quota.status, "no_source");
    const unwired = await runQuotaLanes(off.dir, off.traitsResult, ["--quota"], { laneQuota: idle.laneQuota });
    const blocks = laneBlocks(unwired.text);
    assert.equal(quotaValueOf(blocks.sol), "无数据源（车道未启用或条目无效，不读）", "没有读数就没有缓存键——不标共用");
    assert.equal(quotaValueOf(blocks.other), "无数据源（车道未启用或条目无效，不读）", "同样没有缓存键，不带共用注记");
  } finally { cleanupDir(off.dir); }
});

test("第 220 批 wao lanes --quota：只有缓存键相同才标共用——同一个额度池但作用域不同，各读一次、都不标", async () => {
  const { dir, traitsResult } = makeQuotaEnv({ wired: true });
  // sol、astra 在画像里同一个 quotaPool，但登录作用域不同（各用各的登录目录）。
  const readers = fakeQuotaReaders(() => qOkReading(), (agent) => `home-${agent.id}`);
  try {
    const { text } = await runQuotaLanes(dir, traitsResult, ["--quota"], { laneQuota: readers.laneQuota });
    assert.deepEqual(readers.calls.filter((c) => c.phase === "read").map((c) => c.id), ["sol", "astra"],
      "作用域不同的两条车道各读一次");
    const blocks = laneBlocks(text);
    assert.ok(!quotaValueOf(blocks.sol).includes("共用"), `sol 不标共用（实际：${quotaValueOf(blocks.sol)}）`);
    assert.ok(!quotaValueOf(blocks.astra).includes("共用"), `astra 不标共用（实际：${quotaValueOf(blocks.astra)}）`);
  } finally { cleanupDir(dir); }
});

test("第 220 批 wao lanes --quota：读数缺失兜底——quota 字段不消失、额度行照常写", () => {
  const readings = new Map([["sol", qOkReading()]]);
  const observedAt = "2026-12-04T12:34:56.000Z";
  assert.equal(quotaReadingFor(readings, "sol", observedAt), readings.get("sol"), "有的读数原样返回");
  assert.deepEqual(quotaReadingFor(readings, "astra", observedAt), noQuotaSource(observedAt), "缺的兜成 no_source");
  assert.deepEqual(quotaReadingFor(null, "sol", observedAt), noQuotaSource(observedAt), "整个读取结果缺席也兜得住");
  assert.deepEqual(Object.keys(quotaReadingFor(readings, "astra", observedAt)), QUOTA_KEYS, "兜底值仍是闭集形状");
});

// ── 第 287 批：本机私有车道（注册表 agents 自包含条目）───────────────────────

test("287 wao lanes：自包含条目列进『本机私有车道』节（接线/认证/就绪）；registry 额外键 issue 消失；--json 带 registryLanes", async () => {
  const { dir, traitsResult } = makeQuotaEnv({ privateAgent: true });
  try {
    const plain = await runQuotaLanes(dir, traitsResult, [], {});
    const lines = plain.lines;
    const sectionAt = lines.findIndex((l) => l === "本机私有车道（注册表 agents，不在车道表，没有画像）:");
    assert.ok(sectionAt > 0, "私有车道节标题在场");
    assert.ok(lines.findIndex((l) => l.startsWith("lane sol — ")) < sectionAt, "节在车道块之后");
    assert.deepEqual(lines.slice(sectionAt, sectionAt + 3), [
      "本机私有车道（注册表 agents，不在车道表，没有画像）:",
      "  solo — zcode · p1/m1 · provider null · effort max",
      "    认证: 无匹配记录；就绪: unknown",
    ], "每条两行（不带 --quota）：身份 + 接线/认证/就绪（zcode 无 CLI 探测面，readyState 恒 unknown）");
    assert.ok(!plain.text.includes("registry 额外键"), "额外键不再报 issue");
    assert.equal(plain.exitCode, undefined, "私有车道不改退出码");

    const json = await runQuotaLanes(dir, traitsResult, ["--json"], {});
    assert.deepEqual(json.payload.registryLanes.map((r) => [r.id, r.backend, r.modelId, r.providerID, r.effort, r.wiring]), [
      ["solo", "zcode", "p1/m1", null, "max", "wired"],
    ], "--json registryLanes 行形状");
    assert.ok(!("quota" in json.payload.registryLanes[0]), "不带 --quota 时无 quota 字段");
  } finally { cleanupDir(dir); }
});

test("287 wao lanes --quota：私有车道也被读（--json 带 quota 字段、文本节带额度行）；无数据源如实写", async () => {
  const { dir, traitsResult } = makeQuotaEnv({ wired: true, privateAgent: true });
  const readers = fakeQuotaReaders();
  try {
    const json = await runQuotaLanes(dir, traitsResult, ["--json", "--quota"], { laneQuota: readers.laneQuota });
    assert.deepEqual(readers.calls.filter((c) => c.phase === "reader").map((c) => c.id), ["sol", "astra", "other", "solo"],
      "私有车道也问了一次能力（车道行之后）");
    assert.deepEqual(Object.keys(json.payload.registryLanes[0].quota), QUOTA_KEYS, "--json 私有车道带 quota 字段");
    assert.equal(json.payload.registryLanes[0].quota.status, "no_source", "zcode 私有车道无数据源");

    const text = await runQuotaLanes(dir, traitsResult, ["--quota"], { laneQuota: readers.laneQuota });
    const sectionAt = text.lines.findIndex((l) => l === "本机私有车道（注册表 agents，不在车道表，没有画像）:");
    assert.match(text.lines[sectionAt + 3], /^    额度: 无数据源$/, "带 --quota 每条第三行=额度（无数据源）");
    assert.equal(text.exitCode, undefined, "读失败/无数据源不改退出码");
  } finally { cleanupDir(dir); }
});

test("287 wao lanes --quota：私有车道额度行写 nextRegen 与 balances；不带这些事实的窗口照旧", async () => {
  const { dir, traitsResult } = makeQuotaEnv({ privateAgent: true });
  const privateReading = {
    status: "ok", reasonCode: null,
    limits: [{ limitId: "planWeeklyLimit", limitName: null, windows: [
      { windowMins: 10080, usedPercent: 25, resetsAt: null, nextRegen: { percent: 2, at: Date.parse("2026-12-13T11:26:33.000Z") / 1000 } },
    ] }],
    resetCredits: null, ordinaryUsageAllowed: null,
    balances: [{ currency: "CNY", total: 0 }],
    observedAt: "2026-12-13T09:00:00.000Z",
    source: "provider-quota-api",
  };
  const laneQuota = {
    cache: createQuotaCache(),
    userEnvReader: async () => undefined,
    readerFor: (agent) => (agent.id === "solo" ? {
      source: "provider-quota-api",
      contextOf: async () => ({ ok: true, scopeKey: "home-solo", childEnv: {}, cwd: agent.cwd }),
      read: async () => privateReading,
    } : null),
  };
  const prevTz = process.env.TZ;
  process.env.TZ = "Asia/Shanghai"; // 固定时区：恢复时刻的写法可逐字断言（UTC+8）
  try {
    const { lines } = await runQuotaLanes(dir, traitsResult, ["--quota"], { laneQuota });
    const sectionAt = lines.findIndex((l) => l === "本机私有车道（注册表 agents，不在车道表，没有画像）:");
    assert.equal(
      lines[sectionAt + 3],
      "    额度: 读于 2026-12-13 17:00；每周 已用 25%（下次恢复 2%：2026-12-13 19:26 UTC+08:00）；余额 CNY 0.00",
      "单项额度不写名字；下次恢复 N% 替代重置时间未知、只留本地时间；余额一行；null 的重置券/可正常用量不写",
    );
  } finally {
    if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
    cleanupDir(dir);
  }
});

test("287 wao lanes：车道表不可用时私有车道节整个省略（原车道不冒充私有车道）", async () => {
  const { dir, traitsResult } = makeQuotaEnv({ privateAgent: true });
  try {
    const badDoc = () => ({ ok: false, path: join(dir, "lanes.json"), sha256: null, lanes: [], issues: ["结构坏"], rolesHint: [] });
    const { text, payload, exitCode } = await runQuotaLanes(dir, traitsResult, ["--json", "--quota"], { loadLanesConfigFn: badDoc });
    assert.ok(!text.includes("本机私有车道"), "文本不写私有车道节");
    assert.deepEqual(payload.registryLanes, [], "--json registryLanes 为空");
    assert.equal(payload.state, "lanes_invalid");
    assert.equal(exitCode, 1, "表不可用仍 exitCode 1");
  } finally { cleanupDir(dir); }
});

// ── 本批新增：派工路线（--quota 且注册表写了路线表时）─────────────────────────
// 路线块在输出最前面（对照表之前）：每用途一行"用途 → 车道  理由"，有加用车道附
// 一行；路线表写坏不报错退出（一行说明 + issues）；没写路线表时不输出这一块、
// --json 不加 lanePlan。路线状态文件经 config.routeStatePath 注入临时路径——测试
// 绝不碰真实路径。读取器沿用上面的假读取器（不起进程）。

/** routes 版夹具：在 makeQuotaEnv 的注册表里加顶层 routes；路线状态文件用临时路径。 */
function makeRoutesEnv(routes, wired = true) {
  const { dir, traitsResult } = makeQuotaEnv({ wired });
  if (routes !== undefined) {
    const doc = JSON.parse(readFileSync(join(dir, "agents.json"), "utf8"));
    doc.routes = routes;
    writeFileSync(join(dir, "agents.json"), JSON.stringify(doc), "utf8");
  }
  return { dir, traitsResult, routeStatePath: join(dir, "route-state.json") };
}

test("本批 wao lanes --quota + routes：派工路线块在最前面；rotate 从轮换记录的下一格开始；escalate 附可加用；--json 带 lanePlan", async () => {
  const env = makeRoutesEnv({
    "plan-review": { order: ["sol", "astra"], mode: "rotate", escalate: ["other"] },
    worker: { order: [["sol", "astra"], "other"], mode: "first" },
    quota: { watchBelowPct: 42.9 },
    notes: ["先省额度"],
  });
  // 周窗口剩 90%（订阅类，比值 <1 但 ≥42.9 线）→ normal：first 模式的"按首选"与
  // rotate 的"从上一单的下一格轮到"才走得到（紧张的格会转去别的候选）。
  const readers = fakeQuotaReaders(() => qOkReading({
    limits: [{
      limitId: "codex", limitName: "Codex",
      windows: [
        { windowMins: 300, usedPercent: 10, resetsAt: Q_RESETS[0], nextRegen: null },
        { windowMins: 10080, usedPercent: 10, resetsAt: Q_RESETS[1], nextRegen: null },
      ],
    }],
  }));
  try {
    // 轮换记录：上一单 plan-review 派给了 sol → 这次从下一格开始，取 astra。
    writeFileSync(env.routeStatePath, JSON.stringify({
      version: 1,
      rotation: { "plan-review": { lane: "sol", runId: "run_prev", at: "2026-12-03T12:00:00.000Z" } },
      regenTight: {},
    }), "utf8");
    const run = await runQuotaLanes(env.dir, env.traitsResult, ["--quota"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    const lines = run.lines;
    const blockAt = lines.findIndex((l) => l === "派工路线:");
    assert.ok(blockAt > 0 && blockAt < 6, `派工路线块在输出最前面（实际位置 ${blockAt}）`);
    assert.match(lines[blockAt + 1], /^  plan-review → astra  /, `rotate 从上一单的下一格开始（实际：${lines[blockAt + 1]}）`);
    assert.match(lines[blockAt + 2], /^    可加用 other/, "escalate 附可加用一行");
    assert.match(lines[blockAt + 3], /^  worker → sol  /, "first 模式按首选（组内 sol 能用）");
    assert.ok(lines[blockAt + 4] === "" || !lines[blockAt + 4].startsWith("    可加用"), "worker 没有 escalate 不附行");
    // 其余输出照旧：对照表标题仍在路线块之后。
    assert.ok(lines.some((l) => l.startsWith("车道对照表")), "对照表照常渲染");

    const json = await runQuotaLanes(env.dir, env.traitsResult, ["--quota", "--json"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.ok(json.payload.lanePlan, "--json 带 lanePlan");
    assert.deepEqual(Object.keys(json.payload.lanePlan.purposes), ["plan-review", "worker"], "用途按闭集顺序");
    assert.equal(json.payload.lanePlan.purposes["plan-review"].pick, "astra");
    assert.deepEqual(json.payload.lanePlan.purposes["plan-review"].escalate, ["other"]);
    assert.deepEqual(json.payload.lanePlan.notes, ["先省额度"]);
    assert.deepEqual(json.payload.lanePlan.issues, []);
    assert.equal(json.payload.lanePlan.purposes["plan-review"].firm, true, "读数都已知（订阅类）→ firm");
  } finally { cleanupDir(env.dir); }
});

test("本批 wao lanes --quota + routes：滚动恢复读数的紧张标记写进注入的路线状态文件", async () => {
  const env = makeRoutesEnv({
    worker: { order: ["sol"], mode: "first" },
  });
  try {
    // 剩 19%（已用 81 的周窗口改成无重置时刻、带 nextRegen）：≤20 → 紧张。
    const readers = fakeQuotaReaders(() => qOkReading({
      limits: [{ limitId: "codex", limitName: "Codex", windows: [{ windowMins: 10080, usedPercent: 81, resetsAt: null, nextRegen: { percent: 2, at: 1_800_000_600 } }] }],
    }));
    await runQuotaLanes(env.dir, env.traitsResult, ["--quota"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    const saved = JSON.parse(readFileSync(env.routeStatePath, "utf8"));
    const cacheKey = JSON.stringify(["codex-app-server", "home-a"]);
    assert.deepEqual(saved, { version: 1, rotation: {}, regenTight: { [cacheKey]: true } }, "紧张标记按缓存键落盘");
  } finally { cleanupDir(env.dir); }
});

test("本批 wao lanes --quota + routes 写坏：一行说明 + issues，退出码与其余输出照旧；--json lanePlan 只有 issues", async () => {
  const env = makeRoutesEnv({
    worker: { order: ["sol"], mode: "最快" },
  });
  const readers = fakeQuotaReaders();
  try {
    const run = await runQuotaLanes(env.dir, env.traitsResult, ["--quota"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    const at = run.lines.findIndex((l) => l.startsWith("派工路线（路线表有问题"));
    assert.ok(at > 0, "有一行降级说明");
    assert.ok(run.lines[at + 1].startsWith("  - "), "issue 随说明列出");
    assert.ok(!run.lines.some((l) => l === "派工路线:"), "没有正常路线块");
    assert.equal(run.exitCode, undefined, "路线表写坏不改变退出码");
    assert.ok(run.lines.some((l) => l.startsWith("车道对照表")), "其余输出照旧");

    const json = await runQuotaLanes(env.dir, env.traitsResult, ["--quota", "--json"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.deepEqual(json.payload.lanePlan.purposes, {});
    assert.equal(json.payload.lanePlan.issues.length, 1);
    assert.match(json.payload.lanePlan.issues[0], /mode 不合法/);
  } finally { cleanupDir(env.dir); }
});

test("本批 wao lanes --quota 没写 routes：没有路线块、--json 无 lanePlan，其余输出不变", async () => {
  const env = makeRoutesEnv(undefined);
  const readers = fakeQuotaReaders();
  try {
    const run = await runQuotaLanes(env.dir, env.traitsResult, ["--quota"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.ok(!run.text.includes("派工路线"), "没写路线表不出块");
    assert.equal(existsSync(env.routeStatePath), false, "没写路线表也不碰路线状态文件");
    const json = await runQuotaLanes(env.dir, env.traitsResult, ["--quota", "--json"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.ok(!("lanePlan" in json.payload), "--json 不加 lanePlan 字段");
  } finally { cleanupDir(env.dir); }
});

// ── 本批新增：注册表路线表（顶层 routes）的解析与降级（句柄面）──────────────
// 按本批任务书"放进现有合适的注册表测试文件"的意图放在这里：本文件已持有
// `wao lanes --quota` × 注册表 routes 的夹具与命令面断言，而 test/registry-roles/
// registry.test.js 不在本批交付的授权路径清单里。与 ownerRules/lanePolicy 同一套
// 纪律：坏值不抛、按档降级——结构坏（不是对象、mode 非法、order 为空或格形不对、
// fallback 成环或指向不存在的用途）整表降级为 routes=null + issues；单个车道 id
// 不在车道表也不在注册表私有车道里只把它从该路线去掉并记 issue。两个句柄
// （注册表句柄与降级句柄）都有 routes()。

const ROUTES_LANES_DOC = {
  ok: true, sha256: "c".repeat(64),
  lanes: [
    { id: "lane-a", backend: "codex", model: { id: "gpt-x" } },
    { id: "lane-b", backend: "zcode", model: { id: "p/m" } },
  ],
  issues: [], rolesHint: [],
};

async function registryWithRoutes(routes) {
  const dir = mkdtempSync(join(tmpdir(), "wao-routes-reg-"));
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({
    laneOverrides: { "lane-a": {} },
    agents: { priv1: { backend: "codex", cwd: "D:/wao-routes" } },
    ...(routes !== undefined ? { routes } : {}),
  }), "utf8");
  const registry = await readRegistry(registryPath, ROUTES_LANES_DOC);
  return { registry, dir };
}

test("routes 解析：合法路线表挂在句柄上（私有车道算合法车道、quota/notes 原样提取）", async () => {
  const { registry, dir } = await registryWithRoutes({
    "worker": { order: ["lane-b", ["lane-a", "priv1"]], mode: "first", escalate: ["lane-a"] },
    "plan-review": { order: ["lane-a"], mode: "rotate", fallback: "worker" },
    quota: { watchBelowPct: 30, regen: { tightAtPct: 15 }, balanceStopBelow: { CNY: 20 }, usdToCny: 7 },
    notes: ["先省额度", "会审优先"],
  });
  try {
    const { routes, issues } = registry.routes();
    assert.deepEqual(issues, []);
    assert.deepEqual(Object.keys(routes.purposes), ["worker", "plan-review"], "purposes 保留书写顺序（闭集顺序是 routePlan 输出面的契约）");
    assert.deepEqual(routes.purposes.worker.order, [["lane-b"], ["lane-a", "priv1"]], "私有车道 priv1 是合法路线车道");
    assert.deepEqual(routes.purposes.worker.escalate, ["lane-a"]);
    assert.deepEqual(routes.purposes["plan-review"].fallback, "worker");
    assert.deepEqual(routes.quota, {
      watchBelowPct: 30, regen: { tightAtPct: 15 }, balanceStopBelow: { CNY: 20 }, usdToCny: 7,
    }, "quota 只收合法字段");
    assert.deepEqual(routes.notes, ["先省额度", "会审优先"]);
  } finally { cleanupDir(dir); }
});

test("routes 解析：没写 = { routes: null, issues: [] }；只有未知用途键 = 表在场但 purposes 空", async () => {
  const absent = await registryWithRoutes(undefined);
  try {
    assert.deepEqual(absent.registry.routes(), { routes: null, issues: [] });
  } finally { cleanupDir(absent.dir); }
  const unknownPurpose = await registryWithRoutes({ bogus: { order: ["lane-a"], mode: "first" } });
  try {
    const { routes, issues } = unknownPurpose.registry.routes();
    assert.deepEqual([routes.purposes, issues], [{}, []], "未知用途键不进 purposes（lanePlan 面报'没有可算的用途'）");
  } finally { cleanupDir(unknownPurpose.dir); }
});

test("routes 解析：结构坏整表降级（mode 非法 / order 为空 / 格形不对 / fallback 指向不存在的用途 / 成环 / routes 不是对象）", async () => {
  for (const [routes, fragment] of [
    [{ worker: { order: ["lane-a"], mode: "最快" } }, "mode 不合法"],
    [{ worker: { order: [], mode: "first" } }, "order 不能为空"],
    [{ worker: { order: [42], mode: "first" } }, "格必须是车道 id"],
    [{ worker: { order: ["lane-a"], mode: "first", fallback: "nope" } }, "fallback 不合法"],
    [{ worker: { order: ["lane-a"], mode: "first", fallback: "worker" } }, "fallback 成环"],
    [{ worker: { order: ["lane-a"], mode: "first", fallback: "image" },
       image: { order: ["lane-a"], mode: "first", fallback: "worker" } }, "fallback 成环"],
    ["不是对象", "必须是对象"],
  ]) {
    const { registry, dir } = await registryWithRoutes(routes);
    try {
      const { routes: table, issues } = registry.routes();
      assert.equal(table, null, `${fragment}: 整表降级`);
      assert.ok(issues.some((i) => i.includes(fragment)), `${fragment}: issue 点名原因（实际：${JSON.stringify(issues)}）`);
    } finally { cleanupDir(dir); }
  }
  // escalate 坏形状：只去掉 escalate（逐字段降级），路线其余部分照常。
  const escalateBad = await registryWithRoutes({ worker: { order: ["lane-a"], escalate: "lane-a", mode: "first" } });
  try {
    const { routes, issues } = escalateBad.registry.routes();
    assert.notEqual(routes, null, "escalate 坏形状不是结构坏");
    assert.deepEqual(routes.purposes.worker.escalate, [], "escalate 去掉");
    assert.ok(issues.some((i) => i.includes("escalate 不合法")));
  } finally { cleanupDir(escalateBad.dir); }
});

test("routes 解析：单个未知车道 id 只从该路线去掉并记 issue，其余照常；escalate 同口径", async () => {
  const { registry, dir } = await registryWithRoutes({
    worker: { order: ["ghost", ["lane-a", "nope2"]], mode: "first", escalate: ["priv1", "nope3"] },
  });
  try {
    const { routes, issues } = registry.routes();
    assert.notEqual(routes, null, "去 id 不是结构坏，路线照常");
    assert.deepEqual(routes.purposes.worker.order, [["lane-a"]], "ghost 整格去掉、组内去掉 nope2");
    assert.deepEqual(routes.purposes.worker.escalate, ["priv1"]);
    assert.equal(issues.length, 3, "每个未知 id 一条 issue");
    assert.ok(issues.every((i) => i.includes("不在车道表也不在注册表私有车道")));
  } finally { cleanupDir(dir); }
});

test("routes 解析：降级句柄（注册表读不出时的宽松读取）也带 routes()；归属判定没有表时不做", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-routes-fallback-"));
  const registryPath = join(dir, "agents.json");
  // registryFromDoc 会拒收（agents 撞车道 id），但原文是合法 JSON：降级句柄仍能解析 routes。
  writeFileSync(registryPath, JSON.stringify({
    laneOverrides: { "lane-a": {} },
    agents: { "lane-a": { backend: "codex", cwd: "D:/wao-routes" } },
    routes: { worker: { order: ["ghost-lane"], mode: "first" } },
  }), "utf8");
  try {
    const handle = makeLaneFactsHandle(ROUTES_LANES_DOC, { registryPath });
    const { routes, issues } = handle.routes();
    assert.notEqual(routes, null, "降级句柄解析 routes（宽松读取）");
    assert.deepEqual(routes.purposes.worker.order, [["ghost-lane"]], "没有可靠的表就不做车道归属判定（unknown 留给计算面兜底）");
    assert.deepEqual(issues, []);
    // 对象注入缝（无注册表概念）：routes=null、issues 空。
    const bare = makeLaneFactsHandle(ROUTES_LANES_DOC);
    assert.deepEqual(bare.routes(), { routes: null, issues: [] });
  } finally { cleanupDir(dir); }
});

test("routes 解析：registry validate 按通道分报（坏值进 issues，未知键/未知用途进 infos）", () => {
  const bad = { laneOverrides: { "lane-a": {} }, routes: { worker: { order: ["lane-a"], mode: "最快" } } };
  assert.ok(validateRegistryBlocks(bad, ROUTES_LANES_DOC).issues.some((i) => i.includes("mode 不合法")), "结构坏进 issues");
  const doc = {
    laneOverrides: { "lane-a": {} },
    routes: {
      worker: { order: ["ghost", "lane-a"], mode: "first" },
      bogus: { order: ["lane-a"], mode: "first" },
    },
  };
  const { issues, infos } = validateRegistryBlocks(doc, ROUTES_LANES_DOC);
  assert.ok(issues.some((i) => i.includes("ghost") && i.includes("去掉")), "未知车道 id 进 issues");
  assert.ok(infos.some((i) => i.includes("bogus") && i.includes("不是已知用途")), "未知用途进 infos");
});

// ── 续修第二轮：路线块的准则与提示行；紧张标记沿用的读写；降级不碰路线状态文件 ──

test("本批 wao lanes --quota + routes：块尾列准则（notes）与路线表提示（issues）；--json 同源", async () => {
  const env = makeRoutesEnv({
    "plan-review": { order: ["sol", "ghost", "astra"], mode: "rotate" },
    worker: { order: ["sol"], mode: "first", quota: {} },
    notes: ["先省额度", "会审优先"],
    quota: { watchBelowPct: 42.9, bogus: 1 },
  });
  const readers = fakeQuotaReaders(() => qOkReading({
    limits: [{
      limitId: "codex", limitName: "Codex",
      windows: [
        { windowMins: 300, usedPercent: 10, resetsAt: Q_RESETS[0], nextRegen: null },
        { windowMins: 10080, usedPercent: 10, resetsAt: Q_RESETS[1], nextRegen: null },
      ],
    }],
  }));
  try {
    const run = await runQuotaLanes(env.dir, env.traitsResult, ["--quota"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    const notesAt = run.lines.findIndex((l) => l === "  准则：");
    assert.ok(notesAt > 0, "块尾有准则：行");
    assert.deepEqual(run.lines.slice(notesAt + 1, notesAt + 3), ["    - 先省额度", "    - 会审优先"], "准则逐条列出");
    const hintAt = run.lines.findIndex((l) => l === "  路线表提示：");
    assert.ok(hintAt > notesAt, "提示行在准则之后");
    assert.ok(run.lines.slice(hintAt).some((l) => l.includes("ghost") && l.includes("去掉")), "去掉的未知车道随提示列出");
    const json = await runQuotaLanes(env.dir, env.traitsResult, ["--quota", "--json"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.deepEqual(json.payload.lanePlan.notes, ["先省额度", "会审优先"]);
    assert.ok(json.payload.lanePlan.issues.some((i) => i.includes("ghost")), "--json issues 同源");
    assert.deepEqual(json.payload.lanePlan.purposes["plan-review"].skipped, [],
      "解析时去掉的车道不进 order，也就不在 skipped——它以 issue 报告");
  } finally { cleanupDir(env.dir); }
});

test("本批 wao lanes --quota + routes：沿用路线状态文件里的紧张标记（true + 剩 30% → tight 且不写盘；剩 50% → 解除删键）", async (t) => {
  const env = makeRoutesEnv({ worker: { order: ["sol"], mode: "first" } });
  const cacheKey = JSON.stringify(["codex-app-server", "home-a"]);
  try {
    // 文件里已有 true；读数剩 35%（介于 20–40）→ 沿用紧张（没沿用会是 normal 的
    // 轮换理由），标记没变不写盘。
    const rolling = () => qOkReading({
      limits: [{ limitId: "codex", limitName: "Codex", windows: [{ windowMins: 10080, usedPercent: 65, resetsAt: null, nextRegen: { percent: 2, at: 1_800_000_600 } }] }],
    });
    writeFileSync(env.routeStatePath, JSON.stringify({ version: 1, rotation: {}, regenTight: { [cacheKey]: true } }));
    const readers30 = fakeQuotaReaders(() => rolling());
    const run30 = await runQuotaLanes(env.dir, env.traitsResult, ["--quota"], {
      laneQuota: readers30.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.match(run30.text, /候选都紧张，取第一条能用的：sol 剩 35%/, "沿用落盘的紧张标记（否则理由会是 normal 的轮换句）");
    assert.deepEqual(
      JSON.parse(readFileSync(env.routeStatePath, "utf8")),
      { version: 1, rotation: {}, regenTight: { [cacheKey]: true } },
      "标记没变，不写盘",
    );
    // 恢复到剩 50%（≥40）→ 解除并删键。
    const readers50 = fakeQuotaReaders(() => qOkReading({
      limits: [{ limitId: "codex", limitName: "Codex", windows: [{ windowMins: 10080, usedPercent: 50, resetsAt: null, nextRegen: { percent: 2, at: 1_800_000_600 } }] }],
    }));
    const run50 = await runQuotaLanes(env.dir, env.traitsResult, ["--quota"], {
      laneQuota: readers50.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.match(run50.text, /sol 剩 50%，按首选/, "解除后 sol 恢复成可用非紧张的首选");
    assert.deepEqual(JSON.parse(readFileSync(env.routeStatePath, "utf8")), { version: 1, rotation: {}, regenTight: {} }, "解除即删键");
  } finally { cleanupDir(env.dir); }
});

test("本批 wao lanes --quota + routes 整表降级：不读也不写路线状态文件", async () => {
  const env = makeRoutesEnv({ worker: { order: ["sol"], mode: "最快" } });
  const readers = fakeQuotaReaders();
  try {
    const run = await runQuotaLanes(env.dir, env.traitsResult, ["--quota"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.ok(run.text.includes("路线表有问题"), "降级说明在场");
    assert.equal(existsSync(env.routeStatePath), false, "整表降级不碰路线状态文件");
  } finally { cleanupDir(env.dir); }
});

test("routes 解析：坏的 quota 字段进 issues 并落缺省；坏 notes 进 issue 且 notes=[]", async () => {
  const { registry, dir } = await registryWithRoutes({
    worker: { order: ["lane-a"], mode: "first", priority: "high" },
    quota: { watchBelowPct: 500, regen: { tightAtPct: 15, bogusAt: 1, clearAtPct: 40, surplusAbovePct: 80 }, balanceStopBelow: { CNY: -3, USD: 2 }, usdToCny: 7, mystery: true },
    notes: ["合法的一条", 42],
  });
  try {
    const { routes, issues } = registry.routes();
    assert.notEqual(routes, null, "坏字段逐个降级，不整表降级");
    assert.deepEqual(routes.notes, [], "坏 notes 按未给（[]）");
    assert.deepEqual(routes.quota, { regen: { tightAtPct: 15, clearAtPct: 40, surplusAbovePct: 80 }, balanceStopBelow: { USD: 2 }, usdToCny: 7 },
      "watchBelowPct=500 坏→缺省；CNY=-3 坏→该条去掉；USD=2 保留");
    assert.ok(issues.some((i) => i.includes("watchBelowPct 不合法")), "坏 watchBelowPct 进 issues");
    assert.ok(issues.some((i) => i.includes("CNY") && i.includes("按缺省处理")), "坏停用线如实说'按缺省处理'（CNY 缺省是 10，不是不判）");
    assert.ok(issues.some((i) => i.includes("notes 不合法")), "坏 notes 进 issues");
    // 未知子键的 infos 走 registry validate 通道（handle.routes() 的形状只有 routes+issues）。
    const doc = JSON.parse(readFileSync(join(dir, "agents.json"), "utf8"));
    const { infos } = validateRegistryBlocks(doc, ROUTES_LANES_DOC);
    assert.ok(infos.some((i) => i.includes('.priority') && i.includes("未知键")), "路线对象的未知子键进 infos");
    assert.ok(infos.some((i) => i.includes("quota.mystery") && i.includes("未知键")), "quota 的未知子键进 infos");
    assert.ok(infos.some((i) => i.includes("regen.bogusAt") && i.includes("未知键")), "regen 的未知子键进 infos");
  } finally { cleanupDir(dir); }
});

test("本批 wao lanes --quota + routes：冻住的观察时钟下，路线状态锁被占且未过期 → 在等待上限内返回且不写盘（lockClockFn 缝）", async (t) => {
  const env = makeRoutesEnv({ worker: { order: ["sol"], mode: "first" } });
  try {
    // 活锁：别人刚盖戳、未过期。观察时钟冻住（TBL_NOW）——锁时钟用真实的 lockClockFn。
    const lockPath = join(env.dir, "route-state.lock");
    writeFileSync(lockPath, JSON.stringify({ holder: "someone-else", at: Date.now() }));
    // rolling tight 且文件里没有标记 → 标记要变 → 会尝试进锁（冻住的观察时钟不影响）。
    const readers = fakeQuotaReaders(() => qOkReading({
      limits: [{ limitId: "codex", limitName: "Codex", windows: [{ windowMins: 10080, usedPercent: 85, resetsAt: null, nextRegen: { percent: 2, at: 1_800_000_600 } }] }],
    }));
    const started = Date.now();
    const run = await runQuotaLanes(env.dir, env.traitsResult, ["--quota"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
      lockClockFn: Date.now,
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 10_000, `在上限内返回（实际 ${elapsed}ms；锁时钟错用冻住的 nowMsFn 会在这里挂死）`);
    assert.match(run.text, /派工路线:/, "显示照常（写不了不连累）");
    assert.equal(existsSync(env.routeStatePath), false, "没拿到锁：不写盘");
    assert.deepEqual(JSON.parse(readFileSync(lockPath, "utf8")), { holder: "someone-else", at: JSON.parse(readFileSync(lockPath, "utf8")).at }, "别人的锁原样保留");
  } finally { cleanupDir(env.dir); }
});
