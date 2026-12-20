// test/backends/workerPurity.test.js
//
// worker 纯净体检的可选后端能力（factory.workerPurityAdviceFor 查询）的单元钉：
//   - kimi-web：kimiWebPurityAdvice（kimiWebPurity.js）——没声明/指回默认
//     <homeDir>/.kimi-code 出建议；私有主目录（≠ 默认，win32 大小写不敏感）纯净。
//   - minimax-code：minimaxPurityAdvice（minimaxPurity.js）——config.yaml 的
//     skills.external.sources 三项全 `enabled: false` 纯净；解析器只认常见形状
//     （BOM/注释/多键 flow/块内任意行 enabled；无关段同名键不算），零泄漏
//     （advice 不含文件内容，只含三项开关值的结论），超 1 MiB 按"读不了"。
//   - factory 接线：实现了能力的后端给建议；没实现/未知后端/能力抛错一律 null。
//
// 返回形状契约：null（纯净）或 { detail, fix }（doctor 出 INFO 用的文案）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  minimaxPurityAdvice,
  minimaxUserSkillSourcesNotOff,
  MINIMAX_USER_SKILL_SOURCES,
} from "../../src/backends/minimaxPurity.js";
import { kimiWebPurityAdvice, isDefaultKimiHome } from "../../src/backends/kimiWebPurity.js";
import { workerPurityAdviceFor } from "../../src/backends/factory.js";

const FAKE_KEY = "MMX-FAKE-KEY-SENTINEL-42";

// ── minimax 解析器（零泄漏逐行解析的唯一实现）────────────────────────────────

test("minimaxUserSkillSourcesNotOff: 闭集冻结", () => {
  assert.deepEqual([...MINIMAX_USER_SKILL_SOURCES], ["user-cc", "user-codex", "user-agents"]);
});

test("minimaxUserSkillSourcesNotOff: flow/分行/注释/BOM/多键 flow/块内隔行 enabled 都认", () => {
  assert.deepEqual(minimaxUserSkillSourcesNotOff(""), ["user-cc", "user-codex", "user-agents"], "空文件=全没设");
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("\uFEFF# minimax config\n"
      + "model: abc\n"
      + "skills:  # skills 段\n"
      + "  external:  # external sources\n"
      + "    sources:  # the list\n"
      + "      user-cc: { enabled: false, path: ~/.claude/skills }  # off\n"
      + "      user-codex:\n"
      + "        path: ~/.codex/skills\n"
      + "        enabled: false  # off（块内任意一行）\n"
      + "      user-agents: { enabled: false }\n"),
    [],
    "三项全停用",
  );
});

test("minimaxUserSkillSourcesNotOff: 解析不出/值不对/拖尾一律按没设", () => {
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("skills:\n  external:\n    sources:\n      user-cc: { enabled: true }\n"),
    ["user-cc", "user-codex", "user-agents"],
    "flow true=未停用",
  );
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff('skills:\n  external:\n    sources:\n      user-cc: { enabled: "false" }\n'),
    ["user-cc", "user-codex", "user-agents"],
    "带引号的 false 不算",
  );
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("skills:\n  external:\n    sources:\n      user-cc: { enabled: false } trailing\n"),
    ["user-cc", "user-codex", "user-agents"],
    "花括号外的拖尾不算",
  );
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("skills:\n  external:\n    sources:\n      user-cc: { enabled: false \n"),
    ["user-cc", "user-codex", "user-agents"],
    "未闭合 flow 不算",
  );
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("skills:\n  external:\n    sources:\n      user-cc:\n        path: x\n        enabled: false\n"),
    ["user-codex", "user-agents"],
    "块内隔行的 enabled 认",
  );
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("skills:\n  external:\n    sources:\n      user-cc:\n        path: x\n      user-agents: { enabled: false }\n"),
    ["user-cc", "user-codex"],
    "该项块内没有 enabled=没设",
  );
});

test("minimaxUserSkillSourcesNotOff: 缩进栈——external/sources 必须是直接子键，无关段同名键不算", () => {
  // 无关段三项全关，真块 user-cc=true：无关段的"已关"不得抵消真块（假绿灯方向）。
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("skills:\n"
      + "  external:\n"
      + "    sources:\n"
      + "      user-cc: { enabled: true }\n"
      + "another:\n"
      + "  external:\n"
      + "    sources:\n"
      + "      user-cc: { enabled: false }\n"
      + "      user-codex: { enabled: false }\n"
      + "      user-agents: { enabled: false }\n"),
    ["user-cc", "user-codex", "user-agents"],
  );
  // external 嵌在别的键下面（不是 skills 的直接子键）→ 整条链不成立。
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("other:\n"
      + "  x: 1\n"
      + "  external:\n"
      + "    sources:\n"
      + "      user-cc: { enabled: false }\n"),
    ["user-cc", "user-codex", "user-agents"],
  );
  // sources 不是 external 的直接子键（隔了一层）→ 不算。
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("skills:\n  external:\n    middle:\n      sources:\n        user-cc: { enabled: false }\n"),
    ["user-cc", "user-codex", "user-agents"],
  );
});

// ── minimaxPurityAdvice（含零泄漏与 1 MiB）───────────────────────────────────

test("minimaxPurityAdvice: 三项齐 → null；缺一项 → {detail, fix}；fix 写明改法", () => {
  const offYaml = "skills:\n  external:\n    sources:\n"
    + "      user-cc: { enabled: false }\n      user-codex: { enabled: false }\n      user-agents: { enabled: false }\n";
  assert.equal(minimaxPurityAdvice({ env: { MINIMAX_DATA_DIR: "D:/data" } }, { readFileFn: () => offYaml }), null);
  const partialYaml = "skills:\n  external:\n    sources:\n"
    + "      user-cc: { enabled: false }\n      user-codex: { enabled: true }\n      user-agents: { enabled: false \n";
  const advice = minimaxPurityAdvice({ env: { MINIMAX_DATA_DIR: "D:/data" } }, { readFileFn: () => partialYaml, agentId: "mm" });
  assert.ok(advice, "缺项给建议");
  assert.match(advice.detail, /缺：user-codex、user-agents/, "恰好点名未停用的项");
  assert.match(advice.detail, /minimax worker mm/, "detail 带 worker id");
  assert.match(advice.fix, /已有同名项/, "fix 写明：已有同名项改 enabled，没有再补");
  assert.match(advice.fix, /user-codex: \{ enabled: false \}/);
  assert.ok(!advice.fix.includes("user-cc: { enabled: false }"), "已停用的项不进 fix");
});

test("minimaxPurityAdvice: 读不了 / env 未声明 / 超大文件按没设；advice 不含文件内容（零泄漏）", () => {
  const yamlWithKey = `api_key: "${FAKE_KEY}"\nskills:\n  external:\n    sources:\n      user-cc: { enabled: false }\n`;
  // 读不了（readFileFn null）。
  const unreadable = minimaxPurityAdvice({ env: { MINIMAX_DATA_DIR: "D:/data" } }, { readFileFn: () => null, agentId: "mm" });
  assert.ok(unreadable);
  assert.match(unreadable.detail, /读不了/, "读不了按未停用，不报错");
  // env 未声明。
  const noDir = minimaxPurityAdvice({}, { agentId: "mm" });
  assert.ok(noDir);
  assert.match(noDir.detail, /未声明 MINIMAX_DATA_DIR/);
  // 零泄漏：带 key 的文件内容不进 advice 的任何字段。
  const withKey = minimaxPurityAdvice({ env: { MINIMAX_DATA_DIR: "D:/data" } }, { readFileFn: () => yamlWithKey, agentId: "mm" });
  assert.ok(withKey);
  for (const field of [withKey.detail, withKey.fix, unreadable.detail, unreadable.fix]) {
    assert.ok(!String(field).includes(FAKE_KEY), "advice 不含 key 的任何字符");
    assert.ok(!String(field).includes("api_key"), "advice 不含文件里的其他内容");
  }
});

test("minimaxPurityAdvice: 缺省读取（真文件）——三项齐 null；超过 1 MiB 按'读不了'", () => {
  const root = mkdtempSync(join(tmpdir(), "wao-minimax-purity-"));
  try {
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    const offYaml = "skills:\n  external:\n    sources:\n"
      + "      user-cc: { enabled: false }\n      user-codex: { enabled: false }\n      user-agents: { enabled: false }\n";
    writeFileSync(join(dataDir, "config.yaml"), offYaml, "utf8");
    assert.equal(minimaxPurityAdvice({ env: { MINIMAX_DATA_DIR: dataDir } }, { agentId: "mm" }), null, "真文件三项齐 → 纯净");
    // 超过 1 MiB：不解析，按读不了（状态文本里没有"缺："）。
    writeFileSync(join(dataDir, "config.yaml"), "# pad " + "a".repeat(1_100_000) + "\n" + offYaml, "utf8");
    const big = minimaxPurityAdvice({ env: { MINIMAX_DATA_DIR: dataDir } }, { agentId: "mm" });
    assert.ok(big, "超大文件按未停用处理 → 建议");
    assert.match(big.detail, /读不了/, "超大文件不解析");
    assert.ok(!big.detail.includes("缺："), "不给出解析结论（内容没读）");
    // 文件不存在 → 读不了路径。
    rmSync(join(dataDir, "config.yaml"));
    const absent = minimaxPurityAdvice({ env: { MINIMAX_DATA_DIR: dataDir } }, { agentId: "mm" });
    assert.ok(absent && /读不了/.test(absent.detail), "文件不存在=读不了路径");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── kimiWebPurityAdvice / isDefaultKimiHome ──────────────────────────────────

test("kimiWebPurityAdvice: 没声明出建议（detail 带 worker id、写明后果与修法）", () => {
  const home = mkdtempSync(join(tmpdir(), "wao-kimi-purity-"));
  try {
    const undeclared = kimiWebPurityAdvice({ tokenEnv: "K" }, { homeDir: home, agentId: "kim" });
    assert.ok(undeclared);
    assert.match(undeclared.detail, /没声明 kimiHome/);
    assert.match(undeclared.detail, /kimi-web worker kim/, "detail 带 worker id");
    assert.match(undeclared.detail, /个人技能/, "写明后果");
    assert.match(undeclared.fix, /kimiHome/);
    assert.match(undeclared.fix, /私有主目录/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("kimiWebPurityAdvice: 指回默认与私有的完整判定", () => {
  const home = mkdtempSync(join(tmpdir(), "wao-kimi-purity-2-"));
  try {
    const defaultHome = join(home, ".kimi-code");
    const pointed = kimiWebPurityAdvice({ kimiHome: defaultHome }, { homeDir: home, agentId: "kim" });
    assert.ok(pointed, "指回默认给建议");
    assert.match(pointed.detail, /指回使用者默认主目录/, "写明指回默认（而非没声明）");
    // win32 大小写不同的同径也算指回默认；非 win32 平台跳过该子断言。
    if (process.platform === "win32") {
      const caseVariant = join(home, ".KIMI-CODE");
      assert.equal(isDefaultKimiHome(caseVariant, home), true, "win32 大小写不敏感");
      assert.ok(kimiWebPurityAdvice({ kimiHome: caseVariant }, { homeDir: home }), "大小写变体同判");
    }
    // 私有主目录 → 纯净。
    const priv = kimiWebPurityAdvice({ kimiHome: join(home, "kimi-private") }, { homeDir: home, agentId: "kim" });
    assert.equal(priv, null, "私有主目录不出建议");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ── factory 接线：workerPurityAdviceFor ─────────────────────────────────────

test("workerPurityAdviceFor: 实现能力的后端给建议；没实现/未知后端/能力抛错一律 null", () => {
  // 实现能力（kimi-web / minimax-code 经 backendFor 构造真后端）。
  const kimi = workerPurityAdviceFor({ backend: "kimi-web" }, { homeDir: join(tmpdir(), "wao-wp-home"), agentId: "kim" });
  assert.ok(kimi && kimi.detail, "kimi-web 车道给建议");
  const minimax = workerPurityAdviceFor(
    { backend: "minimax-code", env: {} },
    { readFileFn: () => "skills:\n  external:\n    sources:\n      user-cc: { enabled: true }\n", agentId: "mm" },
  );
  assert.ok(minimax && minimax.detail, "minimax-code 车道给建议");
  // 没实现该能力的后端。
  assert.equal(workerPurityAdviceFor({ backend: "claude-code" }, {}), null, "claude-code 无纯净能力 → null");
  // 未知后端。
  assert.equal(workerPurityAdviceFor({ backend: "no-such-backend" }, {}), null);
  // 能力实现抛错 → null（factory 的守卫；readFileFn 抛错穿透到这层）。
  const throwing = workerPurityAdviceFor(
    { backend: "minimax-code", env: { MINIMAX_DATA_DIR: "D:/x" } },
    { readFileFn: () => { throw new Error("boom"); } },
  );
  assert.equal(throwing, null, "能力抛错一律 null（共享层不因体检崩）");
});

// ── 复核修：父链收紧与直接子键（宁可多提示，不假绿灯）─────────────────────────

test("minimaxUserSkillSourcesNotOff: 无顶层 skills: 的 external:/sources: 链不算已关", () => {
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("api_key: x\n"
      + "external:\n"
      + "  sources:\n"
      + "    user-cc: { enabled: false }\n"
      + "    user-codex: { enabled: false }\n"
      + "    user-agents: { enabled: false }\n"),
    ["user-cc", "user-codex", "user-agents"],
    "顶层 external/sources（前面没有 skills:）→ 三项全没设",
  );
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("skills: []\n"
      + "external:\n"
      + "  sources:\n"
      + "    user-cc: { enabled: false }\n"
      + "    user-codex: { enabled: false }\n"
      + "    user-agents: { enabled: false }\n"),
    ["user-cc", "user-codex", "user-agents"],
    "skills: [] 不开块 → 顶层 external 接不上 → 没设",
  );
});

test("minimaxUserSkillSourcesNotOff: 三项只认 sources 的直接子键；flow enabled 只认顶层键", () => {
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("skills:\n  external:\n    sources:\n"
      + "      x:\n"
      + "        user-cc: { enabled: false }\n"
      + "        user-codex: { enabled: false }\n"
      + "        user-agents: { enabled: false }\n"),
    ["user-cc", "user-codex", "user-agents"],
    "三项嵌在兄弟键下（非直接子键）→ 全没设",
  );
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("skills:\n  external:\n    sources:\n"
      + "      user-cc: { enabled: false }\n"
      + "      meta:\n"
      + "        user-cc: { enabled: true }\n"
      + "      user-codex: { enabled: false }\n"
      + "      user-agents: { enabled: false }\n"),
    [],
    "同名项以第一个直接子键层为准（更深的不算）",
  );
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff('skills:\n  external:\n    sources:\n      user-cc: { meta: { enabled: false }, enabled: true }\n'),
    ["user-cc", "user-codex", "user-agents"],
    "flow 顶层 enabled=true 是结论（嵌套在别的键里的 enabled 不算）",
  );
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff('skills:\n  external:\n    sources:\n      user-cc: { x-enabled: false }\n'),
    ["user-cc", "user-codex", "user-agents"],
    "x-enabled 不是 enabled",
  );
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("skills:\n  external:\n    sources:\n      user-cc:\n        meta:\n          enabled: false\n"),
    ["user-cc", "user-codex", "user-agents"],
    "分行 enabled 在更深后代层不算（只认直接子键层）",
  );
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("skills:\n  external:\n    sources:\n"
      + "      user-cc:\n"
      + "        path: a\n"
      + "        enabled: false\n"
      + "      user-codex: { enabled: false }\n"
      + "      user-agents: { enabled: false }\n"),
    [],
    "直接子键层的 enabled（前面有兄弟键）照样认",
  );
});

// ── 复核修：冒号后必须空白或行尾；块标量正文不是键；父链守卫 ────────────────────

test("minimaxUserSkillSourcesNotOff: 冒号后必须空白或行尾（不做去空格兼容）", () => {
  // 分行写法里 enabled:false（冒号后无空白）不是键值对。
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("skills:\n  external:\n    sources:\n      user-cc:\n        enabled:false\n"),
    ["user-cc", "user-codex", "user-agents"],
  );
  // flow 内 enabled:false（冒号后无空白）→ 该映射认不出 → 按没设。
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("skills:\n  external:\n    sources:\n      user-cc: {enabled:false}\n"),
    ["user-cc", "user-codex", "user-agents"],
  );
  // 外层键 user-cc:{ … }（冒号后无空白）不是键值行 → 按没设。
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("skills:\n  external:\n    sources:\n      user-cc:{ enabled: false }\n"),
    ["user-cc", "user-codex", "user-agents"],
  );
});

test("minimaxUserSkillSourcesNotOff: 块标量（note: | 及指示符变体）的缩进正文是字符串不是键", () => {
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("skills:\n  external:\n    sources:\n"
      + "      note: |\n"
      + "        user-cc: { enabled: false }\n"
      + "        user-codex: { enabled: false }\n"
      + "        user-agents: { enabled: false }\n"),
    ["user-cc", "user-codex", "user-agents"],
    "note: | 正文里的三项不算",
  );
  // 指示符变体（>-）：正文只有 user-cc 一行，块外的两项照常判定。
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("skills:\n  external:\n    sources:\n"
      + "      note: >-\n"
      + "        user-cc: { enabled: false }\n"
      + "      user-codex: { enabled: false }\n"
      + "      user-agents: { enabled: false }\n"),
    ["user-cc"],
    "正文行被跳过、块外项照常判定",
  );
});

test("minimaxUserSkillSourcesNotOff: 守卫——skills 必须顶层；external 必须非空父级", () => {
  // skills 嵌在 plugins: 下 → 不是顶层环 → 整条链不成立。
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("plugins:\n"
      + "  skills:\n"
      + "    external:\n"
      + "      sources:\n"
      + "        user-cc: { enabled: false }\n"
      + "        user-codex: { enabled: false }\n"
      + "        user-agents: { enabled: false }\n"),
    ["user-cc", "user-codex", "user-agents"],
  );
  // 顶层只有 sources:（external 缺席）→ 链不成立。
  assert.deepEqual(
    minimaxUserSkillSourcesNotOff("sources:\n"
      + "  user-cc: { enabled: false }\n"
      + "  user-codex: { enabled: false }\n"
      + "  user-agents: { enabled: false }\n"),
    ["user-cc", "user-codex", "user-agents"],
  );
});
