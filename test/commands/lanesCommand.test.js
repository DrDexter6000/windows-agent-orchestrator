// test/commands/lanesCommand.test.js
//
// 0064：`wao lanes` 命令适配层钉（夹具面——registry 与车道表）：
//   - 第 160 批：--lanes-file 删除（传它报未知选项）；任何 --registry 都与本次请求
//     的车道表合成——没有配对/停用规则，也没有 drift 栏；
//   - 车道表不可用：先报告表不可用（不对原始条目 listAgents() 抛缺 backend）；
//   - --json 白名单投影：不泄漏 cwd/sessionReuse/missingCredentialEnvNames；
//   - 车道表权威失败：exitCode 1 + 不渲染正常车道面；
//   - 未知选项 fail-fast。
//   - 287 批：注册表自包含条目（私有车道）进额度表与详情视图。
//   - 344 批（本批）：缺省一屏=此刻+派工路线+准则+车道额度表+详情行（不再需要
//     --quota，旗标照收无开关效果）；每条车道的全部细节移到 `wao lanes <车道>`
//     （不认识的 id 报错并列出可用 id）；--json 形状保留（行加 quota、顶层加
//     lanePlan）。额度缺省就读——所以**每个** lanesCommand 调用都注入假读取器
//     （本文件不起任何子进程、不读真实用户环境、绝不读写真实快照与路线状态文件；
//     真实工厂 + 假 app-server 的端到端在 test/commands/lanesQuotaProcess.test.js）。
// readyState 断言只验闭集成员（真探测随机器环境变化——不断言具体值）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { lanesCommand, quotaReadingFor } from "../../src/commands/lanes.js";
// 222 批：共用额度固定说明（生产现行字符串逐字取 SSOT——文案一改测试即红）。
import { QUOTA_POOL_NOTE } from "../../src/application/lanesView.js";
import { displayWidth } from "../../src/application/onboarding.js";
import { loadLanesConfig } from "../../src/dispatchResolution.js";
import { makeLaneFactsHandle, readRegistry, validateRegistryBlocks } from "../../src/registry.js";
import { createQuotaCache } from "../../src/application/laneQuota.js";
import { LANE_PLAN_ISSUES_MAX } from "../../src/application/routePlan.js";
import { noQuotaSource, quotaReadingFailed } from "../../src/backends/quotaRead.js";

// zcode 车道的 binary 必须是本机形状的绝对路径（不要求文件存在）。
const ZCODE_BINARY = resolve("/wao-test-zcode/zcode.cjs");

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
      l1: { binary: ZCODE_BINARY, cwd: dir },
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

// 344 批：额度缺省就读——零读取器缝（全部 no_source，不问真实能力、不读用户环境）。
function noReaders() {
  return {
    cache: createQuotaCache(),
    userEnvReader: async () => undefined,
    readerFor: () => null,
    now: () => TBL_NOW,
  };
}

test("wao lanes l1/l2 详情：drift 判定/cert null 语义/readyState 闭集（0065：seatRole 列退役）", async () => {
  const dir = makeEnv();
  try {
    const run = async (laneId) => {
      const lines = [];
      const origLog = console.log;
      console.log = (...a) => { lines.push(a.join(" ")); };
      try {
        await lanesCommand(
          [laneId, "--registry", join(dir, "agents.json"), "--run-dir", join(dir, "runs")],
          {
            registry: join(dir, "agents.json"),
            runDir: join(dir, "runs"),
            loadLanesConfigFn: () => lanesDocOf(dir),
            laneQuota: noReaders(),
          },
        );
      } finally { console.log = origLog; }
      return lines.join("\n");
    };
    const l1 = await run("l1");
    const l2 = await run("l2");
    assert.match(l1, /^lane l1 — .+ · 推断族系 \S+$/m, "车道行带推断族系（决定 0090）");
    assert.match(l1, /认证: certified（lastHealthy 2026-10-06T00:00:00\.000Z）；就绪: \S+/,
      "台账匹配记录并入认证/就绪一行");
    assert.ok(l2.includes("认证: 无匹配记录"), "l2 身份不匹配→null 的收敛文案");
    for (const [label, text] of [["l1", l1], ["l2", l2]]) {
      assert.ok(!text.includes("漂移"), `${label}：drift 栏已删除（四轴只从车道表来，注册表无第二份轴可漂移）`);
      assert.ok(!text.includes("私有残留四轴"), `${label}：不再有残留四轴观察`);
      assert.ok(!text.includes("seatRole:"), `${label}：seatRole 列已退役（0065）`);
    }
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
        { registry: join(dir, "agents.json"), runDir: join(dir, "runs"), loadLanesConfigFn: () => badDoc, laneQuota: noReaders() },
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
        { registry: "config/agents.json", runDir: join(dir, "runs"), loadLanesConfigFn: () => lanesDocOf(dir), laneQuota: noReaders() },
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
        laneQuota: noReaders(),
      }),
      /unknown option/,
      "--lanes-file 报未知选项（不再有配对/停用规则）",
    );
    await assert.rejects(
      lanesCommand(["--bogus"], { registry: "config/agents.json", runDir: join(dir, "runs"), laneQuota: noReaders() }),
      /unknown option/,
      "未知选项 fail-fast",
    );
  } finally { cleanupDir(dir); }
});
// ── 夹具车道表（0097 起）：画像与个人设定的注入缝 ────────────────────────────

const baseEntry = (over = {}) => ({
  cost: "按量计费",
  caveats: [],
  contextWindow: { tokens: 1000000, source: "official（测试）" },
  multimodal: { image: true, video: false, source: "official" },
  ...over,
});

/** 夹具车道表：声明序 t1(带 peak)、t2(空注意事项)、t3(带 dispatchHold)、
 *  t4(无画像)、t5(普通画像)。quotaPools（153 批）：lane id → quotaPool，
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
  // 275 批：每条车道的暂停说明住私有注册表 lanePolicy（夹具注册表）。
  writeFileSync(join(dir, "agents.json"), JSON.stringify({
    lanePolicy: {
      t3: { dispatchHold: "夹具：暂停" },
    },
    laneOverrides: {
      t1: { binary: ZCODE_BINARY, cwd: dir },
      t2: { binary: ZCODE_BINARY, cwd: dir },
      t3: { cwd: dir },
      t4: { cwd: dir },
      t5: { cwd: dir },
    },
  }), "utf8");
  const traitsResult = {
    state: "ok", path: join(dir, "traits.json"), sha256: "b".repeat(64),
    observations: [],
    traits: {
      t1: baseEntry({
        ...pool("t1"),
        peak: { days: "weekdays", hours: ["14:00-18:00"], effect: "非高峰消耗减半" },
      }),
      t2: baseEntry({ ...pool("t2") }),
      t3: baseEntry({ ...pool("t3") }),
      t5: baseEntry({ ...pool("t5") }),
    },
    invalidIds: [], issues: [],
  };
  return { dir, traitsResult };
}

// 152 批：'此刻'的时钟缝注入（生产缺省 Date.now）。夹具钉在
// 2026-11-26（周四）12:30 北京时间——GLM 高峰外、DeepSeek 两段之间。
const TBL_NOW = (Date.UTC(2026, 10, 26, 12, 30) - 8 * 60 * 60 * 1000);

/** lanesCommand 的统一跑法：console.log 捕获、退出码保存恢复、夹具缝注入
 *  （344 批起额度缺省就读——不传 laneQuota 缝的调用一律给零读取器，绝不碰
 *  真实读取面）。--json 时 payload=解析后的对象。 */
async function runLanes(dir, traitsResult, args = [], over = {}) {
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
        // 车道表经配置缝注入（--lanes-file 已删除；生产读 config/lanes.json）。
        loadLanesConfigFn: () => lanesDocOf(dir),
        ...(traitsResult !== null ? { readLaneTraitsFn: () => traitsResult } : {}),
        nowMsFn: () => TBL_NOW,
        laneQuota: noReaders(),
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

test("208 批 wao lanes <车道>：完整画像出口——注意事项与成本原文照旧打印", async () => {
  const { dir, traitsResult } = makeTableEnv();
  traitsResult.traits.t1.caveats = ["注意甲", "注意乙"];
  traitsResult.traits.t1.cost = "按量计费（完整原文）";
  try {
    const { text } = await runLanes(dir, traitsResult, ["t1"]);
    assert.ok(text.includes("注意事项:"), "注意事项块在场");
    assert.ok(text.includes("- 注意甲") && text.includes("- 注意乙"), "注意事项逐条打印");
    assert.ok(text.includes("成本: 按量计费（完整原文）"), "成本原文打印（无池名）");
  } finally { cleanupDir(dir); }
});

test("wao lanes：车道表权威失败（结构非法）→ exitCode 1 + 不渲染车道面", async () => {
  const dir = makeEnv();
  try {
    // 结构非法反例：未知顶层键（TOP_KEYS 白名单违规 → ok:false）。
    // 注：lanes 非数组会被 loadLanesConfig 静默归 []（合法空表面）——不是结构
    // 非法形状；结构非法走白名单违规。
    writeFileSync(join(dir, "lanes.json"), JSON.stringify({ schema: 2, lanes: [], bogusKey: 1 }), "utf8");
    const { text, exitCode } = await runLanes(dir, null, [], {
      loadLanesConfigFn: () => loadLanesConfig(join(dir, "lanes.json")),
    });
    assert.ok(text.includes("车道表不可用"), "失败面标题");
    assert.ok(!text.includes("lane l1"), "不渲染正常车道面");
    assert.equal(exitCode, 1, "exitCode 1");
  } finally { cleanupDir(dir); }
});

// TD-318（二）：JSON.parse 的 V8 报错自带源文本片段——坏 JSON 的 lanes.json
// 原文不得进 wao lanes 的文本或 JSON 输出（JSON.stringify 转义换行，但旧实现
// 的 issue 文案本身携带原文片段）。
test("TD-318（二）：wao lanes 遇坏 JSON 车道表——文本与 JSON 输出都不带源文本", async () => {
  const dir = makeEnv();
  try {
    writeFileSync(join(dir, "lanes.json"), '{"lanes": [{"LEAK_SENTINEL_LANES": undefined}]}', "utf8");
    const runLanesBad = async (asJson) => {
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
          { registry: "config/agents.json", runDir: join(dir, "runs"), loadLanesConfigFn: () => loadLanesConfig(join(dir, "lanes.json")), laneQuota: noReaders() },
        );
      } finally {
        console.log = origLog;
        process.exitCode = prevExit;
      }
      return asJson ? JSON.parse(lines.join("\n")) : lines.join("\n");
    };
    const text = await runLanesBad(false);
    assert.ok(text.includes("车道表不可用"), "失败面标题照常");
    assert.ok(!text.includes("LEAK_SENTINEL_LANES"), `文本输出不含源文本哨兵（实际：${text.slice(0, 400)}）`);
    const payload = await runLanesBad(true);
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
// 现有八态闭集，不新增状态），不探 tokenEnv（那个变量不会被派发读到）；详情
// 视图点名文件路径。
test("wao lanes kimi_lane 详情：就绪按 token 文件推导（不探 tokenEnv）；人读面点名文件路径", async () => {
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
    const runLanesKimi = async (asJson, laneId) => {
      const lines = [];
      const origLog = console.log;
      console.log = (...a) => { lines.push(a.join(" ")); };
      try {
        await lanesCommand(
          [
            ...(laneId ? [laneId] : []),
            ...(asJson ? ["--json"] : []),
            "--registry", join(dir, "agents.json"),
            "--run-dir", join(dir, "runs"),
          ],
          { registry: "config/agents.json", runDir: join(dir, "runs"), loadLanesConfigFn: () => lanesDocOf(dir), laneQuota: noReaders() },
        );
      } finally { console.log = origLog; }
      return asJson ? JSON.parse(lines.join("\n")) : lines.join("\n");
    };
    // tokenEnv 已设置在环境里——若引擎仍探它，缺失文件也会得出 key_only_present；
    // 断言 key_only_missing 即钉住"不探 tokenEnv，按文件推导"。
    process.env.TEST_LANES_KIMI_TOKEN = "test-key-lanes-kimi";
    try {
      const tokenFile = join(home, "server.token");

      let payload = await runLanesKimi(true);
      let row = payload.lanes.find((r) => r.id === "kimi_lane");
      assert.equal(row.wiring, "wired", "四轴一致（就绪轴在场）");
      assert.equal(row.readyState, "key_only_missing", "文件缺失 → key_only_missing（tokenEnv 在场也不探）");
      assert.ok(String(row.readyTokenFile).endsWith("server.token"), "行携带 token 文件路径（--json 同源）");

      writeFileSync(tokenFile, "   \n", "utf8");
      payload = await runLanesKimi(true);
      row = payload.lanes.find((r) => r.id === "kimi_lane");
      assert.equal(row.readyState, "key_only_missing", "文件为空（纯空白） → key_only_missing");

      writeFileSync(tokenFile, "  tok-lanes-live  ", "utf8");
      payload = await runLanesKimi(true);
      row = payload.lanes.find((r) => r.id === "kimi_lane");
      assert.equal(row.readyState, "key_only_present", "文件在且非空 → key_only_present（key_only 纪律：不声称令牌有效）");

      const text = await runLanesKimi(false, "kimi_lane");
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

test("wao lanes <车道> 详情与 --json：dispatchHold 原话都显示；无说明不出现该行", async () => {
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
      h1: { binary: ZCODE_BINARY, cwd: dir },
      h2: { cwd: dir },
    },
  }), "utf8");
  try {
    const run = async (args) => {
      const lines = [];
      const origLog = console.log;
      console.log = (...a) => { lines.push(a.join(" ")); };
      try {
        await lanesCommand(
          [...args, "--registry", join(dir, "agents.json"), "--run-dir", join(dir, "runs")],
          { registry: "config/agents.json", runDir: join(dir, "runs"), loadLanesConfigFn: () => lanesDocOf(dir), laneQuota: noReaders() },
        );
      } finally { console.log = origLog; }
      return args.includes("--json") ? JSON.parse(lines.join("\n")) : lines.join("\n");
    };
    const h1Text = await run(["h1"]);
    assert.ok(h1Text.includes("dispatchHold: 夹具：暂停说明"), "详情视图带暂停原话");
    const h2Text = await run(["h2"]);
    assert.ok(!h2Text.includes("dispatchHold: 夹具"), "没设暂停的详情不带该行（sourceNotes 的口径行除外）");
    const payload = await run(["h1", "--json"]);
    assert.equal(payload.dispatchHold, "夹具：暂停说明", "--json 单车道对象带暂停原话");
  } finally { cleanupDir(dir); }
});

// ── TD-318（三）：文本输出的行伪造防线 ────────────────────────────────────────

test("TD-318（三）：wao lanes <车道> 详情——modelId 含换行不伪造行；正常车道行照常", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lanescmd-t318-"));
  mkdirSync(join(dir, "runs"), { recursive: true });
  try {
    writeFileSync(join(dir, "lanes.json"), JSON.stringify({
      schema: 2,
      lanes: [
        { id: "evil", backend: "zcode", model: { id: "p1/m1\nlane fake — 伪造行" }, reasoning: { effort: "max" }, aliases: {} },
        { id: "good", backend: "zcode", model: { id: "p1/m2" }, reasoning: { effort: "max" }, aliases: {} },
      ],
    }), "utf8");
    writeFileSync(join(dir, "agents.json"), JSON.stringify({
      laneOverrides: {
        evil: { binary: ZCODE_BINARY, cwd: dir },
        good: { binary: ZCODE_BINARY, cwd: dir },
      },
    }), "utf8");
    const lines = [];
    const origLog = console.log;
    console.log = (...a) => { lines.push(a.join(" ")); };
    try {
      await lanesCommand(
        ["evil", "--registry", join(dir, "agents.json"), "--run-dir", join(dir, "runs")],
        { registry: "config/agents.json", runDir: join(dir, "runs"), loadLanesConfigFn: () => lanesDocOf(dir), laneQuota: noReaders() },
      );
    } finally { console.log = origLog; }
    const text = lines.join("\n");
    // 换行可见化后仍是**一行**：lane evil 的行带着转义的 \n 字面量，伪行不存在。
    const evilLines = text.split("\n").filter((l) => l.startsWith("lane evil"));
    assert.equal(evilLines.length, 1, "modelId 的换行不产生第二行（只有 lane evil 一行）");
    assert.ok(evilLines[0].includes("\\nlane fake — 伪造行"), "换行以转义形式可见（\\n 字面量）");
  } finally { cleanupDir(dir); }
});

// ── 153 批：详情只报例外 + --evidence 出处档 ─────────────────────────────────

test("153 wao lanes <车道>：出处收进 --evidence；常态行不占行；「非推荐」只在标题说一次", async () => {
  const { dir, traitsResult } = makeTableEnv();
  try {
    const { text } = await runLanes(dir, traitsResult, ["t1"]);
    assert.ok(!text.includes("evidence:"), "默认详情不印 evidence");
    assert.ok(!text.includes("[source:"), "默认详情不印 source");
    assert.ok(!text.includes("sha256="), "默认详情不印 sha256");
    assert.ok(!text.includes("注意事项:"), "无注意事项不占行");
    assert.equal(text.split("非推荐").length - 1, 1, "「非推荐」只在标题行说一次");
    const { text: evText } = await runLanes(dir, traitsResult, ["t1", "--evidence"]);
    assert.ok(!evText.includes("evidence: e"), "评分出处随评分退出详情");
    assert.ok(evText.includes("[source: official（测试）]"), "--evidence 印 source");
    assert.ok(evText.includes("sha256="), "--evidence 印 sha256 行");
    // 344 批起缺省一屏不带 sourceNotes，详情视图照旧；347 批起评分/成本档/刻度/
    // Owner 规则全部退出详情。
    assert.ok(evText.includes("certification: 认证="), "sourceNotes.certification 随详情在场");
    assert.ok(evText.includes("readyState: 就绪="), "sourceNotes.readyState 随详情在场");
    assert.ok(!evText.includes("profile: 画像=分项星级与依据"), "sourceNotes.profile 已删");
    assert.ok(!evText.includes("刻度: "), "刻度行已删");
    assert.ok(!evText.includes("成本档：Owner 给的相对档位"), "成本档说明已删");
    assert.ok(!evText.includes("Owner 规则"), "Owner 规则段已删");
  } finally { cleanupDir(dir); }
});

test("wao lanes <车道>：旧评分/待复核/成本档/刻度都不在详情；硬事实（成本/高峰/注意事项）照常", async () => {
  const { dir, traitsResult } = makeTableEnv();
  try {
    for (const id of ["t1", "t2", "t5"]) {
      const text = (await runLanes(dir, traitsResult, [id])).text;
      assert.ok(!text.includes("评分"), `${id}: 评分段不在详情`);
      assert.ok(!text.includes("待复核"), `${id}: 待复核不在详情`);
      assert.ok(!text.includes("未评:"), `${id}: 未评行不在详情`);
      assert.ok(!text.includes("成本档"), `${id}: 成本档不在详情`);
      assert.ok(!text.includes(" 星"), `${id}: 星级不在详情`);
      assert.ok(!text.includes("刻度:"), `${id}: 刻度表头不在详情`);
    }
    const t1 = (await runLanes(dir, traitsResult, ["t1"])).text;
    assert.ok(t1.includes("成本: 按量计费"), "成本硬事实照常");
    assert.ok(t1.includes("上下文: 1000000 tokens"), "上下文/多模态硬事实照常");
  } finally { cleanupDir(dir); }
});

test("153 wao lanes --json：行带 quotaPool；顶层带 quotaPoolNote；无画像车道无 traits", async () => {
  const { dir, traitsResult } = makeTableEnv({ t1: "池甲", t2: "池甲", t4: "池乙" });
  try {
    const { payload } = await runLanes(dir, traitsResult, ["--json"]);
    // --json 车道行同样带 quotaPool（traits 原样投影）；顶层带固定说明。
    assert.equal(payload.lanes.find((r) => r.id === "t1").traits.quotaPool, "池甲");
    assert.equal(payload.lanes.find((r) => r.id === "t4").traits, undefined, "无画像车道无 traits（quotaPool 也在其中）");
    assert.equal(payload.quotaPoolNote, QUOTA_POOL_NOTE, "--json 顶层带 quotaPoolNote");
  } finally { cleanupDir(dir); }
});

test("153 wao lanes <车道>：成本行带池名（有 quotaPool）；没给的成本行照旧不带池名", async () => {
  const { dir, traitsResult } = makeTableEnv({ t1: "池甲" });
  try {
    const t1 = (await runLanes(dir, traitsResult, ["t1"])).text;
    assert.ok(t1.includes("成本（池甲）: 按量计费"), "成本行带池名");
    const t2 = (await runLanes(dir, traitsResult, ["t2"])).text;
    assert.ok(t2.includes("成本: 按量计费"), "没给池名的成本行照旧");
    assert.ok(!t2.includes("成本（"), "不带池名括号");
  } finally { cleanupDir(dir); }
});

test("153 修正一 wao lanes <车道>：未接线车道与画像无效车道照常渲染例外行", async () => {
  // 专用夹具（照 153 批修正一的形状）：v1 接线一致、u1 未接线（无 laneOverrides）、
  // iv 的画像形状错误（traits 缺键 + invalidIds 点名——加载器口径）。
  const dir = mkdtempSync(join(tmpdir(), "wao-lanescmd-x-"));
  mkdirSync(join(dir, "runs"), { recursive: true });
  try {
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
        v1: { binary: ZCODE_BINARY, cwd: dir },
        iv: { cwd: dir },
      },
    }), "utf8");
    const traitsResult = {
      state: "ok", path: join(dir, "traits.json"), sha256: "b".repeat(64),
      observations: [],
      traits: { v1: baseEntry() },
      invalidIds: ["iv"],
      issues: ["车道 iv 画像形状错误（cost）"],
    };
    const u1 = (await runLanes(dir, traitsResult, ["u1"], { laneQuota: noReaders() })).text;
    assert.match(u1, /接线: 未启用——启用它请运行：npm run cli -- wao onboarding --agent u1 --apply.*认证\/就绪跳过/,
      "未接线例外行照旧（认证/就绪跳过）");
    assert.ok(!u1.includes("认证:"), "未启用车道无认证/就绪行（探测跳过）");
    assert.ok(u1.includes("画像: 未提供（画像文件无该车道键）"), "未启用车道画像缺席照常报告");
    const iv = (await runLanes(dir, traitsResult, ["iv"], { laneQuota: noReaders() })).text;
    assert.ok(iv.includes("画像: 形状错误（见尾部 issues）"), "画像无效车道渲染例外行");
    assert.ok(iv.includes("车道 iv 画像形状错误（cost）"), "尾部 issues 点名字段");
    const v1 = (await runLanes(dir, traitsResult, ["v1"], { laneQuota: noReaders() })).text;
    assert.ok(!v1.includes("接线:"), "接线一致不占行（例外口径不被破坏）");
  } finally { cleanupDir(dir); }
});

// ── 344 批：缺省一屏（此刻 + 派工路线 + 准则 + 车道额度表 + 详情行）──────────
//
// 额度缺省就读（经注入的假读取器）：--quota 旗标照收但不再有开关效果（缺省与
// 带 --quota 逐字节一致）。车道额度表把共用同一缓存键的车道合并成一行；未启用
// 的车道不进表、末行给计数。读取器一律注入——不起子进程、不读真实环境。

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
 *  wired=true：三条都接线——就绪探测随机器变，断言只看额度行与一屏（一屏无探测值）。
 *  privateAgent=true：注册表 agents 另带一个自包含条目 solo（zcode——无 PATH CLI
 *  探测面，readyState 恒 unknown）。 */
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
    ? { sol: { cwd: dir }, astra: { cwd: dir }, other: { binary: ZCODE_BINARY, cwd: dir } }
    : {};
  writeFileSync(join(dir, "agents.json"), JSON.stringify({
    lanePolicy: { sol: {}, astra: {}, other: {} },
    laneOverrides,
    ...(privateAgent ? {
      agents: {
        solo: { backend: "zcode", cwd: dir, binary: ZCODE_BINARY, model: { id: "p1/m1" }, reasoning: { effort: "max" } },
      },
    } : {}),
  }), "utf8");
  const traitsResult = {
    state: "ok", path: join(dir, "traits.json"), sha256: "b".repeat(64),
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
      now: () => TBL_NOW,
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

test("344 缺省一屏：不带 --quota 就读额度（零读取器→全部无数据源）；--quota 与缺省逐字节一致", async () => {
  const { dir, traitsResult } = makeQuotaEnv();
  const readers = fakeQuotaReaders();
  try {
    const plain = await runLanes(dir, traitsResult, [], { laneQuota: readers.laneQuota });
    const withFlag = await runLanes(dir, traitsResult, ["--quota"], { laneQuota: readers.laneQuota });
    assert.equal(withFlag.text, plain.text, "--quota 与缺省逐字节一致（旗标已无开关效果）");
    // 未接线车道不读：三条都未接线 → 读取器一个都不问。
    assert.equal(readers.calls.length, 0, "未接线车道不问读取器");
    // 一屏的结构块都在：头行、没写路线说明行、额度表、详情行；没有路线块（没写路线表）。
    assert.match(plain.lines[0], /^wao lanes — 此刻 北京 周四 12:30（UTC 04:30）$/, "头行（此刻北京时间 + UTC；没有 ok 读数就没有额度读于）");
    assert.ok(!plain.text.includes("派工路线（照它派") && !plain.text.includes("派工路线（路线表"), "没写路线表不出路线块");
    assert.ok(plain.lines.some((l) => l.startsWith("没写路线（routes），")), "没写路线表打一行说明");
    assert.ok(plain.text.includes("另有 3 条未启用"), "未启用计数");
    assert.ok(plain.lines[plain.lines.length - 1] === "详情：wao lanes <车道>", "最后一行是详情行");
    assert.ok(!plain.text.includes("lane sol — "), "缺省一屏没有逐车道细节行");
    assert.equal(plain.exitCode, undefined, "退出码不变");
  } finally { cleanupDir(dir); }
});

// 缺省一屏的夹具原样逐字节（344 批版式；344 续修：品牌显示名、重置跟判定窗口、
// 同组备用在理由段开头、车道列只写选中的车道；349：会审行带多席依次；352：会审
// 加码列写"加码（疑难时用）"、其余用途仍写"加码（要理由）"）。
const GOLDEN_ONE_SCREEN = "wao lanes — 此刻 北京 周四 12:30（UTC 04:30）；额度读于 UTC 12:00\n\n派工路线（照它派；偏离写理由）\n  方案会审 plan-review  → sol  多席依次：sol；轮换（暂无上一单记录），按顺序：sol 剩 90%；加码（疑难时用）：other\n  写代码 worker         → sol  同组备用 astra；sol 剩 90%，按首选\n\n准则\n  - 先省额度\n\n  车道        额度池  已用（5小时 / 每周）或余额  高峰  状态\n  sol、astra  Codex   37% / 10% · 50.2 天后重置   —\n  other       —       —                           —\n\n详情：wao lanes <车道>";

test("344 缺省一屏 × routes + 额度：头行带额度读于；路线块（同组备用/多席依次/加码（要理由）/理由）；准则；额度表（合并/状态/高峰）；详情行（夹具原样逐字节）", async () => {
  const env = makeRoutesEnv({
    "plan-review": { order: ["sol", "astra"], mode: "rotate", escalate: ["other"] },
    worker: { order: [["sol", "astra"], "other"], mode: "first" },
    notes: ["先省额度"],
  });
  // 周窗口剩 90%（离重置时间占比按 100% 封顶，比值 0.9）→ normal：first 的"按首选"与
  // rotate 的轮换理由才走得到；5 小时窗口剩 63%（未紧张）。
  const readers = fakeQuotaReaders(() => qOkReading({
    limits: [{
      limitId: "codex", limitName: "Codex",
      windows: [
        { windowMins: 300, usedPercent: 37, resetsAt: Q_RESETS[0], nextRegen: null },
        { windowMins: 10080, usedPercent: 10, resetsAt: Q_RESETS[1], nextRegen: null },
      ],
    }],
  }));
  try {
    const run = await runLanes(env.dir, env.traitsResult, [], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.equal(run.text, GOLDEN_ONE_SCREEN, "缺省一屏逐字节（夹具原样）");
    assert.deepEqual(readers.calls.filter((c) => c.phase === "read").map((c) => c.id), ["sol"],
      "sol、astra 共用一份额度——读取器只被调一次");
    assert.equal(run.exitCode, undefined, "退出码不变");
  } finally { cleanupDir(env.dir); }
});

test("344 缺省一屏：额度表合并同缓存键车道、状态词（紧张/用尽/富余/读不到/暂停）、余额格、高峰格", async () => {
  const env = makeRoutesEnv(undefined, true); // 无路线表；三条接线
  try {
    // 用尽：5 小时窗口 ≥100%。
    const exhausted = await runLanes(env.dir, env.traitsResult, [], {
      routeStatePath: env.routeStatePath,
      laneQuota: fakeQuotaReaders(() => qOkReading({
        limits: [{ limitId: "codex", limitName: "Codex", windows: [{ windowMins: 300, usedPercent: 100, resetsAt: Q_RESETS[0], nextRegen: null }] }],
      })).laneQuota,
    });
    const tableAt = exhausted.lines.findIndex((l) => l.startsWith("  车道"));
    assert.ok(tableAt > 0, "额度表在场");
    assert.match(exhausted.lines[tableAt + 1], /^  sol、astra\s+Codex\s+100% · \d+(?:\.\d+)? 天后重置\s+—\s+用尽$/, "合并一行 + 用尽（重置时刻仍注记；无路线表→高峰 —）");
    assert.match(exhausted.lines[tableAt + 2], /^  other\s+—\s+—\s+—$/, "zcode 无读取器：无数据源 → 各格 —、状态空");
    assert.ok(!exhausted.text.includes("另有"), "三条全接线：没有未启用计数行");

    // 富余：滚动恢复读数剩 85%（>80）。
    const surplus = await runLanes(env.dir, env.traitsResult, [], {
      routeStatePath: env.routeStatePath,
      laneQuota: fakeQuotaReaders(() => qOkReading({
        limits: [{ limitId: "codex", limitName: "Codex", windows: [{ windowMins: 10080, usedPercent: 15, resetsAt: null, nextRegen: { percent: 2, at: 1_800_000_600 } }] }],
      })).laneQuota,
    });
    const sRow = surplus.lines.find((l) => l.startsWith("  sol、astra"));
    assert.match(sRow, /15%（滚动恢复）/, "滚动恢复读数标注（已用 15%）");
    assert.match(sRow, /富余$/, "剩 85% > 80 → 富余");

    // 读不到：读失败 → 状态词"读不到"，已用格 —。
    const failed = await runLanes(env.dir, env.traitsResult, [], {
      routeStatePath: env.routeStatePath,
      laneQuota: fakeQuotaReaders(() => quotaReadingFailed("timeout", Q_NOW_ISO, "codex-app-server")).laneQuota,
    });
    const fRow = failed.lines.find((l) => l.startsWith("  sol、astra"));
    assert.match(fRow, /读不到$/, "读失败 → 读不到");
    assert.ok(!fRow.includes("42%"), "读失败不显示已用");

    // 余额：codex 读数换成纯余额 → 已用格 ¥（两位小数）。
    const balance = await runLanes(env.dir, env.traitsResult, [], {
      routeStatePath: env.routeStatePath,
      laneQuota: fakeQuotaReaders(() => qOkReading({
        limits: [{ limitId: "codex", limitName: null, windows: [] }],
        balances: [{ currency: "CNY", total: 59.8 }],
      })).laneQuota,
    });
    const bRow = balance.lines.find((l) => l.startsWith("  sol、astra"));
    assert.match(bRow, /¥59\.80/, "余额格（¥ 两位小数）");

    // 暂停：整组都暂停才标——给 sol 与 astra 都写 dispatchHold（车道名两条都带（停））。
    const holdDoc = JSON.parse(readFileSync(join(env.dir, "agents.json"), "utf8"));
    holdDoc.lanePolicy.sol.dispatchHold = "夹具：暂停";
    holdDoc.lanePolicy.astra.dispatchHold = "夹具：暂停";
    writeFileSync(join(env.dir, "agents.json"), JSON.stringify(holdDoc), "utf8");
    const held = await runLanes(env.dir, env.traitsResult, [], {
      routeStatePath: env.routeStatePath,
      laneQuota: fakeQuotaReaders().laneQuota,
    });
    const hRow = held.lines.find((l) => l.startsWith("  sol（停）、astra（停）"));
    assert.match(hRow, /暂停$/, "整组暂停 → 状态列暂停");
    // 344 续修二：只有一条暂停时车道名标（停）、状态列不写暂停（部分暂停）。
    const halfDoc = JSON.parse(readFileSync(join(env.dir, "agents.json"), "utf8"));
    delete halfDoc.lanePolicy.astra.dispatchHold;
    writeFileSync(join(env.dir, "agents.json"), JSON.stringify(halfDoc), "utf8");
    const half = await runLanes(env.dir, env.traitsResult, [], {
      routeStatePath: env.routeStatePath,
      laneQuota: fakeQuotaReaders().laneQuota,
    });
    const halfRow = half.lines.find((l) => /^  sol（停）、astra\s/.test(l));
    assert.ok(halfRow !== undefined, "部分暂停：车道名 sol（停）、astra（无（停）后缀）");
    assert.ok(!/暂停$/.test(halfRow), "部分暂停不把整行状态写成暂停");
    assert.ok(halfRow.includes("（停）"), "（停）标在暂停的那条上");
  } finally { cleanupDir(env.dir); }
});

test("344 续修：高峰列三档——高峰内「至 HH:MM」、今天还有一段「HH:MM 起」、其余「—」（未声明高峰写 —）", async () => {
  const env = makeRoutesEnv(undefined, true);
  // sol 声明 peak（工作日 14:00-18:00）。
  const traits = structuredClone(env.traitsResult);
  traits.traits.sol.peak = { days: "weekdays", hours: ["14:00-18:00"], effect: "夹具高峰" };
  const rowAt = (run) => run.lines.find((l) => l.startsWith("  sol、astra"));
  try {
    // 周四 12:30：今天 14:00 还有一段没开始 → "14:00 起"。
    const before = await runLanes(env.dir, traits, [], { routeStatePath: env.routeStatePath, laneQuota: fakeQuotaReaders().laneQuota });
    assert.match(rowAt(before), /14:00 起/, "今天还有一段高峰没开始 → HH:MM 起");
    // 周四 15:00：此刻在高峰内 → "至 18:00"。
    const inPeak = await runLanes(env.dir, traits, [], {
      routeStatePath: env.routeStatePath,
      laneQuota: fakeQuotaReaders().laneQuota,
      nowMsFn: () => (Date.UTC(2026, 10, 26, 15, 0) - 8 * 60 * 60 * 1000),
    });
    assert.match(rowAt(inPeak), /至 18:00/, "高峰内写至当日结束钟点");
    // 周五 20:00：下一高峰在周一（跨天）→ 其余写 —。
    const friday = await runLanes(env.dir, traits, [], {
      routeStatePath: env.routeStatePath,
      laneQuota: fakeQuotaReaders().laneQuota,
      nowMsFn: () => (Date.UTC(2026, 10, 27, 20, 0) - 8 * 60 * 60 * 1000),
    });
    assert.ok(rowAt(friday).includes(" — "), "跨天的高峰边界按其余写 —");
    // 未声明高峰的车道写 —（夹具只有 sol 声明了 peak；other 行的 — 在黄金样里钉）。
  } finally { cleanupDir(env.dir); }
});

test("344 续修二：高峰列看整行——合并行第二条声明了 peak 也算数；声明不一致取离此刻最近的边界", async () => {
  const env = makeRoutesEnv(undefined, true);
  // sol 不声明；astra（合并行的第二条）声明 14:00-18:00——高峰列看整行，照样显示。
  const traits = structuredClone(env.traitsResult);
  traits.traits.astra.peak = { days: "weekdays", hours: ["14:00-18:00"], effect: "夹具高峰" };
  const rowAt = (run) => run.lines.find((l) => l.startsWith("  sol、astra"));
  try {
    const run = await runLanes(env.dir, traits, [], {
      routeStatePath: env.routeStatePath,
      laneQuota: fakeQuotaReaders().laneQuota,
      nowMsFn: () => (Date.UTC(2026, 10, 26, 15, 0) - 8 * 60 * 60 * 1000),
    });
    assert.match(rowAt(run), /至 18:00/, "首条没声明、第二条声明了 → 整行照样显示高峰");
    // 声明不一致：sol 14:00-18:00（此刻 15:00，边界 18:00，3 小时后）、
    // astra 09:00-10:00（已过，下一边界周一 09:00，约 2.7 天后）——取最近的 18:00。
    const both = structuredClone(env.traitsResult);
    both.traits.sol.peak = { days: "weekdays", hours: ["14:00-18:00"], effect: "夹具高峰" };
    both.traits.astra.peak = { days: "weekdays", hours: ["09:00-10:00"], effect: "夹具高峰乙" };
    const mismatch = await runLanes(env.dir, both, [], {
      routeStatePath: env.routeStatePath,
      laneQuota: fakeQuotaReaders().laneQuota,
      nowMsFn: () => (Date.UTC(2026, 10, 26, 15, 0) - 8 * 60 * 60 * 1000),
    });
    const row = rowAt(mismatch);
    assert.match(row, /至 18:00/, "声明不一致取离此刻最近的边界（sol 的 18:00，不是 astra 的下周一）");
    assert.ok(!row.includes("09:00"), "不显示较远的另一条声明");
  } finally { cleanupDir(env.dir); }
});

test("344 续修二：部分暂停——合并行里暂停的那条标「（停）」，状态列不写暂停；整组都暂停才写", async () => {
  const env = makeRoutesEnv(undefined, true);
  const rowAt = (run) => run.lines.find((l) => l.startsWith("  sol"));
  try {
    // 只有 sol 暂停：车道名标 sol（停）、astra 照常；状态列不写暂停（额度状态照常）。
    const doc = JSON.parse(readFileSync(join(env.dir, "agents.json"), "utf8"));
    doc.lanePolicy.sol.dispatchHold = "夹具：暂停";
    writeFileSync(join(env.dir, "agents.json"), JSON.stringify(doc), "utf8");
    const partial = await runLanes(env.dir, env.traitsResult, [], { routeStatePath: env.routeStatePath, laneQuota: fakeQuotaReaders().laneQuota });
    assert.match(rowAt(partial), /^  sol（停）、astra\s/, "暂停的那条在车道名里标（停）");
    assert.ok(!rowAt(partial).includes("暂停"), "部分暂停不把整行写成暂停");
    // 整组都暂停：状态列写暂停（车道名两条都带（停））。
    doc.lanePolicy.astra.dispatchHold = "夹具：暂停";
    writeFileSync(join(env.dir, "agents.json"), JSON.stringify(doc), "utf8");
    const all = await runLanes(env.dir, env.traitsResult, [], { routeStatePath: env.routeStatePath, laneQuota: fakeQuotaReaders().laneQuota });
    assert.match(rowAt(all), /^  sol（停）、astra（停）\s/, "整组暂停：两条都标（停）");
    assert.match(rowAt(all), /暂停$/, "整组暂停 → 状态列写暂停");
  } finally { cleanupDir(env.dir); }
});

test("344 续修：重置时间缺省跟最长带重置的窗口（通常是每周），紧张时跟判出紧张的那档；分钟/小时/天三档，永不出现 0", async () => {
  const env = makeRoutesEnv(undefined, true);
  const rowWithWindows = async (windows) => {
    const run = await runLanes(env.dir, env.traitsResult, [], {
      routeStatePath: env.routeStatePath,
      laneQuota: fakeQuotaReaders(() => qOkReading({
        limits: [{ limitId: "codex", limitName: "Codex", windows }],
      })).laneQuota,
    });
    return run.lines.find((l) => l.startsWith("  sol、astra"));
  };
  try {
    // Lead 的现状反例：5 小时窗口 2 小时后重置、每周窗口 3.7 天后重置——
    // 重置时间写每周那条，不再是"0.1 天后重置"。
    const weekly = await rowWithWindows([
      { windowMins: 300, usedPercent: 21, resetsAt: TBL_NOW / 1000 + 2 * 3600, nextRegen: null },
      { windowMins: 10080, usedPercent: 45, resetsAt: TBL_NOW / 1000 + Math.round(3.7 * 86_400), nextRegen: null },
    ]);
    assert.match(weekly, /21% \/ 45% · 3\.7 天后重置/, "重置跟最长的带重置窗口（每周），不是 5 小时那条");
    assert.ok(!weekly.includes("0.1 天"), "不再写 5 小时窗口的 0.1 天");
    // 紧张是 5 小时档判出来的（剩 19%）：写它的重置并标明，不让人以为要紧张到周重置。
    const shortTight = await rowWithWindows([
      { windowMins: 10080, usedPercent: 20, resetsAt: TBL_NOW / 1000 + 86_400, nextRegen: null },
      { windowMins: 300, usedPercent: 81, resetsAt: TBL_NOW / 1000 + 2 * 3600, nextRegen: null },
    ]);
    assert.match(shortTight, /81% \/ 20% · 5 小时档 2 小时后重置.*紧张$/);
    // 周、月两档都有，紧张是周档判出来的：写周档的重置，不写月档的。
    const weekTight = await rowWithWindows([
      { windowMins: 10080, usedPercent: 70, resetsAt: TBL_NOW / 1000 + 5 * 86_400, nextRegen: null },
      { windowMins: 44640, usedPercent: 20, resetsAt: TBL_NOW / 1000 + 20 * 86_400, nextRegen: null },
    ]);
    assert.match(weekTight, /70% \/ 每月 20% · 每周档 5 天后重置.*紧张$/);
    // 列头只说 5 小时与每周：月窗口在格里自己标"每月"，不会被读成周额度。
    const monthly = await rowWithWindows([
      { windowMins: 300, usedPercent: 0, resetsAt: TBL_NOW / 1000 + 2 * 3600, nextRegen: null },
      { windowMins: 44640, usedPercent: 16.7, resetsAt: TBL_NOW / 1000 + 20 * 86_400, nextRegen: null },
    ]);
    assert.match(monthly, /0% \/ 每月 16\.7% · 20 天后重置/, "月窗口标出每月");
    // 不到 1 小时：分钟（向上取整，不出现 0 分钟）。
    const mins = await rowWithWindows([{ windowMins: 300, usedPercent: 10, resetsAt: TBL_NOW / 1000 + 30 * 60, nextRegen: null }]);
    assert.match(mins, / · 30 分钟后重置/, "不到 1 小时写 N 分钟后重置");
    const halfMin = await rowWithWindows([{ windowMins: 300, usedPercent: 10, resetsAt: TBL_NOW / 1000 + 30, nextRegen: null }]);
    assert.match(halfMin, / · 1 分钟后重置/, "不足 1 分钟向上取整成 1 分钟（永不出现 0）");
    // 不到 1 天：小时。
    const hours = await rowWithWindows([{ windowMins: 300, usedPercent: 10, resetsAt: TBL_NOW / 1000 + Math.round(2.2 * 3600), nextRegen: null }]);
    assert.match(hours, / · 2 小时后重置/, "不到 1 天写 N 小时后重置");
    // 1 天以上一位小数；1.04 天写 "1 天后重置"（永不出现 0 天）。
    const oneDay = await rowWithWindows([{ windowMins: 300, usedPercent: 10, resetsAt: TBL_NOW / 1000 + Math.round(1.04 * 86_400), nextRegen: null }]);
    assert.match(oneDay, / · 1 天后重置/, "1 天以上一位小数，最小就是 1（永不出现 0 天）");
    const days = await rowWithWindows([{ windowMins: 300, usedPercent: 10, resetsAt: TBL_NOW / 1000 + Math.round(2.36 * 86_400), nextRegen: null }]);
    assert.match(days, / · 2\.4 天后重置/, "一位小数的天数");
    // 时刻已过的读数不注重置（马上会被重读替换）。
    const past = await rowWithWindows([{ windowMins: 300, usedPercent: 10, resetsAt: TBL_NOW / 1000 - 3600, nextRegen: null }]);
    assert.ok(!/天后重置|小时后重置|分钟后重置/.test(past), "已过重置时刻不注");
  } finally { cleanupDir(env.dir); }
});

test("344 续修：额度池写显示名（Codex/DeepSeek…）；只有余额的池写「DeepSeek 余额」这类", async () => {
  const env = makeRoutesEnv(undefined, true);
  // 深度求索车道：providerID deepseek-official → 品牌 deepseek；读数只有余额。
  // （credentialEnv 是接线轴的本机值——住 laneOverrides，车道表条目不带它。）
  const lanesDoc = JSON.parse(readFileSync(join(env.dir, "lanes.json"), "utf8"));
  lanesDoc.lanes.push({ id: "dsv", backend: "deepseek-acp", model: { id: "m-dsv", providerID: "deepseek-official" }, reasoning: { effort: "high" }, aliases: {} });
  writeFileSync(join(env.dir, "lanes.json"), JSON.stringify(lanesDoc), "utf8");
  const registryDoc = JSON.parse(readFileSync(join(env.dir, "agents.json"), "utf8"));
  registryDoc.laneOverrides.dsv = { cwd: env.dir, credentialEnv: "DEEPSEEK_API_KEY" };
  writeFileSync(join(env.dir, "agents.json"), JSON.stringify(registryDoc), "utf8");
  const balanceReading = () => qOkReading({
    limits: [{ limitId: "deepseek", limitName: null, windows: [] }],
    balances: [{ currency: "CNY", total: 59.8 }],
    resetCredits: null, ordinaryUsageAllowed: null,
  });
  const laneQuota = {
    cache: createQuotaCache(),
    userEnvReader: async () => undefined,
    now: () => TBL_NOW,
    readerFor: (agent) => {
      if (agent.backend === "codex") {
        return {
          source: "codex-app-server",
          contextOf: async () => ({ ok: true, scopeKey: "home-a", childEnv: {}, cwd: agent.cwd }),
          read: async () => qOkReading(),
        };
      }
      if (agent.backend === "deepseek-acp") {
        return {
          source: "deepseek-official",
          contextOf: async () => ({ ok: true, scopeKey: "home-dsv", childEnv: {}, cwd: agent.cwd }),
          read: async () => balanceReading(),
        };
      }
      return null;
    },
  };
  try {
    const run = await runLanes(env.dir, env.traitsResult, [], { routeStatePath: env.routeStatePath, laneQuota });
    const codexRow = run.lines.find((l) => l.startsWith("  sol、astra"));
    assert.match(codexRow, /\sCodex\s/, "codex 品牌写显示名 Codex（内部 id 不上屏）");
    const dsvRow = run.lines.find((l) => l.startsWith("  dsv"));
    assert.match(dsvRow, /\sDeepSeek 余额\s+¥59\.80/, "只有余额的读数：额度池写「DeepSeek 余额」，已用格写余额");
  } finally { cleanupDir(env.dir); }
});

test("344 缺省 --json：保留 --quota 时代全部字段（行加 quota、顶层加 lanePlan）", async () => {
  const env = makeRoutesEnv({
    worker: { order: ["sol"], mode: "first" },
  });
  const readers = fakeQuotaReaders();
  try {
    const json = await runLanes(env.dir, env.traitsResult, ["--json"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    const payload = json.payload;
    for (const row of [...payload.lanes, ...payload.registryLanes]) {
      assert.deepEqual(Object.keys(row.quota), QUOTA_KEYS, `车道 ${row.id} 的 quota 字段（闭集形状）`);
    }
    assert.equal(payload.lanes.find((r) => r.id === "sol").quota.status, "ok", "接线车道读到 ok 读数");
    assert.equal(payload.lanes.find((r) => r.id === "other").quota.status, "no_source", "无读取器车道 no_source");
    assert.ok(payload.lanePlan, "写了路线表 → 顶层 lanePlan 在场");
    assert.deepEqual(Object.keys(payload.lanePlan), ["purposes", "notes", "issues"], "lanePlan 形状（computeRoutePlan 产物）");
    assert.deepEqual(Object.keys(payload.lanePlan.purposes.worker).sort(),
      ["candidates", "escalate", "escalateSurplus", "firm", "pick", "reason", "skipped"],
      "public shape lock: wao lanes --json lanePlan.purposes.<purpose> 恰七键（不带内部派生字段）");
    assert.equal(payload.lanePlan.purposes.worker.pick, "sol");
    assert.ok(payload.registryPath.endsWith("agents.json"), "registryPath 照旧");
  } finally { cleanupDir(env.dir); }
});

test("344 缺省 --json 没写路线表：无 lanePlan 键；--quota 旗标不改变 JSON", async () => {
  const env = makeRoutesEnv(undefined, true);
  const readers = fakeQuotaReaders();
  try {
    const json = await runLanes(env.dir, env.traitsResult, ["--json"], { laneQuota: readers.laneQuota, routeStatePath: env.routeStatePath });
    assert.ok(!("lanePlan" in json.payload), "--json 不加 lanePlan 字段");
    const withFlag = await runLanes(env.dir, env.traitsResult, ["--json", "--quota"], { laneQuota: readers.laneQuota, routeStatePath: env.routeStatePath });
    assert.equal(JSON.stringify(withFlag.payload), JSON.stringify(json.payload), "--quota 不改变 JSON");
  } finally { cleanupDir(env.dir); }
});

// ── 344 批：wao lanes <车道>（一条车道的全部细节）────────────────────────────

test("344 wao lanes <车道>：四轴/画像/认证就绪/额度读数/额度状态/路线位置一个不缺；共用注记照旧", async () => {
  const env = makeRoutesEnv({
    "plan-review": { order: ["sol", "astra"], mode: "rotate", escalate: ["other"] },
    worker: { order: [["sol", "astra"], "other"], mode: "first" },
  });
  // 订阅读数剩 90%（normal）：sol 按首选，astra 被族系去重挤出候选（在路线里）。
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
    const sol = await runLanes(env.dir, env.traitsResult, ["sol"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    const text = sol.text;
    assert.match(text, /^wao lanes sol — 车道详情（只读；事实陈列，非推荐；出处加 --evidence）$/m, "详情标题行");
    assert.match(text, /^lane sol — codex · gpt-test-sol · effort high · 推断族系 GPT$/m, "四轴行");
    assert.match(text, /认证: 无匹配记录；就绪: \S+/, "认证/就绪行在场");
    assert.match(quotaValueOf(text), /读于 .+；5 小时 已用 10%.+每周 已用 10%.+与 astra 共用/, "额度行（读数时间 + 各窗口 + 共用注记）");
    assert.match(text, /额度状态: 额度剩 90%、时间剩 100%，比值 0\.9，正常/, "额度状态（quotaState 的 reason）");
    assert.match(text, /路线: 方案会审 plan-review（首选）、写代码 worker（首选）/, "路线位置行（首选）");
    const astra = await runLanes(env.dir, env.traitsResult, ["astra"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.match(astra.text, /路线: 方案会审 plan-review（在路线里）、写代码 worker（在路线里）/,
      "被族系去重挤出候选名单的车道：按路线表给「在路线里」，不猜位次");
    const other = await runLanes(env.dir, env.traitsResult, ["other"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.match(other.text, /路线: 方案会审 plan-review（可加用）、写代码 worker（候选 2）/, "可加用与候选位置");
    assert.match(other.text, /额度: 无数据源/, "无读取器车道的额度行");
  } finally { cleanupDir(env.dir); }
});

test("344 wao lanes <车道>：不认识的 id 报错并列出可用 id（含私有车道）；退出码非 0", async () => {
  // 夹具真的开启私有车道（solo）——可用清单含它。
  const env = makeRoutesEnv(undefined, true, { privateAgent: true });
  const { dir, traitsResult } = { dir: env.dir, traitsResult: env.traitsResult };
  try {
    await assert.rejects(
      runLanes(dir, traitsResult, ["ghost"], { routeStatePath: env.routeStatePath, laneQuota: noReaders() }),
      (e) => {
        assert.match(e.message, /wao lanes: 不认识的车道 "ghost"/, "错误点名不认识的车道");
        assert.match(e.message, /可用：sol、astra、other、solo/, "列出可用 id（车道表声明序 + 私有车道）");
        return true;
      },
      "不认识的 id 报错",
    );
    // 私有车道也算可用 id；不认识的不读取（读取器零调用）。
    const readers = fakeQuotaReaders();
    await assert.rejects(
      runLanes(dir, traitsResult, ["ghost"], { routeStatePath: env.routeStatePath, laneQuota: readers.laneQuota }),
      /不认识的车道/,
      "不认识的 id 在读取之前拒绝",
    );
    assert.equal(readers.calls.length, 0, "不认识的 id 不问读取器");
  } finally { cleanupDir(dir); }
});

test("344 wao lanes <车道> --json：这一条车道的对象（行 + quota + quotaState）", async () => {
  const env = makeRoutesEnv({ worker: { order: ["sol"], mode: "first" } });
  // 剩 90%（normal）→ quotaState 与判定窗口同源。
  const readers = fakeQuotaReaders(() => qOkReading({
    limits: [{ limitId: "codex", limitName: "Codex", windows: [{ windowMins: 10080, usedPercent: 10, resetsAt: Q_RESETS[1], nextRegen: null }] }],
  }));
  try {
    const json = await runLanes(env.dir, env.traitsResult, ["sol", "--json"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    const payload = json.payload;
    assert.equal(payload.id, "sol", "单车道对象");
    assert.equal(payload.backend, "codex");
    assert.deepEqual(Object.keys(payload.quota), QUOTA_KEYS, "quota 字段闭集形状");
    assert.deepEqual(payload.quotaState, { state: "normal", reason: payload.quotaState.reason }, "quotaState 形状 {state, reason}");
    assert.match(payload.quotaState.reason, /额度剩 90%/, "reason 与判定同源");
    assert.ok(!("lanes" in payload), "不是整个视图");
  } finally { cleanupDir(env.dir); }
});

// ── 第 220/287 批：额度行的写法（344 批起这些行住在详情视图）────────────────

/** 详情视图按车道切块后取"额度:"的值：单行直接取；折行时续行（4 空格缩进）拼回原文。 */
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

test("220 批 wao lanes <车道>：额度行写法——读数时间、每个窗口（长度说人话、本地重置时间）、重置券、可正常用量", async () => {
  const { dir, traitsResult } = makeQuotaEnv({ wired: true });
  const readers = fakeQuotaReaders();
  const prevTz = process.env.TZ;
  process.env.TZ = "Asia/Shanghai"; // 固定时区：重置时刻的写法可逐字断言（UTC+8）
  try {
    const { text } = await runLanes(dir, traitsResult, ["sol"], { laneQuota: readers.laneQuota });
    assert.equal(
      quotaValueOf(text),
      "读于 2026-12-04 20:00；5 小时 已用 37%（重置 2027-01-15 16:00 UTC+08:00），"
        + "每周 已用 81%（重置 2027-01-15 16:10 UTC+08:00）；重置券 2 张；可正常用量: 是；与 astra 共用",
      "额度行：读数时间 + 各窗口（说人话长度与本地重置时刻）+ 重置券 + 可正常用量 + 共用注记",
    );
  } finally {
    if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
    cleanupDir(dir);
  }
});

test("363 批 wao lanes <车道>：月窗口（28–31 天）写「每月」；界外的照写分钟数", async () => {
  const { dir, traitsResult } = makeQuotaEnv({ wired: true });
  const readers = fakeQuotaReaders(() => qOkReading({
    limits: [{ limitId: "codex", limitName: "Codex", windows: [
      { windowMins: 44640, usedPercent: 16.7, resetsAt: Q_RESETS[1], nextRegen: null },
      { windowMins: 40320, usedPercent: 5, resetsAt: Q_RESETS[0], nextRegen: null },
      { windowMins: 40319, usedPercent: 5, resetsAt: Q_RESETS[0], nextRegen: null },
    ] }],
  }));
  const prevTz = process.env.TZ;
  process.env.TZ = "Asia/Shanghai";
  try {
    const { text } = await runLanes(dir, traitsResult, ["sol"], { laneQuota: readers.laneQuota });
    assert.match(quotaValueOf(text), /每月 已用 16\.7%（重置 2027-01-15 16:10 UTC\+08:00）/, "31 天 = 每月");
    assert.match(quotaValueOf(text), /每月 已用 5%（重置 2027-01-15 16:00 UTC\+08:00）/, "28 天也是每月");
    assert.match(quotaValueOf(text), /40319 分钟/, "31 天之外照写分钟数");
  } finally {
    if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
    cleanupDir(dir);
  }
});

test("220 批 wao lanes <车道>：读失败 → 读取失败（原因码）+ 一屏状态词读不到；未接线车道 → 无数据源（不读）", async () => {
  const { dir, traitsResult } = makeQuotaEnv({ wired: true });
  const readers = fakeQuotaReaders(() => quotaReadingFailed("timeout", Q_NOW_ISO, "codex-app-server"));
  try {
    const detail = await runLanes(dir, traitsResult, ["sol"], { laneQuota: readers.laneQuota });
    assert.equal(quotaValueOf(detail.text), "读取失败（timeout）；与 astra 共用", "读失败写原因码与共用注记");
    assert.equal(detail.exitCode, undefined, "读失败不改退出码");
    const other = await runLanes(dir, traitsResult, ["other"], { laneQuota: readers.laneQuota });
    assert.equal(quotaValueOf(other.text), "无数据源", "zcode 无读取器 → 无数据源");
    // 一屏：读失败 → 状态词"读不到"。
    const screen = await runLanes(dir, traitsResult, [], { laneQuota: readers.laneQuota });
    const row = screen.lines.find((l) => l.startsWith("  sol、astra"));
    assert.match(row, /读不到$/, "一屏状态词：读不到");
  } finally { cleanupDir(dir); }
});

test("220 批 wao lanes <车道>：只有缓存键相同才标共用——同一个额度池但作用域不同，各读一次、都不标", async () => {
  const { dir, traitsResult } = makeQuotaEnv({ wired: true });
  // sol、astra 在画像里同一个 quotaPool，但登录作用域不同（各用各的登录目录）。
  const readers = fakeQuotaReaders(undefined, (agent) => `home-${agent.id}`);
  try {
    const sol = await runLanes(dir, traitsResult, ["sol"], { laneQuota: readers.laneQuota });
    assert.ok(!quotaValueOf(sol.text).includes("共用"), `sol 不标共用（实际：${quotaValueOf(sol.text)}）`);
    // 缺省就读所有车道：sol 与 astra 各自的作用域各读一次（详情查询不跳过别的车道
    // ——一屏与详情共用同一份收集）。
    assert.deepEqual(readers.calls.filter((c) => c.phase === "read").map((c) => c.id).sort(), ["astra", "sol"],
      "作用域不同各读一次");
  } finally { cleanupDir(dir); }
});

test("第 220 批 wao lanes：读数缺失兜底——quota 字段不消失、额度行照常写", () => {
  const readings = new Map([["sol", qOkReading()]]);
  const observedAt = "2026-12-04T12:34:56.000Z";
  assert.equal(quotaReadingFor(readings, "sol", observedAt), readings.get("sol"), "有的读数原样返回");
  assert.deepEqual(quotaReadingFor(readings, "astra", observedAt), noQuotaSource(observedAt), "缺的兜成 no_source");
  assert.deepEqual(quotaReadingFor(null, "sol", observedAt), noQuotaSource(observedAt), "整个读取结果缺席也兜得住");
  assert.deepEqual(Object.keys(quotaReadingFor(readings, "astra", observedAt)), QUOTA_KEYS, "兜底值仍是闭集形状");
});

// ── 第 287 批：本机私有车道（注册表 agents 自包含条目）───────────────────────

test("287 私有车道：一屏额度表里照常一行；详情视图与 --json 同源", async () => {
  const { dir, traitsResult } = makeQuotaEnv({ privateAgent: true });
  try {
    const plain = await runLanes(dir, traitsResult, [], {});
    const rowAt = plain.lines.findIndex((l) => l.startsWith("  solo"));
    assert.ok(rowAt > 0, "私有车道在一屏额度表里有一行");
    assert.ok(plain.lines.findIndex((l) => l.startsWith("  sol、astra")) < rowAt, "行序：车道表声明序在前、私有车道在后");
    assert.equal(plain.exitCode, undefined, "私有车道不改退出码");

    const json = await runLanes(dir, traitsResult, ["--json"], {});
    assert.deepEqual(json.payload.registryLanes.map((r) => [r.id, r.backend, r.modelId, r.providerID, r.effort, r.wiring]), [
      ["solo", "zcode", "p1/m1", null, "max", "wired"],
    ], "--json registryLanes 行形状");
    assert.ok(!("quota" in json.payload.registryLanes[0]) === false, "344 批起缺省 --json 行带 quota");
    assert.deepEqual(Object.keys(json.payload.registryLanes[0].quota), QUOTA_KEYS);

    const detail = await runLanes(dir, traitsResult, ["solo"], {});
    assert.match(detail.text, /^wao lanes solo — 车道详情/m, "详情标题");
    assert.match(detail.text, /solo — zcode · p1\/m1 · provider null · effort max/, "身份行");
    assert.match(detail.text, /认证: 无匹配记录；就绪: unknown/, "认证/就绪行（zcode 无 CLI 探测面，readyState 恒 unknown）");
    assert.match(detail.text, /额度: 无数据源/, "额度行");
    assert.match(detail.text, /额度状态: 没有额度来源，当正常用/, "额度状态（untracked）");
  } finally { cleanupDir(dir); }
});

test("287 私有车道：额度行写 nextRegen 与 balances；不带这些事实的窗口照旧", async () => {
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
    const { text } = await runLanes(dir, traitsResult, ["solo"], { laneQuota });
    assert.ok(text.includes(
      "额度: 读于 2026-12-13 17:00；每周 已用 25%（下次恢复 2%：2026-12-13 19:26 UTC+08:00）；余额 CNY 0.00",
    ), "单项额度不写名字；下次恢复 N% 替代重置时间未知、只留本地时间；余额一行；null 的重置券/可正常用量不写");
    // 一屏：私有车道行的已用格与状态词——余额 0 低于停用线 → 用尽（exhausted 判定
    // 先于滚动恢复分类，所以不标「（滚动恢复）」）；窗口已用 25% 照写。
    const screen = await runLanes(dir, traitsResult, [], { laneQuota });
    const row = screen.lines.find((l) => l.startsWith("  solo"));
    assert.match(row, /25%/, "一屏已用格照写窗口已用");
    assert.match(row, /用尽$/, "余额 0 低于停用线 → 用尽");
  } finally {
    if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
    cleanupDir(dir);
  }
});

test("287 wao lanes：车道表不可用时私有车道整个省略（原车道不冒充私有车道）", async () => {
  const { dir, traitsResult } = makeQuotaEnv({ privateAgent: true });
  try {
    const badDoc = () => ({ ok: false, path: join(dir, "lanes.json"), sha256: null, lanes: [], issues: ["结构坏"], rolesHint: [] });
    const { text, payload, exitCode } = await runLanes(dir, traitsResult, ["--json"], { loadLanesConfigFn: badDoc });
    assert.ok(!text.includes("solo"), "文本不出现私有车道");
    assert.deepEqual(payload.registryLanes, [], "--json registryLanes 为空");
    assert.equal(payload.state, "lanes_invalid");
    assert.equal(exitCode, 1, "表不可用仍 exitCode 1");
  } finally { cleanupDir(dir); }
});

// ── 本批新增：派工路线（缺省计算；注册表写了路线表时）─────────────────────────
// 路线块在输出最前面：每用途一行"中文名 用途 → 车道（同组备用 …）  多席依次 …；理由；加码…"；
// 路线表写坏不报错退出（一行说明 + issues）；没写路线表时原位打一行说明、--json 不加
// lanePlan。路线状态文件经 config.routeStatePath 注入临时路径——测试绝不碰真实路径。

/** routes 版夹具：在 makeQuotaEnv 的注册表里加顶层 routes；路线状态文件用临时路径。 */
function makeRoutesEnv(routes, wired = true, opts = {}) {
  const { dir, traitsResult } = makeQuotaEnv({ wired, ...opts });
  if (routes !== undefined) {
    const doc = JSON.parse(readFileSync(join(dir, "agents.json"), "utf8"));
    doc.routes = routes;
    writeFileSync(join(dir, "agents.json"), JSON.stringify(doc), "utf8");
  }
  return { dir, traitsResult, routeStatePath: join(dir, "route-state.json") };
}

test("本批 wao lanes 缺省 + routes：派工路线块在最前面；rotate 从轮换记录的下一格开始；--json 带 lanePlan", async () => {
  const env = makeRoutesEnv({
    "plan-review": { order: ["sol", "astra"], mode: "rotate", escalate: ["other"] },
    worker: { order: [["sol", "astra"], "other"], mode: "first" },
    notes: ["先省额度"],
  });
  // 周窗口剩 90%（比值 0.9，正常侧）→ normal：first 模式的"按首选"与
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
    const run = await runLanes(env.dir, env.traitsResult, [], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    const lines = run.lines;
    const blockAt = lines.findIndex((l) => l === "派工路线（照它派；偏离写理由）");
    assert.ok(blockAt === 2, `派工路线块紧跟头行（实际位置 ${blockAt}）`);
    assert.match(lines[blockAt + 1], /^  方案会审 plan-review\s+→ astra\s+多席依次：astra；上一单 sol，轮到下一格/, "rotate 从上一单的下一格开始（中文名 + 用途 id 前缀；会审行带多席依次）");
    assert.match(lines[blockAt + 1], /加码（疑难时用）：other/, "会审两用途的加码写疑难时用（不再写要理由）");
    assert.ok(!lines[blockAt + 1].includes("可加用"), "旧文案可加用不再出现");
    assert.match(lines[blockAt + 2], /^  写代码 worker\s+→ sol\s+同组备用 astra；.*按首选/, "first 按首选；同组备用在理由段开头（车道列只写选中的车道，不撑宽列）");
    // 路线行宽 ≤120（344 续修：车道列不写同组备用，整行不再逼近 150 字符）。
    for (const line of lines.filter((l) => l.startsWith("  ") && l.includes("→"))) {
      assert.ok(displayWidth(line) <= 120, `路线行宽 ≤120（实际 ${displayWidth(line)}：${line}）`);
    }

    const json = await runLanes(env.dir, env.traitsResult, ["--json"], {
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

/** 一屏路线块按用途还原为逻辑行（折行续行拼回）：只供本批文案断言用。 */
function routeRowsOf(lines) {
  const start = lines.indexOf("派工路线（照它派；偏离写理由）");
  assert.ok(start >= 0, "路线块在场");
  let end = start + 1;
  while (end < lines.length && lines[end].startsWith("  ")) end += 1;
  const rows = [];
  const startsRow = (line) => /^  (?:方案会审 plan-review|写代码 worker|前端与设计 frontend-design|生图 image|交付审查 delivery-review)/.test(line);
  for (let i = start + 1; i < end; i++) {
    if (rows.length === 0 || startsRow(lines[i])) rows.push(lines[i].slice(2));
    else rows[rows.length - 1] += lines[i].slice(2);
  }
  return rows;
}

test("349 wao lanes 一屏：会审两用途列多席候选（candidates，含首选不重复）、加码文案与超宽折行", async () => {
  const env = makeRoutesEnv({
    "plan-review": { order: ["sol", "other"], mode: "rotate", escalate: ["astra"] },
    "delivery-review": { order: ["sol", "other"], mode: "rotate", escalate: [] },
    worker: { order: [["sol", "astra"]], mode: "first", escalate: ["other"] },
  });
  try {
    const run = await runLanes(env.dir, env.traitsResult, [], { routeStatePath: env.routeStatePath });
    const rows = routeRowsOf(run.lines);
    const planLine = rows.find((r) => r.startsWith("方案会审 plan-review"));
    assert.ok(planLine, "方案会审行在场");
    assert.ok(planLine.includes("多席依次：sol、other"), `多席候选按 candidates 顺序：${planLine}`);
    assert.ok(!planLine.includes("多席依次：sol、sol"), "已含首选时不重复首选");
    assert.ok(planLine.includes("加码（疑难时用）：astra"), `会审加码文案：${planLine}`);
    assert.ok(!planLine.includes("可加用"), "旧文案可加用不再出现");
    const deliveryLine = rows.find((r) => r.startsWith("交付审查 delivery-review"));
    assert.ok(deliveryLine, "交付审查行在场");
    assert.ok(deliveryLine.includes("多席依次：sol、other"), `交付审查同样列多席候选：${deliveryLine}`);
    const workerLine = rows.find((r) => r.startsWith("写代码 worker"));
    assert.ok(workerLine, "写代码行在场");
    assert.ok(!workerLine.includes("多席依次"), "非会审用途不列多席候选");
    assert.ok(workerLine.includes("加码（要理由）：other"), `worker 等用途仍写要理由：${workerLine}`);
  } finally { cleanupDir(env.dir); }

  // 超宽路线行：按本屏 120 列显示宽折行（续行同样缩进），不让一行越界。
  const env2 = makeRoutesEnv({
    worker: { order: [["sol"]], mode: "first", escalate: ["other"] },
  });
  try {
    const longA = "lane-" + "x".repeat(60);
    const longB = "lane-" + "y".repeat(60);
    const lanesPath = join(env2.dir, "lanes.json");
    const lanesDoc = JSON.parse(readFileSync(lanesPath, "utf8"));
    lanesDoc.lanes.push(
      { id: longA, backend: "codex", model: { id: "gpt-long-a" }, reasoning: { effort: "high" }, aliases: {} },
      { id: longB, backend: "codex", model: { id: "gpt-long-b" }, reasoning: { effort: "high" }, aliases: {} },
    );
    writeFileSync(lanesPath, JSON.stringify(lanesDoc), "utf8");
    const agentsPath = join(env2.dir, "agents.json");
    const agentsDoc = JSON.parse(readFileSync(agentsPath, "utf8"));
    agentsDoc.routes = {
      worker: { order: [[longA], [longB]], mode: "first", escalate: [longA, longB] },
    };
    writeFileSync(agentsPath, JSON.stringify(agentsDoc), "utf8");
    const run = await runLanes(env2.dir, env2.traitsResult, [], { routeStatePath: env2.routeStatePath });
    const blockAt = run.lines.indexOf("派工路线（照它派；偏离写理由）");
    assert.ok(blockAt >= 0, "路线块在场");
    let blockEnd = blockAt + 1;
    while (blockEnd < run.lines.length && run.lines[blockEnd].startsWith("  ")) blockEnd += 1;
    const routeLines = run.lines.slice(blockAt + 1, blockEnd);
    assert.ok(routeLines.length > 1, `超宽路线行折成多行（实际 ${routeLines.length} 行）`);
    for (const line of routeLines) {
      assert.ok(displayWidth(line) <= 120, `路线块每行显示宽 ≤120（实际 ${displayWidth(line)}：${line}）`);
    }
    assert.ok(routeLines.join("").includes(longA) && routeLines.join("").includes(longB), "折行不丢原文");
  } finally { cleanupDir(env2.dir); }
});

test("352 一屏措辞：会审两用途的加码写疑难时用、worker/frontend/image 仍写要理由；富余加码不再写可多用，候选行写明富余", async () => {
  const env = makeRoutesEnv({
    "plan-review": { order: ["sol"], mode: "first", escalate: ["other"] },
    "delivery-review": { order: ["sol"], mode: "first", escalate: ["other"] },
    worker: { order: ["sol"], mode: "first", escalate: ["other"] },
    "frontend-design": { order: ["sol"], mode: "first", escalate: ["other"] },
    image: { order: ["sol"], mode: "first", escalate: ["other"] },
  });
  try {
    const run = await runLanes(env.dir, env.traitsResult, [], { routeStatePath: env.routeStatePath });
    const rows = routeRowsOf(run.lines);
    for (const label of ["方案会审 plan-review", "交付审查 delivery-review"]) {
      const row = rows.find((r) => r.startsWith(label));
      assert.ok(row, `${label} 行在场`);
      assert.ok(row.includes("加码（疑难时用）：other"), `${label} 加码写疑难时用：${row}`);
      assert.ok(!row.includes("要理由"), `${label} 不再写要理由：${row}`);
      assert.ok(!row.includes("额度富余，可多用"), "旧富余可多用文案去掉");
    }
    for (const label of ["写代码 worker", "前端与设计 frontend-design", "生图 image"]) {
      const row = rows.find((r) => r.startsWith(label));
      assert.ok(row, `${label} 行在场`);
      assert.ok(row.includes("加码（要理由）：other"), `${label} 仍写要理由：${row}`);
    }
  } finally { cleanupDir(env.dir); }

  // 富余加码车道：进候选排最前（会审多席依次也包含它）；候选行写"富余"（理由），
  // 不再出现旧的"（X 额度富余，可多用）"。
  const env2 = makeRoutesEnv({
    "plan-review": { order: ["sol"], mode: "first", escalate: ["astra"] },
    worker: { order: ["sol"], mode: "first", escalate: ["astra"] },
  });
  const readers = fakeQuotaReaders(() => qOkReading({
    limits: [{
      limitId: "codex", limitName: "Codex",
      windows: [
        { windowMins: 300, usedPercent: 10, resetsAt: Q_RESETS[0], nextRegen: null },
        { windowMins: 10080, usedPercent: 2, resetsAt: TBL_NOW / 1000 + Math.round(2.5 * 86_400), nextRegen: null },
      ],
    }],
  }));
  try {
    const run = await runLanes(env2.dir, env2.traitsResult, [], {
      laneQuota: readers.laneQuota,
      routeStatePath: env2.routeStatePath,
    });
    const rows = routeRowsOf(run.lines);
    const planLine = rows.find((r) => r.startsWith("方案会审 plan-review"));
    assert.match(planLine, /→ astra/, "富余加码车道排最前成为首选");
    assert.ok(planLine.includes("多席依次：astra（加码，疑难时用）"), `会审多席候选包含它且不写要理由：${planLine}`);
    assert.ok(planLine.includes("加码（疑难时用）：astra"), `加码列写疑难时用：${planLine}`);
    assert.ok(planLine.includes("加码车道富余，优先"), `候选行写明富余：${planLine}`);
    assert.ok(!planLine.includes("额度富余，可多用"), "旧可多用文案去掉");
    assert.ok(!planLine.includes("此刻富余，已进候选"), "会审措辞不追加 worker 类注记");
    const workerLine = rows.find((r) => r.startsWith("写代码 worker"));
    assert.match(workerLine, /→ astra/, "worker 同样取富余加码车道");
    assert.ok(workerLine.includes("加码（要理由）：astra（此刻富余，已进候选）"),
      `worker 首选是富余加码车道时在加码列注明：${workerLine}`);
    assert.ok(workerLine.includes("加码车道富余，优先"), `理由写明富余：${workerLine}`);
    assert.ok(!workerLine.includes("额度富余，可多用"), "旧可多用文案去掉");
  } finally { cleanupDir(env2.dir); }
});

test("352 修：会审经 fallback 借到备用用途的富余加码车道——一屏首选与多席依次都包含它", async () => {
  const env = makeRoutesEnv({
    "plan-review": { order: ["sol"], mode: "first", escalate: [], fallback: "worker" },
    worker: { order: ["sol"], mode: "first", escalate: ["astra"] },
  });
  const readers = fakeQuotaReaders(() => qOkReading({
    limits: [{
      limitId: "codex", limitName: "Codex",
      windows: [
        { windowMins: 300, usedPercent: 10, resetsAt: Q_RESETS[0], nextRegen: null },
        { windowMins: 10080, usedPercent: 2, resetsAt: TBL_NOW / 1000 + Math.round(2.5 * 86_400), nextRegen: null },
      ],
    }],
  }));
  try {
    // 首格 sol 暂停 → plan-review 走 fallback 借 worker；worker 的富余加码车道 astra
    // 进了候选并被选为首选，一屏"多席依次"也要包含它（与席位核对同一份格）。
    const agentsPath = join(env.dir, "agents.json");
    const doc = JSON.parse(readFileSync(agentsPath, "utf8"));
    doc.lanePolicy.sol.dispatchHold = "夹具：暂停";
    writeFileSync(agentsPath, JSON.stringify(doc), "utf8");
    const run = await runLanes(env.dir, env.traitsResult, [], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    const rows = routeRowsOf(run.lines);
    const planLine = rows.find((r) => r.startsWith("方案会审 plan-review"));
    assert.ok(planLine, "方案会审行在场");
    assert.match(planLine, /→ astra/, "一屏首选是 fallback 借来的富余加码车道");
    assert.ok(planLine.includes("多席依次：astra"), `多席依次不过滤掉它：${planLine}`);
    assert.ok(!planLine.includes("要理由"), `会审行不写要理由：${planLine}`);
    const json = await runLanes(env.dir, env.traitsResult, ["--json"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.equal(json.payload.lanePlan.purposes["plan-review"].pick, "astra");
    assert.ok(json.payload.lanePlan.purposes["plan-review"].candidates.includes("astra"));
  } finally { cleanupDir(env.dir); }
});

test("351：一屏多席依次认实际采纳链——首格暂停 + fallback 借车道时首选与多席都含借来的车道；加码另标", async () => {
  const env = makeRoutesEnv({
    "plan-review": { order: [["sol"]], mode: "rotate", escalate: ["other"], fallback: "worker" },
    worker: { order: [["astra"], ["other"]], mode: "first", escalate: [] },
  });
  try {
    // 首格 sol 暂停 → plan-review 按 fallback 借 worker 路线（pick=astra，采纳链
    // [plan-review, worker]）；会审允许集=链上各用途 order 格成员 ∪ 本用途 escalate
    // → astra 在允许集里（与一屏首选一致，照派不会被拒）；other 仍标加码要理由。
    const agentsPath = join(env.dir, "agents.json");
    const doc = JSON.parse(readFileSync(agentsPath, "utf8"));
    doc.lanePolicy.sol.dispatchHold = "夹具：暂停";
    writeFileSync(agentsPath, JSON.stringify(doc), "utf8");
    const run = await runLanes(env.dir, env.traitsResult, [], { routeStatePath: env.routeStatePath });
    const rows = routeRowsOf(run.lines);
    const planLine = rows.find((r) => r.startsWith("方案会审 plan-review"));
    assert.ok(planLine, "方案会审行在场");
    assert.match(planLine, /→ astra/, "一屏首选是 fallback 借来的 astra");
    const seatsMatch = planLine.match(/多席依次：([^；]*)/);
    assert.ok(seatsMatch, `多席依次在场：${planLine}`);
    const seats = seatsMatch[1];
    assert.equal(seats, "astra、other（加码，疑难时用）", "链上各用途 order 格成员 ∪ 本用途 escalate（加码另标疑难时用）");
    assert.ok(seats.includes("astra"), "fallback 借来的 astra 在允许集里（照提示派不会被会审拒）");
    assert.ok(!seats.includes("sol"), "被暂停的首格不列");
    // lanePlan 数据形状不变：公共输出用途对象仍恰七键、顶层仍三键（内部派生字段不泄漏）。
    const json = await runLanes(env.dir, env.traitsResult, ["--json"], { routeStatePath: env.routeStatePath });
    assert.deepEqual(
      Object.keys(json.payload.lanePlan).sort(),
      ["issues", "notes", "purposes"],
      "公共 lanePlan 顶层仍只有三键",
    );
    assert.deepEqual(
      Object.keys(json.payload.lanePlan.purposes["plan-review"]).sort(),
      ["candidates", "escalate", "escalateSurplus", "firm", "pick", "reason", "skipped"],
      "lanePlan 形状不变",
    );
    assert.equal(json.payload.lanePlan.purposes["plan-review"].pick, "astra", "一屏首选与数据同源");
  } finally { cleanupDir(env.dir); }
});

test("一屏多席依次：紧张席位标「紧张，剩 X%」（与加码合成一个括号），不紧张的不标；都紧张的路线取剩得多的", async () => {
  const env = makeRoutesEnv({
    "plan-review": { order: ["sol", "other"], mode: "rotate", escalate: ["sol"] },
    "delivery-review": { order: ["sol", "other"], mode: "rotate", escalate: [] },
    image: { order: ["sol", "astra"], mode: "first" },
  });
  // sol 剩 0.8%、astra 剩 31%（各读各的）；other 没有读取器 → 不紧张。
  const readers = fakeQuotaReaders((agent) => qOkReading({
    limits: [{ limitId: "codex", limitName: "Codex", windows: [
      { windowMins: 10080, usedPercent: agent.id === "sol" ? 99.2 : 69, resetsAt: Q_RESETS[1], nextRegen: null },
    ] }],
  }), (agent) => `home-${agent.id}`);
  try {
    const run = await runLanes(env.dir, env.traitsResult, [], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    const rows = routeRowsOf(run.lines);
    const planLine = rows.find((r) => r.startsWith("方案会审 plan-review"));
    assert.ok(planLine.includes("多席依次：other、sol（紧张，剩 0.8%，加码，疑难时用）；"), `紧张与加码合一个括号：${planLine}`);
    const deliveryLine = rows.find((r) => r.startsWith("交付审查 delivery-review"));
    assert.ok(deliveryLine.includes("多席依次：other、sol（紧张，剩 0.8%）；"), `紧张席位带标记、不紧张的不带：${deliveryLine}`);
    const imageLine = rows.find((r) => r.startsWith("生图 image"));
    assert.match(imageLine, /→ astra/, "两条都紧张 → 取剩得多的");
    assert.ok(imageLine.includes("候选都紧张，取剩得最多的：astra 剩 31%"), imageLine);
  } finally { cleanupDir(env.dir); }
});

test("351 修：一屏「同组备用」取实际采纳格（fallback 借来的格也照实列）", async () => {
  const env = makeRoutesEnv({
    "plan-review": { order: [["sol"]], mode: "rotate", fallback: "worker" },
    worker: { order: [["astra", "other"]], mode: "first" },
  });
  try {
    const agentsPath = join(env.dir, "agents.json");
    const doc = JSON.parse(readFileSync(agentsPath, "utf8"));
    doc.lanePolicy.sol.dispatchHold = "夹具：暂停";
    writeFileSync(agentsPath, JSON.stringify(doc), "utf8");
    const run = await runLanes(env.dir, env.traitsResult, [], { routeStatePath: env.routeStatePath });
    const rows = routeRowsOf(run.lines);
    const planLine = rows.find((r) => r.startsWith("方案会审 plan-review"));
    assert.ok(planLine, "方案会审行在场");
    assert.match(planLine, /→ astra/, "首选是 fallback 借来的 astra");
    assert.ok(planLine.includes("同组备用 other"), `同组备用取实际采纳格（借来的 worker 格）：${planLine}`);
  } finally { cleanupDir(env.dir); }
});

test("351 修：公共 lanePlan.issues 有界汇总（wao lanes --json 同一汇总；有效用途照常；validate 仍全量）", async () => {
  const ghosts = Array.from({ length: 13 }, (_, i) => `ghost-${i + 1}`);
  const env = makeRoutesEnv({
    worker: { order: [["sol", "astra"], ghosts], mode: "first", fallback: "delivery-review" },
    "plan-review": { order: [["sol"]], mode: "rotate", fallback: "delivery-review" },
    "delivery-review": { order: [["sol"]], mode: "最快" },
    "frontend-design": { order: [["sol"]], mode: "first", fallback: "delivery-review" },
    image: { order: [["sol"]], mode: "first", fallback: "delivery-review" },
  });
  try {
    const json = await runLanes(env.dir, env.traitsResult, ["--json"], { routeStatePath: env.routeStatePath });
    const plan = json.payload.lanePlan;
    assert.ok(plan.purposes.worker, "健康用途照常给出");
    assert.equal(plan.purposes.worker.pick, "sol", "健康用途照常选出首选");
    assert.equal(plan.issues.length, LANE_PLAN_ISSUES_MAX + 1, "前 N 条 + 一条汇总");
    const rest = 13 + 1 + 4 - LANE_PLAN_ISSUES_MAX; // 13 个未知车道 + 1 结构坏 + 4 条去掉 fallback
    assert.equal(plan.issues.at(-1), `另有 ${rest} 条，见 \`wao registry validate\``, "末尾汇总指向 validate");
    const run = await runLanes(env.dir, env.traitsResult, [], { routeStatePath: env.routeStatePath });
    assert.ok(run.text.includes(`另有 ${rest} 条，见 \`wao registry validate\``), "一屏提示同一汇总");
    // 完整诊断仍由 registry validate 给。
    const doc = JSON.parse(readFileSync(join(env.dir, "agents.json"), "utf8"));
    const full = validateRegistryBlocks(doc, lanesDocOf(env.dir));
    assert.ok(full.issues.length > LANE_PLAN_ISSUES_MAX + 1, "validate 给完整诊断");
    assert.ok(full.issues.some((i) => i.includes("ghost-13")), "被汇总掉的尾部诊断仍在 validate");
  } finally { cleanupDir(env.dir); }
});

test("本批 wao lanes 缺省 + routes：滚动恢复读数的紧张标记写进注入的路线状态文件", async () => {
  const env = makeRoutesEnv({
    worker: { order: ["sol"], mode: "first" },
  });
  try {
    // 剩 19%（已用 81 的周窗口改成无重置时刻、带 nextRegen）：≤20 → 紧张。
    const readers = fakeQuotaReaders(() => qOkReading({
      limits: [{ limitId: "codex", limitName: "Codex", windows: [{ windowMins: 10080, usedPercent: 81, resetsAt: null, nextRegen: { percent: 2, at: 1_800_000_600 } }] }],
    }));
    await runLanes(env.dir, env.traitsResult, [], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    const saved = JSON.parse(readFileSync(env.routeStatePath, "utf8"));
    const cacheKey = JSON.stringify(["codex-app-server", "home-a"]);
    assert.deepEqual(saved, { version: 1, rotation: {}, regenTight: { [cacheKey]: true } }, "紧张标记按缓存键落盘");
  } finally { cleanupDir(env.dir); }
});

test("本批 wao lanes 缺省 + routes 写坏：一行说明 + issues，退出码与其余输出照旧；--json lanePlan 只有 issues", async () => {
  const env = makeRoutesEnv({
    worker: { order: ["sol"], mode: "最快" },
  });
  const readers = fakeQuotaReaders();
  try {
    const run = await runLanes(env.dir, env.traitsResult, [], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    const at = run.lines.findIndex((l) => l.startsWith("派工路线（路线表有问题"));
    assert.ok(at > 0, "有一行降级说明");
    assert.ok(run.lines[at + 1].startsWith("  - "), "issue 随说明列出");
    assert.ok(!run.lines.some((l) => l === "派工路线（照它派；偏离写理由）"), "没有正常路线块");
    assert.ok(!run.text.includes("没写路线（routes）"), "routes 写坏时不说'没写路线'");
    assert.equal(run.exitCode, undefined, "路线表写坏不改变退出码");
    assert.ok(run.lines.some((l) => l.startsWith("  车道")), "额度表照常渲染");
    // 降级时额度状态按缺省规则照备（纯显示）——额度表状态词照常。
    assert.ok(run.lines.some((l) => l.startsWith("  sol、astra")), "降级不连累额度表");

    const json = await runLanes(env.dir, env.traitsResult, ["--json"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.deepEqual(json.payload.lanePlan.purposes, {});
    assert.equal(json.payload.lanePlan.issues.length, 1);
    assert.match(json.payload.lanePlan.issues[0], /mode 不合法/);
  } finally { cleanupDir(env.dir); }
});

test("本批 wao lanes 缺省没写 routes：原位打一行没写路线说明（无路线块/准则）、--json 无 lanePlan，额度表照常；不碰路线状态文件", async () => {
  const env = makeRoutesEnv(undefined);
  const readers = fakeQuotaReaders();
  const NOTE = "没写路线（routes），按用途给出的派工路线不会出现、派发也不核对路线；写法见 docs/usage/lanes.md「Owner 的个人设定」。";
  try {
    const run = await runLanes(env.dir, env.traitsResult, [], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.ok(!run.text.includes("派工路线（照它派"), "没写路线表不出正常路线块");
    assert.ok(!run.text.includes("派工路线（路线表"), "没写路线表不出降级路线块");
    assert.ok(!run.lines.includes("准则"), "没写路线表不出准则");
    const at = run.lines.indexOf(NOTE);
    assert.ok(at > 0, "原位出现一行没写路线说明");
    assert.equal(run.lines.filter((l) => l === NOTE).length, 1, "说明恰好一行");
    assert.equal(run.lines[at - 1], "", "说明前空行（原路线块位置）");
    assert.equal(run.lines[at + 1], "", "说明后空行接额度表");
    assert.ok(at < run.lines.findIndex((l) => l.startsWith("  车道")), "说明在车道额度表之前");
    assert.equal(existsSync(env.routeStatePath), false, "没写路线表也不碰路线状态文件");
    const json = await runLanes(env.dir, env.traitsResult, ["--json"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.ok(!("lanePlan" in json.payload), "--json 不加 lanePlan 字段");
    assert.equal(existsSync(env.routeStatePath), false, "--json 没写路线表也不碰路线状态文件");
  } finally { cleanupDir(env.dir); }
});

test("wao lanes 注册表读不出时不显示'没写路线'说明行（缺失与坏 JSON 两种形状）", async () => {
  for (const mode of ["missing", "corrupt"]) {
    const env = makeRoutesEnv(undefined);
    const agentsPath = join(env.dir, "agents.json");
    try {
      if (mode === "missing") rmSync(agentsPath, { force: true });
      else writeFileSync(agentsPath, "{ broken json", "utf8");
      const readers = fakeQuotaReaders();
      const run = await runLanes(env.dir, env.traitsResult, [], {
        laneQuota: readers.laneQuota,
        routeStatePath: env.routeStatePath,
      });
      assert.ok(!run.text.includes("没写路线（routes）"), `${mode}: 注册表读不出不显示没写路线行`);
      assert.ok(run.text.includes("注册表: 不可用"), `${mode}: 注册表失败如实标出`);
      assert.equal(run.exitCode, 1, `${mode}: 注册表失败退出码 1`);
      assert.equal(existsSync(env.routeStatePath), false, `${mode}: 不碰路线状态文件`);
      const json = await runLanes(env.dir, env.traitsResult, ["--json"], {
        laneQuota: readers.laneQuota,
        routeStatePath: env.routeStatePath,
      });
      assert.ok(!("lanePlan" in json.payload), `${mode}: --json 不带 lanePlan`);
    } finally { cleanupDir(env.dir); }
  }
});

test("初次安装毛刺修: 注册表缺失（ENOENT）→ 括号提示点名首次安装初态与 onboarding 出口；JSON 字段不变", async () => {
  const env = makeRoutesEnv(undefined);
  const agentsPath = join(env.dir, "agents.json");
  try {
    rmSync(agentsPath, { force: true }); // 首次安装尚未生成 config/agents.json 的形状
    const readers = fakeQuotaReaders();
    // 缺省一屏：括号提示行带初态说明与可行动出口（原"先修复注册表"行被替换）。
    const run = await runLanes(env.dir, env.traitsResult, [], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.ok(run.text.includes("注册表: 不可用"), "注册表失败如实标出");
    assert.ok(run.text.includes("首次安装尚未生成 config/agents.json 属正常初态"), "初态说明在场");
    assert.ok(run.text.includes("npm run cli -- wao onboarding --agent <id> --apply"), "onboarding 出口在场");
    assert.equal(run.exitCode, 1, "注册表失败退出码 1 不变");
    // 车道详情（wao lanes <车道>）：同一提示在详情视图也在场。
    const detail = await runLanes(env.dir, env.traitsResult, ["sol"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.ok(detail.text.includes("注册表: 不可用"), "详情视图注册表失败如实标出");
    assert.ok(detail.text.includes("首次安装尚未生成 config/agents.json 属正常初态"), "详情视图初态说明在场");
    assert.ok(detail.text.includes("npm run cli -- wao onboarding --agent <id> --apply"), "详情视图 onboarding 出口在场");
    // --json：原有字段不变（registryError 原样承载 ENOENT 事实，不加新字段）。
    const json = await runLanes(env.dir, env.traitsResult, ["--json"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.ok(typeof json.payload.registryError === "string" && json.payload.registryError.includes("ENOENT"),
      "registryError 字段原样在场");
    assert.ok(json.payload.registryError.includes("onboarding") === false, "JSON 不混入渲染层提示（提示只在文本面）");
  } finally { cleanupDir(env.dir); }
});

// ── 本批新增：注册表路线表（顶层 routes）的解析与降级（句柄面）──────────────
// 按本批任务书"放进现有合适的注册表测试文件"的意图放在这里：本文件已持有
// `wao lanes` × 注册表 routes 的夹具与命令面断言，而 test/registry-roles/
// registry.test.js 不在本批交付的授权路径清单里。与 lanePolicy 同一套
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
    quota: { regen: { tightAtPct: 15 }, balanceStopBelow: { CNY: 20 }, usdToCny: 7 },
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
      regen: { tightAtPct: 15 }, balanceStopBelow: { CNY: 20 }, usdToCny: 7,
    }, "quota 只收合法字段");
    assert.deepEqual(routes.notes, ["先省额度", "会审优先"]);
  } finally { cleanupDir(dir); }
});

test("routes 解析：没写 = { routes: null, issues: [], meta 空 }；只有未知用途键 = 表在场但 purposes 空", async () => {
  const absent = await registryWithRoutes(undefined);
  try {
    assert.deepEqual(absent.registry.routes(), {
      routes: null, issues: [], meta: { issues: [], invalidPurposes: [] },
    });
  } finally { cleanupDir(absent.dir); }
  const unknownPurpose = await registryWithRoutes({ bogus: { order: ["lane-a"], mode: "first" } });
  try {
    const { routes, issues, meta } = unknownPurpose.registry.routes();
    assert.deepEqual([routes.purposes, issues], [{}, []], "未知用途键不进 purposes（lanePlan 面报'没有可算的用途'）");
    assert.deepEqual(meta, { issues: [], invalidPurposes: [] }, "未知用途只进 infos，不进结构化 issue");
  } finally { cleanupDir(unknownPurpose.dir); }
});

test("routes 解析：单个用途结构坏只作废该用途（其余照常）；只有 routes 不是对象才整表降级", async () => {
  // 顶层 routes 不是对象 → 整张按未给（routes=null）。
  {
    const { registry, dir } = await registryWithRoutes("不是对象");
    try {
      const { routes: table, issues, meta } = registry.routes();
      assert.equal(table, null, "routes 不是对象 → 整表降级");
      assert.ok(issues.some((i) => i.includes("必须是对象") && i.includes("整张按未给处理")));
      assert.deepEqual(meta.invalidPurposes, [], "顶层坏没有用途级作废");
      assert.ok(meta.issues.some((i) => i.purpose === null && i.field === "routes" && i.structural === true));
    } finally { cleanupDir(dir); }
  }
  // 单个用途结构坏：只作废该用途（按未给处理），无关用途照常生效；文字说明"该用途按未给处理"。
  for (const [routes, fragment, invalid] of [
    [{ worker: { order: ["lane-a"], mode: "最快" },
       "plan-review": { order: ["lane-a"], mode: "rotate" } }, "mode 不合法", ["worker"]],
    [{ worker: { order: [], mode: "first" },
       "plan-review": { order: ["lane-a"], mode: "rotate" } }, "order 不能为空", ["worker"]],
    [{ worker: { order: [42], mode: "first" },
       "plan-review": { order: ["lane-a"], mode: "rotate" } }, "格必须是车道 id", ["worker"]],
    [{ worker: { order: ["lane-a"], mode: "first", fallback: "nope" },
       "plan-review": { order: ["lane-a"], mode: "rotate" } }, "fallback 不合法", ["worker"]],
    [{ worker: { order: ["lane-a"], mode: "first", fallback: "image" },
       image: { order: ["lane-a"], mode: "first", fallback: "worker" },
       "plan-review": { order: ["lane-a"], mode: "rotate" } }, "fallback 成环", ["worker", "image"]],
  ]) {
    const { registry, dir } = await registryWithRoutes(routes);
    try {
      const { routes: table, issues, meta } = registry.routes();
      assert.notEqual(table, null, `${fragment}: 单用途坏不整表降级`);
      assert.equal(table.purposes.worker, undefined, `${fragment}: 坏用途按未给处理（不在场）`);
      if (invalid.includes("image")) {
        assert.equal(table.purposes.image, undefined, `${fragment}: 环上用途按未给处理`);
      }
      assert.deepEqual(table.purposes["plan-review"]?.order, [["lane-a"]], `${fragment}: 无关用途照常生效`);
      assert.ok(issues.some((i) => i.includes(fragment)), `${fragment}: issue 点名原因（实际：${JSON.stringify(issues)}）`);
      assert.ok(issues.some((i) => i.includes("按未给处理") && !i.includes("整张路线表")), `${fragment}: 说清该用途按未给处理`);
      assert.ok(!issues.some((i) => i.includes("整张路线表")), `${fragment}: 不再说整张路线表`);
      assert.deepEqual(meta.invalidPurposes, invalid, `${fragment}: 结构化作废集合`);
      assert.ok(meta.issues.some((i) => i.purpose === "worker" && i.structural === true),
        `${fragment}: 结构化 issue 带 purpose/field/structural`);
    } finally { cleanupDir(dir); }
  }
  // fallback 指向已作废用途：只切断那条 fallback 边（保留自身 order/escalate），不连累该用途。
  {
    const { registry, dir } = await registryWithRoutes({
      worker: { order: ["lane-a"], mode: "first", escalate: ["priv1"], fallback: "plan-review" },
      "plan-review": { order: ["lane-a"], mode: "最快" },
      image: { order: ["lane-a"], mode: "first" },
    });
    try {
      const { routes, issues, meta } = registry.routes();
      assert.deepEqual(Object.keys(routes.purposes), ["worker", "image"], "plan-review 坏；worker 保留自身路线；image 照常");
      assert.equal(routes.purposes.worker.fallback, null, "只切断 fallback 边（按没写 fallback 生效）");
      assert.deepEqual(routes.purposes.worker.order, [["lane-a"]], "自身 order 保留");
      assert.deepEqual(routes.purposes.worker.escalate, ["priv1"], "自身 escalate 保留");
      assert.deepEqual(meta.invalidPurposes, ["plan-review"], "只有结构坏的用途被作废");
      assert.ok(issues.some((i) => i.includes('routes["worker"].fallback 指向的用途已作废，去掉 fallback')
        && i.includes('原指向 "plan-review"')), `去掉 fallback 的 issue：${JSON.stringify(issues)}`);
      assert.ok(meta.issues.some((i) => i.purpose === "worker" && i.field === "fallback" && i.structural === false),
        "切 fallback 边是非结构 issue（不整用途降级）");
    } finally { cleanupDir(dir); }
  }
  // fallback 成环只作废环上用途：环外依赖者只切 fallback 边、保留自身路线；无关用途照常。
  {
    const { registry, dir } = await registryWithRoutes({
      worker: { order: ["lane-a"], mode: "first", fallback: "image" },
      image: { order: ["lane-a"], mode: "first", fallback: "worker" },
      "frontend-design": { order: ["lane-a"], mode: "first", fallback: "worker" },
      "plan-review": { order: ["lane-a"], mode: "rotate" },
    });
    try {
      const { routes, issues, meta } = registry.routes();
      assert.deepEqual(Object.keys(routes.purposes), ["frontend-design", "plan-review"],
        "环上用途作废；环外依赖者保留自身路线；无关用途照常");
      assert.equal(routes.purposes["frontend-design"].fallback, null, "环外依赖者 fallback 边被切断");
      assert.deepEqual(routes.purposes["frontend-design"].order, [["lane-a"]], "自身 order 保留");
      assert.deepEqual(meta.invalidPurposes, ["worker", "image"], "作废集合只有环上用途");
      assert.ok(issues.some((i) => i.includes("fallback 成环") && i.includes("环上用途按未给处理")));
      assert.ok(meta.issues.some((i) => i.purpose === "frontend-design" && i.field === "fallback" && i.structural === false));
    } finally { cleanupDir(dir); }
  }
  // escalate 坏形状：只去掉 escalate（非结构 issue），路线其余部分照常、不作废用途。
  const escalateBad = await registryWithRoutes({ worker: { order: ["lane-a"], escalate: "lane-a", mode: "first" } });
  try {
    const { routes, issues, meta } = escalateBad.registry.routes();
    assert.notEqual(routes, null, "escalate 坏形状不是结构坏");
    assert.deepEqual(routes.purposes.worker.escalate, [], "escalate 去掉");
    assert.ok(issues.some((i) => i.includes("escalate 不合法")));
    assert.deepEqual(meta.invalidPurposes, [], "非结构 issue 不作废用途");
    assert.ok(meta.issues.some((i) => i.purpose === "worker" && i.field === "escalate" && i.structural === false));
  } finally { cleanupDir(escalateBad.dir); }

  // registry validate 的同一条文字说明：该用途按未给处理（不是整张路线表）。
  {
    const bad = { laneOverrides: { "lane-a": {} }, routes: { worker: { order: ["lane-a"], mode: "最快" } } };
    const v = validateRegistryBlocks(bad, ROUTES_LANES_DOC);
    assert.ok(v.issues.some((i) => i.includes("mode 不合法") && i.includes("该用途按未给处理")));
    assert.ok(!v.issues.some((i) => i.includes("整张路线表")));
  }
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
    // 对象注入缝（无注册表概念）：routes=null、issues 空、meta 空。
    const bare = makeLaneFactsHandle(ROUTES_LANES_DOC);
    assert.deepEqual(bare.routes(), {
      routes: null, issues: [], meta: { issues: [], invalidPurposes: [] },
    });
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

test("本批 wao lanes 缺省 + routes：块尾列准则（notes）与路线表提示（issues）；--json 同源", async () => {
  const env = makeRoutesEnv({
    "plan-review": { order: ["sol", "ghost", "astra"], mode: "rotate" },
    worker: { order: ["sol"], mode: "first", quota: {} },
    notes: ["先省额度", "会审优先"],
    quota: { bogus: 1 },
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
    const run = await runLanes(env.dir, env.traitsResult, [], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    const notesAt = run.lines.findIndex((l) => l === "准则");
    assert.ok(notesAt > 0, "准则块标题在场");
    assert.deepEqual(run.lines.slice(notesAt + 1, notesAt + 3), ["  - 先省额度", "  - 会审优先"], "准则逐条列出");
    const hintAt = run.lines.findIndex((l) => l === "路线表提示");
    assert.ok(hintAt > notesAt, "提示块在准则之后");
    assert.ok(run.lines.slice(hintAt).some((l) => l.includes("ghost") && l.includes("去掉")), "去掉的未知车道随提示列出");
    const json = await runLanes(env.dir, env.traitsResult, ["--json"], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.deepEqual(json.payload.lanePlan.notes, ["先省额度", "会审优先"]);
    assert.ok(json.payload.lanePlan.issues.some((i) => i.includes("ghost")), "--json issues 同源");
    assert.deepEqual(json.payload.lanePlan.purposes["plan-review"].skipped, [],
      "解析时去掉的车道不进 order，也就不在 skipped——它以 issue 报告");
  } finally { cleanupDir(env.dir); }
});

test("本批 wao lanes 缺省 + routes：沿用路线状态文件里的紧张标记（true + 剩 35% → tight 且不写盘；剩 50% → 解除删键）", async (t) => {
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
    const run30 = await runLanes(env.dir, env.traitsResult, [], {
      laneQuota: readers30.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.match(run30.text, /候选都紧张，取剩得最多的：sol 剩 35%/, "沿用落盘的紧张标记（否则理由会是 normal 的轮换句）");
    assert.deepEqual(
      JSON.parse(readFileSync(env.routeStatePath, "utf8")),
      { version: 1, rotation: {}, regenTight: { [cacheKey]: true } },
      "标记没变，不写盘",
    );
    // 恢复到剩 50%（≥40）→ 解除并删键。
    const readers50 = fakeQuotaReaders(() => qOkReading({
      limits: [{ limitId: "codex", limitName: "Codex", windows: [{ windowMins: 10080, usedPercent: 50, resetsAt: null, nextRegen: { percent: 2, at: 1_800_000_600 } }] }],
    }));
    const run50 = await runLanes(env.dir, env.traitsResult, [], {
      laneQuota: readers50.laneQuota,
      routeStatePath: env.routeStatePath,
    });
    assert.match(run50.text, /sol 剩 50%，按首选/, "解除后 sol 恢复成可用非紧张的首选");
    assert.deepEqual(JSON.parse(readFileSync(env.routeStatePath, "utf8")), { version: 1, rotation: {}, regenTight: {} }, "解除即删键");
  } finally { cleanupDir(env.dir); }
});

test("本批 wao lanes 缺省 + routes 整表降级：不读也不写路线状态文件", async () => {
  const env = makeRoutesEnv({ worker: { order: ["sol"], mode: "最快" } });
  const readers = fakeQuotaReaders();
  try {
    const run = await runLanes(env.dir, env.traitsResult, [], {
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
      "watchBelowPct 不再解析（不进 routes.quota）；CNY=-3 坏→该条去掉；USD=2 保留");
    assert.ok(!issues.some((i) => i.includes("watchBelowPct")), "watchBelowPct 不进 issues");
    assert.ok(issues.some((i) => i.includes("CNY") && i.includes("按缺省处理")), "坏停用线如实说'按缺省处理'（CNY 缺省是 10，不是不判）");
    assert.ok(issues.some((i) => i.includes("notes 不合法")), "坏 notes 进 issues");
    // 未知子键的 infos 走 registry validate 通道（handle.routes() 的形状只有 routes+issues）。
    const doc = JSON.parse(readFileSync(join(dir, "agents.json"), "utf8"));
    const { infos } = validateRegistryBlocks(doc, ROUTES_LANES_DOC);
    assert.ok(infos.some((i) => i.includes("quota.watchBelowPct") && i.includes("未知键")), "旧 watchBelowPct 按现有未知键提示进 infos、不生效");
    assert.ok(infos.some((i) => i.includes('.priority') && i.includes("未知键")), "路线对象的未知子键进 infos");
    assert.ok(infos.some((i) => i.includes("quota.mystery") && i.includes("未知键")), "quota 的未知子键进 infos");
    assert.ok(infos.some((i) => i.includes("regen.bogusAt") && i.includes("未知键")), "regen 的未知子键进 infos");
  } finally { cleanupDir(dir); }
});

test("本批 wao lanes 缺省 + routes：冻住的观察时钟下，路线状态锁被占且未过期 → 在等待上限内返回且不写盘（lockClockFn 缝）", async (t) => {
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
    const run = await runLanes(env.dir, env.traitsResult, [], {
      laneQuota: readers.laneQuota,
      routeStatePath: env.routeStatePath,
      lockClockFn: Date.now,
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 10_000, `在上限内返回（实际 ${elapsed}ms；锁时钟错用冻住的 nowMsFn 会在这里挂死）`);
    assert.match(run.text, /派工路线（照它派；偏离写理由）/, "显示照常（写不了不连累）");
    assert.equal(existsSync(env.routeStatePath), false, "没拿到锁：不写盘");
    assert.deepEqual(JSON.parse(readFileSync(lockPath, "utf8")), { holder: "someone-else", at: JSON.parse(readFileSync(lockPath, "utf8")).at }, "别人的锁原样保留");
  } finally { cleanupDir(env.dir); }
});

test("344 续修三：详情页 snapshot_miss 写「快照无新鲜读数」，不写「读取失败」", async () => {
  const { dir, traitsResult } = makeQuotaEnv({ wired: true });
  // 借读口径的读数经命令面注入（读取器 contextOf 给 {ok:false, reasonCode:
  // "snapshot_miss"}——闭集成员，quotaState 判 unknown）；详情页文案不写「读取失败」。
  const laneQuota = {
    cache: createQuotaCache(),
    userEnvReader: async () => undefined,
    now: () => TBL_NOW,
    readerFor: (a) => (a.backend === "codex" ? {
      source: "codex-app-server",
      contextOf: async () => ({ ok: false, reasonCode: "snapshot_miss" }),
      read: async () => { throw new Error("不得真读"); },
    } : null),
  };
  try {
    const detail = await runLanes(dir, traitsResult, ["sol"], { laneQuota });
    assert.equal(quotaValueOf(detail.text), "快照无新鲜读数", "详情页 snapshot_miss 不写「读取失败」");
    assert.match(detail.text, /额度状态: 快照里没有新鲜读数（未真读），状态未知/, "额度状态行同一文案口径");
    // 一屏不测：缺省一屏的额度来自 collectLaneQuota（真读路径），生产上不会出现
    // snapshot_miss——这里的假读取器只在详情面驱动这条防御分支（WQ-02：该状态
    // 对一屏不适用）。
  } finally { cleanupDir(dir); }
});
