// test/application/laneProfile.test.js
//
// 0087：车道画像（schemaVersion 2）模块钉——校验、旧格式兼容、preflight 投影
// 与聚合器/MCP 边界的可证伪面：
//   - 校验：硬事实形状规则正例+反例（车道级未知键、各长度界、顶层
//     schemaVersion/traits）；旧格式旧键（ratings/ratedAgainst/scale/costTierScale）
//     读到不报错、不生效、每类一条可删观察；
//   - 投影：行序=lanes.json 声明序、caveats 全部投影、null 原样、每行带暂停说明/
//     上下文窗口/能否看图、invalid 车道省略并回传 id、读失败返回 null；
//   - preflight：worker 上下文 lanes=null、lanes 独立结算（null 不改 complete、
//     不合格子 schema 置 null 不连累其余各节）、投影形状过 LEAD_PREFLIGHT_OUTPUT、
//     只有 lead_preflight 的出参 schema 含画像键。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  validateTraitEntry,
  projectLaneProfiles,
  LANE_DETAIL_POINTER,
  PROJECTION_ROWS_CAP,
  CAVEATS_CAP,
  CAVEAT_MAX_CHARS,
  COST_MAX_CHARS,
  QUOTA_POOL_MAX_CHARS,
  QUOTA_POOL_NOTE,
  PROJECTION_NOTICES_CAP,
} from "../../src/application/laneProfile.js";
import { loadLanesConfig } from "../../src/dispatchResolution.js";
import {
  readLaneTraits,
  makeLaneFactsHandle,
} from "../../src/registry.js";
import { aggregateLeadPreflight } from "../../src/application/leadPreflight.js";

function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

// ── 夹具 ─────────────────────────────────────────────────────────────────────

function validEntry(over = {}) {
  return {
    cost: "按量计费",
    caveats: [],
    contextWindow: { tokens: 1000000, source: "official（测试）" },
    multimodal: { image: true, video: false, source: "official" },
    ...over,
  };
}

function validDoc(traits, over = {}) {
  return {
    schemaVersion: 2,
    traits,
    ...over,
  };
}

const laneDoc = (lanesArr, opts = {}) => ({
  ok: opts.ok ?? true,
  sha256: "sha256" in opts ? opts.sha256 : "a".repeat(64),
  lanes: lanesArr,
  issues: opts.issues ?? [],
});
const LANE_A = { id: "la", backend: "zcode", model: { id: "m1" }, reasoning: { effort: "max" } };
const LANE_B = { id: "lb", backend: "codex", model: { id: "m2", providerID: "p2" }, reasoning: { effort: null } };

/** 经校验器归一的 entry（投影的输入形态与生产一致）。 */
function validated(entry) {
  const v = validateTraitEntry("x", entry);
  assert.equal(v.ok, true, `夹具必须合法：${JSON.stringify(v.fields ?? [])}`);
  return v.entry;
}

// ── 校验 ─────────────────────────────────────────────────────────────────────

test("validateTraitEntry：硬事实归一通过；costTier 残留不生效（退役观察在文件读取层按文件给一条）", () => {
  const v = validateTraitEntry("x", validEntry({ costTier: 1 }));
  assert.equal(v.ok, true);
  assert.equal("costTier" in v.entry, false, "归一条目不带退役键");
  assert.deepEqual(v.observations, [], "条目级校验不再按车道给成本档观察");
  const plain = validateTraitEntry("x", validEntry());
  assert.equal(plain.ok, true);
  assert.deepEqual(plain.observations, []);
});

test("348 旧格式画像：ratings/ratedAgainst/scale/costTierScale 照常读、车道不失效、每类一条退役观察", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lp-old-"));
  try {
    const p = join(dir, "t.json");
    const oldE = validEntry({ costTier: 2 });
    oldE.ratings = { research: { stars: 5, basis: "measured", n: 9, evidence: "旧证据" } };
    oldE.ratedAgainst = { backend: "zcode", modelId: "m1", providerID: null, effort: "max" };
    const oldE2 = validEntry();
    oldE2.ratings = { review: { stars: 4, basis: "owner" } };
    oldE2.ratedAgainst = null;
    writeFileSync(p, JSON.stringify({
      schemaVersion: 2,
      scale: { "5": "最强", "4": "强", "3": "堪用", "2": "弱", "1": "不适合" },
      costTierScale: "成本档说明",
      traits: { a: oldE, b: oldE2, c: validEntry() },
    }), "utf8");
    const r = readLaneTraits(p);
    assert.equal(r.state, "ok", "旧格式不报错");
    assert.deepEqual(r.invalidIds, [], "旧键不把车道判成无效");
    assert.deepEqual(r.issues, [], "旧键不产出 issue");
    assert.equal("scale" in r, false, "读取结果不再携带 scale");
    assert.equal("costTierScale" in r, false, "读取结果不再携带 costTierScale");
    for (const id of ["a", "b", "c"]) {
      assert.ok(r.traits[id], `车道 ${id} 照常投影`);
      for (const key of ["ratings", "ratedAgainst", "costTier"]) {
        assert.equal(key in r.traits[id], false, `${id} 归一结果不带退役键 ${key}`);
      }
    }
    assert.equal(r.traits.a.cost, "按量计费", "硬事实照常归一");
    // 每类一条，不按车道刷屏（a、b 两条带旧键也只有四条 + costTier 一条）。
    assert.equal(r.observations.filter((o) => /costTier(?!Scale)/.test(o) && o.includes("已退役")).length, 1, "costTier 一条");
    assert.equal(r.observations.filter((o) => o.includes("ratings") && o.includes("已退役")).length, 1, "ratings 一条");
    assert.equal(r.observations.filter((o) => o.includes("ratedAgainst") && o.includes("已退役")).length, 1, "ratedAgainst 一条");
    assert.equal(r.observations.filter((o) => o.includes("scale") && !o.includes("costTierScale") && o.includes("已退役")).length, 1, "scale 一条");
    assert.equal(r.observations.filter((o) => o.includes("costTierScale") && o.includes("已退役")).length, 1, "costTierScale 一条");
    assert.ok(r.observations.filter((o) => o.includes("已退役")).every((o) => o.includes("可删除")), "每条都说明可删除");
    for (const obs of r.observations.filter((o) => /costTier(?!Scale)|ratings|ratedAgainst/.test(o))) {
      assert.equal(/车道 [abc] 画像/.test(obs), false, `不按车道刷屏：${obs}`);
    }
    // 旧格式的车道照常进投影（行在场、行内无旧键）。
    const lanes = [
      { id: "a", backend: "zcode", model: { id: "m1" }, reasoning: { effort: "max" } },
      { id: "b", backend: "codex", model: { id: "m2" }, reasoning: { effort: "high" } },
      { id: "c", backend: "codex", model: { id: "m3" }, reasoning: { effort: "high" } },
    ];
    const proj = projectLaneProfiles({ lanesDoc: laneDoc(lanes), traitsResult: r });
    assert.deepEqual(proj.rows.map((row) => row.id), ["a", "b", "c"], "旧格式车道照常投影");
    for (const row of proj.rows) {
      assert.equal("ratings" in row, false, "投影行不带 ratings");
      assert.equal("ratedAgainst" in row, false, "投影行不带 ratedAgainst");
    }
  } finally { cleanupDir(dir); }
});

test("348 旧格式画像坏形状：ratings/ratedAgainst 为 null/数字/字符串/残缺对象 → 照常读、车道不失效、只给退役观察", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lp-old-bad-"));
  try {
    const p = join(dir, "t.json");
    const shapes = [
      { ratings: null, ratedAgainst: 42 },
      { ratings: 7, ratedAgainst: "bad" },
      { ratings: "bad", ratedAgainst: null },
      { ratings: { review: { stars: null } }, ratedAgainst: { backend: 7 } },
      { ratings: { review: {} }, ratedAgainst: {} },
      { ratings: [], ratedAgainst: [1, 2] },
    ];
    const traits = {};
    shapes.forEach((over, i) => { traits[`bad${i}`] = validEntry(over); });
    writeFileSync(p, JSON.stringify(validDoc(traits)), "utf8");
    const r = readLaneTraits(p);
    assert.equal(r.state, "ok", "坏形状旧键不报错");
    assert.deepEqual(r.invalidIds, [], "旧键坏形状不把车道判成无效");
    assert.deepEqual(r.issues, [], "旧键坏形状不产出 issue");
    for (const id of Object.keys(traits)) {
      assert.ok(r.traits[id], `车道 ${id} 照常读`);
      for (const key of ["ratings", "ratedAgainst"]) {
        assert.equal(key in r.traits[id], false, `${id} 归一结果不带退役键 ${key}`);
      }
    }
    assert.equal(r.observations.filter((o) => o.includes("ratings") && o.includes("已退役")).length, 1, "ratings 恰一条");
    assert.equal(r.observations.filter((o) => o.includes("ratedAgainst") && o.includes("已退役")).length, 1, "ratedAgainst 恰一条");
    assert.ok(r.observations.every((o) => o.includes("已退役") && o.includes("可删除")), "只给可删退役观察");
    const lanes = Object.keys(traits).map((id, i) => ({
      id, backend: "codex", model: { id: `m${i}` }, reasoning: { effort: "high" },
    }));
    const proj = projectLaneProfiles({ lanesDoc: laneDoc(lanes), traitsResult: r });
    assert.deepEqual(proj.rows.map((row) => row.id), Object.keys(traits), "所有车道照常投影");
  } finally { cleanupDir(dir); }
});

test("validateTraitEntry：车道级未知键即 invalid", () => {
  const v = validateTraitEntry("x", validEntry({ suggestedUses: ["旧字段"] }));
  assert.equal(v.ok, false, "旧 v1 字段 suggestedUses 已退役");
});

test("validateTraitEntry：长度界——cost/caveats；positioning 不是车道级键", () => {
  assert.equal(validateTraitEntry("x", validEntry({ positioning: "测试定位" })).ok, false,
    "一句定位已并入 cost 与 caveats——出现即未知键");
  assert.equal(validateTraitEntry("x", validEntry({ cost: null })).ok, true, "cost null 合法");
  assert.equal(validateTraitEntry("x", validEntry({ cost: "字".repeat(COST_MAX_CHARS) })).ok, true);
  assert.equal(validateTraitEntry("x", validEntry({ cost: "字".repeat(COST_MAX_CHARS + 1) })).ok, false);
  const caveatsOf = (n) => Array.from({ length: n }, (_, i) => `c${i}`);
  assert.equal(validateTraitEntry("x", validEntry({ caveats: caveatsOf(CAVEATS_CAP) })).ok, true);
  assert.equal(validateTraitEntry("x", validEntry({ caveats: caveatsOf(CAVEATS_CAP + 1) })).ok, false, "caveats 至多 CAVEATS_CAP 条");
  assert.equal(validateTraitEntry("x", validEntry({ caveats: ["字".repeat(CAVEAT_MAX_CHARS)] })).ok, true);
  assert.equal(validateTraitEntry("x", validEntry({ caveats: ["字".repeat(CAVEAT_MAX_CHARS + 1)] })).ok, false, "单条注意事项超长");
  assert.equal(validateTraitEntry("x", validEntry({ caveats: [] })).ok, true);
});

// 159 批：手写 reviewPending 撤。画像里再出现该键按现有"未知键 → 该车道
// invalid"处理，不另做兼容。
test("159 validateTraitEntry：reviewPending 键已退役——出现即未知键，该车道 invalid", () => {
  const v = validateTraitEntry("x", validEntry({ reviewPending: "harness 升级，待重测" }));
  assert.equal(v.ok, false, "reviewPending 键出现即 invalid（不另做兼容）");
  assert.ok(v.fields.some((f) => f.includes("未知键 reviewPending")),
    `fields 点名未知键（实际 ${JSON.stringify(v.fields)}）`);
});

// 153 批：quotaPool（额度池名）——可选；给了就必须是 1–40 字字符串，否则按
// 现有规则整条画像 invalid（与 cost 同级，不像 costTier/peak 只降级自身）。
test("153 validateTraitEntry：quotaPool 可选；非字符串/空串/41 字 → 整条画像 invalid；40 字合法并原样归一", () => {
  assert.equal(validateTraitEntry("x", validEntry({})).ok, true, "没给 quotaPool 合法");
  assert.equal("quotaPool" in validateTraitEntry("x", validEntry({})).entry, false, "没给 → 归一后无该键");
  for (const bad of [42, "", "字".repeat(QUOTA_POOL_MAX_CHARS + 1), null, ["池"]]) {
    const v = validateTraitEntry("x", validEntry({ quotaPool: bad }));
    assert.equal(v.ok, false, `quotaPool=${JSON.stringify(bad)} 整条画像 invalid`);
    assert.ok(v.fields.includes("quotaPool"), `fields 点名 quotaPool（实际 ${JSON.stringify(v.fields)}）`);
  }
  const ok40 = validateTraitEntry("x", validEntry({ quotaPool: "字".repeat(QUOTA_POOL_MAX_CHARS) }));
  assert.equal(ok40.ok, true, "40 字合法");
  assert.equal(ok40.entry.quotaPool, "字".repeat(QUOTA_POOL_MAX_CHARS), "原样归一保留");
});

test("readLaneTraits：schemaVersion/traits 顶层三态", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lp-top-"));
  try {
    const p = join(dir, "t.json");
    writeFileSync(p, JSON.stringify(validDoc({ a: validEntry() })), "utf8");
    const ok = readLaneTraits(p);
    assert.equal(ok.state, "ok");
    assert.ok(ok.traits.a);
    assert.equal(ok.invalidIds.length, 0);
    assert.equal("scale" in ok, false, "读取结果不含 scale");
    assert.equal("costTierScale" in ok, false, "读取结果不含 costTierScale");
    assert.deepEqual(ok.observations, [], "新格式零观察");

    writeFileSync(p, JSON.stringify(validDoc({ a: validEntry() }, { schemaVersion: 1 })), "utf8");
    assert.equal(readLaneTraits(p).state, "invalid", "schemaVersion 1");

    writeFileSync(p, JSON.stringify({ schemaVersion: 2, traits: [] }), "utf8");
    assert.equal(readLaneTraits(p).state, "invalid", "traits 非对象");

    writeFileSync(p, "{ not json", "utf8");
    assert.equal(readLaneTraits(p).state, "unreadable");

    // 单车道形状错误：文件级 ok、该车道降级 + issue + invalidIds。
    writeFileSync(p, JSON.stringify(validDoc({ a: validEntry(), b: { ...validEntry(), cost: 42 } })), "utf8");
    const mixed = readLaneTraits(p);
    assert.equal(mixed.state, "ok");
    assert.ok(mixed.traits.a);
    assert.deepEqual(mixed.invalidIds, ["b"]);
    assert.ok(mixed.issues.some((s) => s.includes("车道 b 画像形状错误")));
  } finally { cleanupDir(dir); }
});

// TD-318（二）：JSON.parse 的 V8 报错自带源文本片段——画像原文不得随 issues
// 进 wao lanes 输出（registry 文件同一问题）。
test("readLaneTraits：坏 JSON——unreadable 态的 issue 只有固定文案，不带源文本", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lp-badjson-"));
  try {
    const p = join(dir, "t.json");
    writeFileSync(p, '{"traits": {"LEAK_SENTINEL_TRAITS": undefined}}', "utf8");
    const r = readLaneTraits(p);
    assert.equal(r.state, "unreadable", "坏 JSON 与文件不可读同一态");
    const joined = r.issues.join("\n");
    assert.ok(!joined.includes("LEAK_SENTINEL_TRAITS"), `issue 不带源文本哨兵（实际：${joined}）`);
    assert.match(r.issues[0], /lane-traits\.json不是合法的 JSON/, "固定文案（文件名标签，无 V8 原文）");
  } finally { cleanupDir(dir); }
});

// ── 投影 ─────────────────────────────────────────────────────────────────────

test("projectLaneProfiles：行序=lanes.json 声明序；只含有画像的车道", () => {
  const traits = { la: validEntry(), lb: validEntry() };
  const proj = projectLaneProfiles({
    lanesDoc: laneDoc([LANE_B, LANE_A]),
    traitsResult: { state: "ok", path: "t.json", sha256: "b".repeat(64), traits, invalidIds: [], issues: [] },
  });
  assert.deepEqual(proj.rows.map((r) => r.id), ["lb", "la"], "行序=声明序（B 先声明）");
});

test("projectLaneProfiles：caveats 全部投影；cost null 原样保留；旧评分/成本档不进投影", () => {
  const entry = validEntry({
    cost: null,
    caveats: ["一", "二", "三", "四"],
  });
  const proj = projectLaneProfiles({
    lanesDoc: laneDoc([LANE_A]),
    traitsResult: { state: "ok", path: "t.json", sha256: "b".repeat(64), traits: { la: entry }, invalidIds: [], issues: [] },
  });
  const row = proj.rows[0];
  assert.deepEqual(row.caveats, ["一", "二", "三", "四"], "caveats 全部投影，不截条数");
  assert.equal(row.cost, null, "cost null 原样");
  assert.equal("ratings" in row, false, "评分退出投影");
  assert.equal("ratingsState" in row, false, "ratingsState 退出投影");
  assert.equal("reviewReasons" in row, false, "reviewReasons 退出投影");
  assert.equal("costTier" in row, false, "costTier 退出投影");
  assert.equal("scale" in proj, false, "scale 退出投影");
  assert.equal("dimensionLabels" in proj, false, "dimensionLabels 退出投影");
  assert.equal("costTierScale" in proj, false, "costTierScale 退出投影");
  assert.equal("ownerRules" in proj, false, "ownerRules 退出投影");
});

test("projectLaneProfiles：每行带推断族系（决定 0090），由车道表的 backend 与 modelId 推断", () => {
  const traitsResult = {
    state: "ok", path: "t.json", sha256: "b".repeat(64),
    traits: { la: validEntry(), lb: validEntry(), lc: validEntry(), ld: validEntry() },
    invalidIds: [], issues: [],
  };
  const proj = projectLaneProfiles({
    lanesDoc: laneDoc([
      LANE_A,
      LANE_B,
      { id: "lc", backend: "codex", model: { id: "gpt-6.1-sol" }, reasoning: { effort: "high" } },
      { id: "ld", backend: "zcode", model: { id: "bigmodel-api/GLM-5.3" }, reasoning: { effort: "max" } },
    ]),
    traitsResult,
  });
  assert.deepEqual(proj.rows.map((r) => r.family), ["未知族系", "GPT", "GPT", "GLM"],
    "认不出的型号按 backend 兜底（codex→GPT，与写了 gpt 型号的同族）；zcode 不兜底（多 provider 宿主），认不出即未知");
});

test("projectLaneProfiles：每行带暂停说明、上下文窗口与能否看图/看视频", () => {
  const traitsResult = {
    state: "ok", path: "t.json", sha256: "b".repeat(64),
    traits: {
      la: validEntry({ contextWindow: { tokens: 262144, source: "owner" }, multimodal: { image: false, video: true, source: "official" } }),
      lb: validEntry(),
    },
    invalidIds: [], issues: [],
  };
  // 暂停原话住私有注册表 lanePolicy——经句柄进投影（personal 形状与
  // personalFromDoc 产物同形：条目只带合法值；坏形状在提取处剥掉，钉在
  // laneTraits 的私有层用例里）。
  const handle = makeLaneFactsHandle(laneDoc([LANE_A, LANE_B]), {
    laneTraits: traitsResult,
    personal: { lanePolicy: { la: { dispatchHold: "调试中，暂勿派发" } }, issues: [], infos: [] },
  });
  const proj = projectLaneProfiles({ handle });
  const [a, b] = proj.rows;
  assert.equal(a.dispatchHold, "调试中，暂勿派发", "暂停说明原话照录");
  assert.equal(a.contextWindowTokens, 262144);
  assert.equal(a.imageInput, false);
  assert.equal(a.videoInput, true, "videoInput 紧挨 imageInput 投影（0089：原生理解视频与先抽帧是两回事）");
  assert.equal(b.dispatchHold, null, "没说明的车道投影为 null");
  assert.equal(b.contextWindowTokens, 1000000);
  assert.equal(b.imageInput, true);
  assert.equal(b.videoInput, false);

  const noHold = projectLaneProfiles({ lanesDoc: laneDoc([LANE_A]), traitsResult });
  assert.equal(noHold.rows[0].dispatchHold, null, "缝里没有注册表概念 → null（不显示成有暂停）");
});

// 153 批：额度池名随行投影——给了原样带出，没给 null（不造默认值）。
test("153 projectLaneProfiles：行带 quotaPool；没给为 null；注入超长值截到上限（修正一）", () => {
  const traitsResult = (traits) => ({
    state: "ok", path: "t.json", sha256: "b".repeat(64),
    traits, invalidIds: [], issues: [],
  });
  const withPool = projectLaneProfiles({
    lanesDoc: laneDoc([LANE_A, LANE_B]),
    traitsResult: traitsResult({ la: validEntry({ quotaPool: "GLM Coding Plan" }), lb: validEntry() }),
  });
  assert.equal(withPool.rows[0].quotaPool, "GLM Coding Plan", "给了原样投影");
  assert.equal(withPool.rows[1].quotaPool, null, "没给为 null");
  const viaValidator = validateTraitEntry("x", validEntry({ quotaPool: "池" }));
  assert.equal(viaValidator.ok, true);
  const proj2 = projectLaneProfiles({
    lanesDoc: laneDoc([LANE_A]),
    traitsResult: traitsResult({ la: viaValidator.entry }),
  });
  assert.equal(proj2.rows[0].quotaPool, "池", "经校验器归一的条目同样投影");
  // 修正一（deepseek-flash 会审 Q3）：quotaPool 与其他字符串一样过一次 clip——
  // 生产路径先过校验不会超长，注入型调用（测试）也能构造超长投影，必须截到上限。
  const longPool = "字".repeat(QUOTA_POOL_MAX_CHARS + 10);
  const clipped = projectLaneProfiles({
    lanesDoc: laneDoc([LANE_A]),
    traitsResult: traitsResult({ la: validEntry({ quotaPool: longPool }) }),
  });
  assert.equal(clipped.rows[0].quotaPool.length, QUOTA_POOL_MAX_CHARS, "截后总长=上限");
  assert.ok(clipped.rows[0].quotaPool.endsWith("…"), "超长截成 … 结尾");
});

test("projectLaneProfiles：行键闭集（硬事实）；旧评分/成本档/证据不进投影", () => {
  const entry = validEntry();
  const proj = projectLaneProfiles({
    lanesDoc: laneDoc([LANE_A]),
    traitsResult: { state: "ok", path: "t.json", sha256: "b".repeat(64), traits: { la: entry }, invalidIds: [], issues: [] },
  });
  assert.ok(!JSON.stringify(proj.rows[0]).includes("ratings"), "评分不进投影");
  // 行键闭集（153 批起行带 quotaPool；347 批起旧选车道材料退出）。
  assert.deepEqual(
    Object.keys(proj.rows[0]).sort(),
    ["caveats", "contextWindowTokens", "cost", "dispatchHold", "family", "id", "imageInput", "quotaPool", "videoInput"],
  );
});

test("projectLaneProfiles：invalid 车道省略该行并回传 id；读失败返回 null", () => {
  const proj = projectLaneProfiles({
    lanesDoc: laneDoc([LANE_A, LANE_B]),
    traitsResult: {
      state: "ok", path: "t.json", sha256: "b".repeat(64),
      traits: { la: validEntry() }, invalidIds: ["lb", "ghost"],
      issues: ["车道 lb 画像形状错误（cost）", "车道 ghost 画像形状错误（cost）"],
    },
  });
  assert.deepEqual(proj.rows.map((r) => r.id), ["la"]);
  assert.deepEqual(proj.omittedLaneIds, ["lb"], "车道表里的 invalid 车道回传 id（表外孤儿不回传）");

  assert.equal(projectLaneProfiles({
    lanesDoc: laneDoc([LANE_A]),
    traitsResult: { state: "unreadable", path: "t.json", sha256: null, traits: {}, invalidIds: [], issues: [] },
  }), null, "画像文件不可读 → null");
  assert.equal(projectLaneProfiles({
    lanesDoc: laneDoc([LANE_A]),
    traitsResult: { state: "invalid", path: "t.json", sha256: "b".repeat(64), traits: {}, invalidIds: [], issues: [] },
  }), null, "画像文件顶层不合法 → null");
  assert.equal(projectLaneProfiles({
    lanesDoc: laneDoc([], { ok: false, issues: ["结构坏"] }),
    traitsResult: { state: "ok", path: "t.json", sha256: "b".repeat(64), traits: { la: validEntry() }, invalidIds: [], issues: [] },
  }), null, "车道表结构非法 → null");
  assert.equal(projectLaneProfiles({
    lanesDoc: laneDoc([], { sha256: null }),
    traitsResult: { state: "ok", path: "t.json", sha256: "b".repeat(64), traits: { la: validEntry() }, invalidIds: [], issues: [] },
  }), null, "车道表文件缺失（sha256=null）→ null");
});

test("projectLaneProfiles：行数至多 PROJECTION_ROWS_CAP；不排序不加推荐字段", () => {
  const many = Array.from({ length: PROJECTION_ROWS_CAP + 5 }, (_, i) => ({
    id: `lane${i}`, backend: "zcode", model: { id: `m${i}` }, reasoning: { effort: null },
  }));
  const traits = Object.fromEntries(many.map((l) => [l.id, validEntry()]));
  const proj = projectLaneProfiles({
    lanesDoc: laneDoc(many),
    traitsResult: { state: "ok", path: "t.json", sha256: "b".repeat(64), traits, invalidIds: [], issues: [] },
  });
  assert.equal(proj.rows.length, PROJECTION_ROWS_CAP, "行数封顶");
  assert.deepEqual(proj.rows.map((r) => r.id).slice(0, 3), ["lane0", "lane1", "lane2"], "声明序不排序");
  assert.ok(!("recommended" in proj) && !("score" in proj), "无推荐字段");
});

// ── preflight 聚合器 ─────────────────────────────────────────────────────────

const noWorkers = async () => ({ agents: [], issues: [], issuesTruncated: false });
const noRuns = async () => ({ runs: [], matchedCount: 0, unresolvedCount: 0 });
const binding = { bound: true, source: "call_target", root: "/A", gitHead: "a".repeat(40), dirty: false };
const goodProjection = () => projectLaneProfiles({
  lanesDoc: laneDoc([LANE_A]),
  traitsResult: {
    state: "ok", path: "t.json", sha256: "b".repeat(64),
    traits: { la: validEntry() }, invalidIds: [], issues: [],
  },
});

test("preflight：worker 上下文 → lanes=null + 观察一句；不进 checkStatus", async () => {
  const result = await aggregateLeadPreflight({
    workspaceBinding: binding,
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: noWorkers,
    listRunsFn: noRuns,
    workerContextFn: () => ({ reason: "env-marker", detail: "fixture" }),
    laneProfilesFn: goodProjection,
  });
  assert.equal(result.lanes, null, "worker 上下文不投影画像（quotaPoolNote 随 lanes 一起缺席）");
  assert.ok(result.observations.some((o) => /not shown in a worker context/.test(o)));
  assert.ok(!("lanes" in result.checkStatus), "lanes 不进 checkStatus");
  assert.equal(result.complete, true, "lanes 不影响 complete");
});

test("preflight：lanes 独立结算——投影 null/抛错各记一条观察；不改变 complete", async () => {
  const base = {
    workspaceBinding: binding,
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: noWorkers,
    listRunsFn: noRuns,
    workerContextFn: () => null,
  };
  const withLanes = await aggregateLeadPreflight({ ...base, laneProfilesFn: goodProjection });
  assert.equal(withLanes.complete, true);
  assert.ok(withLanes.lanes != null, "非 worker 上下文投影在场");
  assert.deepEqual(withLanes.lanes.rows.map((r) => r.id), ["la"]);
  // 222 批：带画像时 lanes 子对象带固定说明 quotaPoolNote（SSOT 同句）。
  assert.equal(withLanes.lanes.quotaPoolNote, QUOTA_POOL_NOTE, "共用额度固定说明在场");

  const nullLanes = await aggregateLeadPreflight({ ...base, laneProfilesFn: async () => null });
  assert.equal(nullLanes.lanes, null);
  assert.ok(nullLanes.observations.some((o) => /lane profiles could not be read — use wao lanes/.test(o)));
  assert.equal(nullLanes.complete, true, "lanes=null 不改变 complete");

  const throwing = await aggregateLeadPreflight({ ...base, laneProfilesFn: async () => { throw new Error("boom"); } });
  assert.equal(throwing.lanes, null);
  assert.ok(throwing.observations.some((o) => /lane profiles could not be read/.test(o)));
  assert.equal(throwing.complete, true);

  // 被省略的非法车道各记一条观察。
  const omitting = await aggregateLeadPreflight({
    ...base,
    laneProfilesFn: async () => ({ ...goodProjection(), rows: [], omittedLaneIds: ["lb"] }),
  });
  assert.equal(omitting.lanes.rows.length, 0);
  assert.ok(omitting.observations.some((o) => /lane lb profile is invalid/.test(o)));
});

// ── MCP 边界 ─────────────────────────────────────────────────────────────────

async function buildServerClient({ dir, registryPath, overrides = {} }) {
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = createWaoMcpServer({
    registryPath,
    runDir: join(dir, "runs"),
    workspaceRoot: dir,
    ...overrides,
  });
  const client = new Client({ name: "wao-laneprofile-test", version: "0.0.1" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { server, client };
}

function makeRegistry(dir) {
  const registryPath = join(dir, "agents.json");
  writeFileSync(
    registryPath,
    JSON.stringify({ agents: { coder_low: { backend: "claude-code", cwd: dir } } }),
    "utf8",
  );
  return registryPath;
}

test("MCP lead_preflight：投影不合子 schema → lanes 置 null + 观察，其余各节照常", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lp-mcp-bad-"));
  try {
    const badProjection = () => ({
      rows: [{ id: "la", height: 170 }],
      omittedLaneIds: [],
    });
    const { server, client } = await buildServerClient({
      dir,
      registryPath: makeRegistry(dir),
      overrides: { laneProfilesFn: badProjection, workerContextFn: () => null },
    });
    try {
      const res = await client.callTool({ name: "lead_preflight", arguments: {} });
      assert.ok(!res.isError, "不合格投影绝不连累整个 preflight");
      const parsed = res.structuredContent;
      assert.equal(parsed.lanes, null, "不合子 schema 的投影被置 null");
      assert.ok(parsed.observations.some((o) => /failed output validation — use wao lanes/.test(o)));
      assert.notEqual(parsed.workspace, null, "workspace 节照常");
      assert.notEqual(parsed.workers, null, "workers 节照常");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

test("MCP lead_preflight：合法投影过整份出参 schema（形状即 LEAD_PREFLIGHT_OUTPUT）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lp-mcp-ok-"));
  try {
    const { server, client } = await buildServerClient({
      dir,
      registryPath: makeRegistry(dir),
      overrides: { laneProfilesFn: goodProjection, workerContextFn: () => null },
    });
    try {
      const res = await client.callTool({ name: "lead_preflight", arguments: {} });
      assert.ok(!res.isError, "出参已通过 LEAD_PREFLIGHT_OUTPUT.parse（此处无错即合规）");
      const lanes = res.structuredContent.lanes;
      assert.ok(lanes != null, "投影在场");
      assert.deepEqual(Object.keys(lanes).sort(), ["detail", "quotaPoolNote", "rows"], "lanes 只含行、固定说明与指针");
      const row = lanes.rows[0];
      assert.equal(lanes.detail, LANE_DETAIL_POINTER, "208 批：顶层 detail 指针指向完整画像出口");
      // 222 批：共用额度固定说明（同一 SSOT 常量；上限也取常量长度——同句入 schema）。
      assert.equal(lanes.quotaPoolNote, QUOTA_POOL_NOTE, "lanes 子对象带共用额度固定说明");
      // 瘦身（默认值不写）：caveatCount 不带键；dispatchHold 移出预检行（名单
      // workers[] 已带）；评分/成本档退出视图。
      assert.deepEqual(Object.keys(row).sort(),
        ["contextWindowTokens", "family", "id", "imageInput", "quotaPool", "videoInput"]);
      assert.equal("ratings" in row, false, "评分退出预检行");
      assert.equal("ratingsState" in row, false, "ratingsState 退出预检行");
      assert.equal("reviewReasons" in row, false, "reviewReasons 退出预检行");
      assert.equal("costTier" in row, false, "costTier 退出预检行");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

test("MCP 面：不再有工具出参 schema 含已删除的评分/成本档投影键", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lp-mcp-only-"));
  try {
    const { server, client } = await buildServerClient({ dir, registryPath: makeRegistry(dir) });
    try {
      const { tools } = await client.listTools();
      const offenders = [];
      for (const t of tools) {
        const schemaText = JSON.stringify(t.outputSchema ?? {});
        if (/ratingsState|dimensionLabels|costTierScale|ownerRules|laneFacts|laneRules|\"ratings\"/.test(schemaText)) offenders.push(t.name);
      }
      assert.deepEqual(offenders, [], "已删除的评分/成本档/规则/事实投影键不出现在任何工具出参 schema");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

test("画像字段上限只在 laneProfile.js 定义一次；改值要有意改这里（0088 修订条）", () => {
  assert.deepEqual(
    { CAVEATS_CAP, CAVEAT_MAX_CHARS, COST_MAX_CHARS, QUOTA_POOL_MAX_CHARS, PROJECTION_ROWS_CAP },
    { CAVEATS_CAP: 6, CAVEAT_MAX_CHARS: 120, COST_MAX_CHARS: 200, QUOTA_POOL_MAX_CHARS: 40, PROJECTION_ROWS_CAP: 16 },
  );
  assert.notEqual(CAVEAT_MAX_CHARS, QUOTA_POOL_MAX_CHARS);
});

// ── 275/348：costTier / ownerRules / 旧刻度键（解析保留观察）──────────────

test("275 costTier 出画像：条目里的残留按文件给一条可删观察（车道照常合法）", () => {
  // 残留 costTier：画像条目不再读它——合法与否都不连累车道（costTier 键从归一
  // 条目消失），文件读取层按文件恰给一条已退役观察（与 ratings/ratedAgainst 同口径）。
  const dir = mkdtempSync(join(tmpdir(), "wao-lp-costtier-"));
  try {
    const p = join(dir, "t.json");
    for (const val of [0.5, 1, 2.5, 5, null, 0, 0.25, 5.5, "1"]) {
      const v = validateTraitEntry("sol", validEntry({ costTier: val }));
      assert.equal(v.ok, true, `costTier=${val} 残留不许让整条车道 invalid`);
      assert.equal("costTier" in v.entry, false, `costTier=${val} 归一条目不再携带该键`);
      assert.deepEqual(v.observations, [], "条目级校验不产成本档观察");
      writeFileSync(p, JSON.stringify(validDoc({
        a: validEntry({ costTier: val }),
        b: validEntry({ costTier: 2 }),
        c: validEntry(),
      })), "utf8");
      const r = readLaneTraits(p);
      assert.equal(r.state, "ok");
      for (const id of ["a", "b", "c"]) assert.ok(r.traits[id], `costTier=${val} 残留不连累车道 ${id}`);
      assert.equal(r.observations.filter((o) => /costTier(?!Scale)/.test(o) && o.includes("已退役")).length, 1,
        `costTier=${val} 按文件恰一条观察`);
      assert.ok(r.observations.some((o) => o === "画像条目里还有 costTier——该键已退役，可删除，这里不再读"));
      assert.ok(!r.observations.some((o) => o.includes("车道 a 画像：costTier")), "不按车道刷屏");
    }
    // 缺省 costTier：零观察（新文件形状——本就没有这个键）。
    writeFileSync(p, JSON.stringify(validDoc({ a: validEntry() })), "utf8");
    const r = readLaneTraits(p);
    assert.deepEqual(r.observations, []);
    const plain = validateTraitEntry("x", validEntry());
    assert.equal("costTier" in plain.entry, false);
    assert.deepEqual(plain.observations, []);
  } finally { cleanupDir(dir); }
});

test("275/348 顶层旧键：ownerRules/scale/costTierScale 残留只给可删观察，不连累文件", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lp-0097-top-"));
  try {
    const p = join(dir, "t.json");
    const write = (over) => writeFileSync(p, JSON.stringify(validDoc({ a: validEntry() }, over)), "utf8");
    // 新格式：零观察、结果不带已退役顶层键。
    write({});
    let r = readLaneTraits(p);
    assert.equal(r.state, "ok");
    for (const key of ["ownerRules", "scale", "costTierScale"]) assert.equal(key in r, false, `读取结果不带 ${key}`);
    assert.deepEqual(r.observations, [], "新格式零观察");
    // 残留 ownerRules（用户没搬完的旧文件）：照常可用，只给可删观察——不读值，
    // 也不因坏形状连累文件。
    for (const rules of [["规则一", "规则二"], 42, [""], ["a\u0007b"]]) {
      write({ ownerRules: rules });
      r = readLaneTraits(p);
      assert.equal(r.state, "ok", `ownerRules=${JSON.stringify(rules).slice(0, 30)} 残留不连累文件`);
      assert.equal("ownerRules" in r, false, "画像文件的 ownerRules 不再被读取");
      assert.equal(r.observations.length, 1, "恰一条观察");
      assert.match(r.observations[0], /顶层 ownerRules 还在画像文件里/);
      assert.match(r.observations[0], /已退役，可删除/);
    }
    // 旧刻度键（无论形状好坏）只给可删观察，不报形状错。
    for (const scale of [{ "5": "a", "4": "a", "3": "a", "2": "a", "1": "a", "6": "a" }, null, 42]) {
      write({ scale, costTierScale: { bad: true } });
      r = readLaneTraits(p);
      assert.equal(r.state, "ok", "旧刻度键不连累文件");
      assert.equal("scale" in r, false, "scale 不再读出");
      assert.equal("costTierScale" in r, false, "costTierScale 不再读出");
      assert.equal(r.observations.filter((o) => o.includes("scale") && !o.includes("costTierScale") && o.includes("已退役")).length, 1, "scale 恰一条观察");
      assert.equal(r.observations.filter((o) => o.includes("costTierScale") && o.includes("已退役")).length, 1, "costTierScale 恰一条观察");
    }
    // 车道级 costTier 残留：按文件一条可删观察，归一条目不再携带该键。
    const e = validEntry();
    e.costTier = 0;
    writeFileSync(p, JSON.stringify(validDoc({ a: e })), "utf8");
    r = readLaneTraits(p);
    assert.ok(r.traits.a, "costTier 残留车道照常存在");
    assert.equal("costTier" in r.traits.a, false);
    assert.equal(r.observations.filter((o) => /costTier(?!Scale)/.test(o) && o.includes("已退役")).length, 1, "costTier 一条");
    assert.ok(r.observations.some((o) => o === "画像条目里还有 costTier——该键已退役，可删除，这里不再读"));
    assert.ok(!r.observations.some((o) => o.startsWith("车道 a 画像：costTier")), "不按车道刷屏");
  } finally { cleanupDir(dir); }
});

test("347/348 投影：旧选车道材料退出；notices 有界", () => {
  const traits = {
    la: (() => {
      const e = validEntry();
      e.costTier = 1;
      return e;
    })(),
  };
  const traitsResult = {
    state: "ok", path: "t.json", sha256: "b".repeat(64),
    traits, invalidIds: [], issues: [],
    observations: ["旧观察一"],
  };
  const proj = projectLaneProfiles({ lanesDoc: laneDoc([LANE_A]), traitsResult });
  for (const key of ["costTierScale", "ownerRules", "scale", "dimensionLabels", "poolPeaks"]) {
    assert.equal(key in proj, false, `${key} 退出投影`);
  }
  assert.equal("ratings" in proj.rows[0], false, "ratings 退出投影行");
  assert.equal("costTier" in proj.rows[0], false, "costTier 退出投影行");
  assert.deepEqual(proj.notices, ["旧观察一"]);
  // notices 上限。
  const many = Array.from({ length: PROJECTION_NOTICES_CAP + 3 }, (_, i) => `观察${i}`);
  const projMany = projectLaneProfiles({
    lanesDoc: laneDoc([LANE_A]),
    traitsResult: { ...traitsResult, observations: many },
  });
  assert.equal(projMany.notices.length, PROJECTION_NOTICES_CAP);
});

test("347 preflight 聚合器：lanes 只带 rows/quotaPoolNote/detail；notices 各记一条观察", async () => {
  const projection = projectLaneProfiles({
    lanesDoc: laneDoc([LANE_A]),
    traitsResult: {
      state: "ok", path: "t.json", sha256: "b".repeat(64),
      traits: { la: validEntry() }, invalidIds: [], issues: [],
      observations: ["旧观察一"],
    },
  });
  const result = await aggregateLeadPreflight({
    workspaceBinding: binding,
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: noWorkers,
    listRunsFn: noRuns,
    workerContextFn: () => null,
    laneProfilesFn: async () => projection,
  });
  assert.deepEqual(Object.keys(result.lanes).sort(), ["detail", "quotaPoolNote", "rows"]);
  assert.equal("ownerRules" in result.lanes, false);
  assert.equal("costTierScale" in result.lanes, false);
  assert.ok(result.observations.some((o) => o.includes("lane profiles: 旧观察一")));
  assert.equal(result.complete, true, "观察不改 complete");
});

// 208 批（回执瘦身）：预检行只留选车道时点的关键事实——caveats/cost 原文移出
//（改带 caveatCount），细节出口是顶层 detail 指针指向的 wao lanes；旧选车道
//材料全部退出。
test("208 批 preflight lanes：行只带精简事实（caveatCount + detail 指针）；旧选车道材料退出", async () => {
  const entry = validEntry();
  entry.caveats = ["注意一", "注意二"];
  entry.cost = "按量计费（单价原文）";
  const projection = projectLaneProfiles({
    lanesDoc: laneDoc([LANE_A]),
    traitsResult: {
      state: "ok", path: "t.json", sha256: "b".repeat(64),
      traits: { la: entry }, invalidIds: [], issues: [],
    },
  });
  const result = await aggregateLeadPreflight({
    workspaceBinding: binding,
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: noWorkers,
    listRunsFn: noRuns,
    workerContextFn: () => null,
    laneProfilesFn: async () => projection,
  });
  assert.equal(result.lanes.detail, LANE_DETAIL_POINTER, "顶层 detail 指向完整画像出口");
  const row = result.lanes.rows[0];
  assert.deepEqual(Object.keys(row).sort(), [
    "caveatCount", "contextWindowTokens", "family", "id",
    "imageInput", "quotaPool", "videoInput",
  ], "预检行键集（没有 caveats/cost/dispatchHold/评分/成本档）");
  assert.equal("caveats" in row, false, "注意事项原文移出预检");
  assert.equal("cost" in row, false, "成本原文移出预检");
  assert.equal("dispatchHold" in row, false, "暂停说明移出预检行（名单 workers[] 已带）");
  assert.equal("ratings" in row, false, "评分移出预检行");
  assert.equal("ratingsState" in row, false, "ratingsState 移出预检行");
  assert.equal("reviewReasons" in row, false, "reviewReasons 移出预检行");
  assert.equal("costTier" in row, false, "costTier 移出预检行");
  assert.equal(row.caveatCount, 2, "条数如实（整数）");
  assert.ok(!JSON.stringify(result.lanes).includes("注意一"), "注意事项原文不出现在预检任何字段");
  assert.ok(!JSON.stringify(result.lanes).includes("单价原文"), "成本原文不出现在预检任何字段");
  assert.ok(!JSON.stringify(result.lanes).includes("ownerRules"), "ownerRules 不出现在预检任何字段");

  // 注意事项 0 条（常态）连 caveatCount 也不带（默认值不写）。
  const zeroProjection = projectLaneProfiles({
    lanesDoc: laneDoc([LANE_A]),
    traitsResult: {
      state: "ok", path: "t.json", sha256: "b".repeat(64),
      traits: { la: validEntry() }, invalidIds: [], issues: [],
    },
  });
  const zeroResult = await aggregateLeadPreflight({
    workspaceBinding: binding,
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: noWorkers,
    listRunsFn: noRuns,
    workerContextFn: () => null,
    laneProfilesFn: async () => zeroProjection,
  });
  assert.equal("caveatCount" in zeroResult.lanes.rows[0], false, "0 条不带键（默认值不写）");
  assert.ok(!JSON.stringify(zeroResult.lanes.rows[0]).includes("caveatCount"), "整行序列化无 caveatCount");
});

// ── 0097/275 真实数据：config/lane-traits.json 本身 ─────────────────────────

// 只钉形状，不钉 Owner 给的值：画像文件不再携带个人设定（ownerRules/costTier 在
// 私有注册表），Owner 改画像值不该红这里。
test("275 真实数据：校验与投影零 issue 零观察；个人设定三字段不在公开画像文件", () => {
  const r = readLaneTraits();
  assert.equal(r.state, "ok", "真实画像文件必须可读且顶层合法");
  assert.deepEqual(r.issues, [], "零 issue");
  assert.deepEqual(r.observations, [], "零降级观察（个人设定三字段不残留）");
  for (const key of ["ownerRules", "scale", "costTierScale"]) {
    assert.equal(key in r, false, `${key} 已退役，不在画像读取结果里`);
  }
  const lanesDoc = loadLanesConfig();
  for (const lane of lanesDoc.lanes) {
    const entry = r.traits[lane.id];
    assert.ok(entry, `${lane.id} 在画像里`);
  }
  const proj = projectLaneProfiles({ lanesDoc, traitsResult: r });
  assert.ok(proj != null, "真实投影非 null");
  assert.deepEqual(proj.notices, [], "真实投影零 notices");
});

test("真实画像：videoInput 为 true 的车道是 kimi、kimi-flash 与 minimax（0089：其余车道要先抽帧截图）", () => {
  const r = readLaneTraits();
  assert.equal(r.state, "ok");
  const proj = projectLaneProfiles({ lanesDoc: loadLanesConfig(), traitsResult: r });
  assert.ok(proj, "真实画像可投影");
  const videoTrue = proj.rows.filter((x) => x.videoInput === true).map((x) => x.id);
  // kimi：官方文档（输入支持图片、视频）；kimi-flash：Kimi 博客 2026-12-22（K3.2 Flash 原生支持图片与视频输入）；minimax：mcode 0.8.7 自带模型配置（MiniMax-M4
  // 输入支持 text/image/video，source=package）。其余车道 videoInput 均为 false。
  assert.deepEqual(videoTrue, ["kimi", "kimi-flash", "minimax"], "原生理解视频的车道是 kimi、kimi-flash 与 minimax");
  assert.ok(proj.rows.length > 2, "其余车道在列（它们的 videoInput 均为 false）");
});
