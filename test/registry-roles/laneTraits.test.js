// test/registry-roles/laneTraits.test.js
//
// 0046 §1/⑤ + 0087：车道画像元数据守卫。
//   ① 结构（schemaVersion 2）：config/lane-traits.json 可解析，traits 键 ⊆
//      lanes.json 车道键（不要求全覆盖——新车道可暂无画像）；顶层五档刻度；
//      车道级键闭集；七格评分闭集与各 basis 的 n/evidence 规则；ratedAgainst
//      与评分状态的相容；cost/caveats/定位的长度界；contextWindow/multimodal/
//      effortNote/concurrencyNote 沿用 v1 规则。不钉具体数据值，不钉中文句子。
//   ② 隔离铁律（0087 §5 守卫边）——双钉形态：
//      字体引用白名单（仅 src/registry.js——句柄合成的画像读取/校验唯一归宿）
//      + 导入边守卫（laneProfile 只准被 lanesView、leadPreflight、laneFactsLine 与
//      laneRules 引用、lanesView 只准被 commands/lanes.js 引用、lanes.js 只准被
//      commands/wao.js 引用、leadPreflight 只准被 src/mcp/server.js 引用——派发/
//      门禁/命令面的间接引入即红，白名单字面钉抓不住的这一跳由导入边钉住，
//      会审 P1）。反例经夹具输入完成（绝不往 src/ 写临时文件——manifest 分组并行会
//      互相干扰），会审 P1。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { CAVEATS_CAP, CAVEAT_MAX_CHARS, COST_MAX_CHARS, QUOTA_POOL_MAX_CHARS, OWNER_RULES_CAP, OWNER_RULE_MAX_CHARS, OWNER_RULES_TOTAL_MAX_CHARS } from "../../src/application/laneProfile.js";

const ROOT = resolve(import.meta.dirname, "../..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const toPosix = (p) => p.split("\\").join("/");

const doc = JSON.parse(read("config/lane-traits.json"));
const lanes = JSON.parse(read("config/lanes.json"));
const laneIds = new Set(lanes.lanes.map((l) => l.id));

const DIMENSIONS = ["research", "code", "review", "design", "longHorizon", "writing", "visual"];
// 公开画像允许的评分依据闭集（277 批起不含 owner——Owner 体感格是个人设定，
// 住在私有注册表 lanePolicy.ratings；生效格的全部来源闭集见 src/registry.js
// 的 RATING_BASES，句柄合成会把私有评分并成 owner 格）。
const BASES = ["measured", "official"];
// contextWindow / multimodal 的来源标注词。official=官方文档/官方渠道；owner=Owner 口述；
// wire=运行时事件流实测；package=随包资产（安装包自带的模型配置/README——不是官方文档，
// 也不是本机实测）。
const SOURCE_TOKENS = ["official", "未核实", "wire", "package"];
const LANE_KEYS = new Set([
  "ratings", "ratedAgainst", "cost",
  "quotaPool", // 153 批：额度池名（可选；同名车道共用一份额度）
  "caveats", "contextWindow", "multimodal", "concurrencyNote", "effortNote",
  "peak", // 152 批：服务商高峰时段（可选；北京时间、工作日、法定节假日不识别）
  // 159 批：reviewPending 撤（手写待复核标记退役）——键从闭集除名，再出现即未知键。
  // 275 批：costTier 一同除名——个人设定搬去私有注册表 lanePolicy，画像条目不再携带。
]);
const CELL_KEYS = new Set(["stars", "basis", "n", "note", "evidence", "score"]);

const isStr = (v, min, max) => typeof v === "string" && v.length >= min && v.length <= max;

test("0087 ①：lane-traits 结构——schemaVersion 2、键⊆车道键、七格闭集与各 basis 规则", () => {
  assert.equal(doc.schemaVersion, 2);
  // 顶层五档刻度：恰好 "5".."1" 五键、值非空字符串。
  assert.deepEqual(Object.keys(doc.scale).sort(), ["1", "2", "3", "4", "5"]);
  for (const k of ["5", "4", "3", "2", "1"]) {
    assert.ok(typeof doc.scale[k] === "string" && doc.scale[k].length > 0, `scale["${k}"] 非空字符串`);
  }
  const ids = Object.keys(doc.traits ?? {});
  assert.ok(ids.length >= 8, `应覆盖 ≥8 车道（实际 ${ids.length}）`);
  // 0097：顶层 costTierScale（说明串——刻度，不是个人设定，留在画像文件）。
  assert.ok(typeof doc.costTierScale === "string" && doc.costTierScale.length > 0, "costTierScale 非空字符串");
  // 275 批：ownerRules/costTier 出画像——公开文件不携带（住私有注册表；
  // 单独的守卫测试在下方）。
  for (const id of ids) {
    assert.ok(laneIds.has(id), `traits 键 ${id} 不是 lanes.json 车道键`);
    const t = doc.traits[id];
    assert.ok(t && typeof t === "object" && !Array.isArray(t), `${id} 必须是对象`);
    for (const k of Object.keys(t)) {
      assert.ok(LANE_KEYS.has(k), `${id} 车道级未知键 "${k}"`);
    }
    // ratings：恰好七个维度键。
    assert.deepEqual(
      Object.keys(t.ratings ?? {}).sort(),
      [...DIMENSIONS].sort(),
      `${id}.ratings 恰好七键`,
    );
    let anyRated = false;
    for (const d of DIMENSIONS) {
      const cell = t.ratings[d];
      assert.ok(cell && typeof cell === "object" && !Array.isArray(cell), `${id}.ratings.${d} 对象`);
      for (const k of Object.keys(cell)) {
        assert.ok(CELL_KEYS.has(k), `${id}.ratings.${d} 未知键 "${k}"`);
      }
      if (cell.stars === null && cell.basis === null) {
        assert.ok(!("n" in cell) && !("note" in cell) && !("evidence" in cell),
          `${id}.ratings.${d} 未评格不许带 n/note/evidence`);
        continue;
      }
      anyRated = true;
      assert.ok(Number.isInteger(cell.stars) && cell.stars >= 1 && cell.stars <= 5, `${id}.ratings.${d}.stars 1–5 整数`);
      assert.ok(BASES.includes(cell.basis), `${id}.ratings.${d}.basis 闭集`);
      assert.ok(cell.note === undefined || isStr(cell.note, 1, 300), `${id}.ratings.${d}.note 1–300`);
      assert.ok(cell.evidence === undefined || isStr(cell.evidence, 1, 200), `${id}.ratings.${d}.evidence 1–200`);
      if (cell.basis === "measured") {
        assert.ok(Number.isInteger(cell.n) && cell.n >= 1, `${id}.ratings.${d} measured 须带正整数 n`);
        assert.ok(typeof cell.evidence === "string", `${id}.ratings.${d} measured 须带 evidence`);
        // 0097：score 只许 measured 格；hits/total 整数、total≥1、0≤hits≤total，
        // label 1–16 字非空。
        if ("score" in cell) {
          const s = cell.score;
          assert.ok(s && typeof s === "object" && !Array.isArray(s), `${id}.ratings.${d}.score 对象`);
          assert.deepEqual(Object.keys(s).sort(), ["hits", "label", "total"], `${id}.ratings.${d}.score 恰好三键`);
          assert.ok(Number.isInteger(s.hits) && Number.isInteger(s.total), `${id}.ratings.${d}.score.hits/total 整数`);
          assert.ok(s.total >= 1 && s.hits >= 0 && s.hits <= s.total, `${id}.ratings.${d}.score total≥1、0≤hits≤total`);
          assert.ok(typeof s.label === "string" && s.label.length >= 1 && s.label.length <= 16,
            `${id}.ratings.${d}.score.label 1–16 字`);
        }
      } else if (cell.basis === "official") {
        assert.ok(!("n" in cell), `${id}.ratings.${d} official 不许带 n`);
        assert.ok(typeof cell.evidence === "string", `${id}.ratings.${d} official 须带 evidence`);
        assert.ok(!("score" in cell), `${id}.ratings.${d} score 只许 measured 格`);
      }
    }
    // ratedAgainst 与评分状态相容：有已评格必填四键，全未评必须 null。
    if (anyRated) {
      const ra = t.ratedAgainst;
      assert.ok(ra && typeof ra === "object" && !Array.isArray(ra), `${id}.ratedAgainst 必填`);
      assert.deepEqual(Object.keys(ra).sort(), ["backend", "effort", "modelId", "providerID"], `${id}.ratedAgainst 恰好四键`);
      assert.ok(isStr(ra.backend, 1, Infinity), `${id}.ratedAgainst.backend 非空字符串`);
      assert.ok(isStr(ra.modelId, 1, Infinity), `${id}.ratedAgainst.modelId 非空字符串`);
      for (const k of ["providerID", "effort"]) {
        assert.ok(ra[k] === null || typeof ra[k] === "string", `${id}.ratedAgainst.${k} 字符串或 null`);
      }
    } else {
      assert.equal(t.ratedAgainst, null, `${id} 全未评时 ratedAgainst 必须显式为 null`);
    }
    assert.ok(t.cost === null || t.cost === undefined || isStr(t.cost, 1, COST_MAX_CHARS), `${id}.cost 1–${COST_MAX_CHARS} 或 null`);
    // 153 批：quotaPool 可选，给了必须 1–40 字符串（上限 SSOT 同一常量）。
    assert.ok(t.quotaPool === undefined || isStr(t.quotaPool, 1, QUOTA_POOL_MAX_CHARS), `${id}.quotaPool 1–${QUOTA_POOL_MAX_CHARS} 或缺席`);
    assert.ok(Array.isArray(t.caveats) && t.caveats.length <= CAVEATS_CAP
      && t.caveats.every((c) => isStr(c, 1, CAVEAT_MAX_CHARS)), `${id}.caveats 0–${CAVEATS_CAP} 条、各 1–${CAVEAT_MAX_CHARS}`);
    // v1 沿用规则。
    assert.ok(Number.isInteger(t.contextWindow?.tokens) && t.contextWindow?.tokens > 0, `${id}.contextWindow.tokens 正整数`);
    assert.ok(SOURCE_TOKENS.some((k) => (t.contextWindow?.source ?? "").includes(k)), `${id}.contextWindow.source 须含来源标注`);
    for (const k of ["image", "video"]) {
      assert.equal(typeof t.multimodal?.[k], "boolean", `${id}.multimodal.${k} 布尔`);
    }
    assert.ok(SOURCE_TOKENS.some((k) => (t.multimodal?.source ?? "").includes(k)), `${id}.multimodal.source 须含来源标注`);
    for (const k of ["effortNote", "concurrencyNote"]) {
      assert.ok(t[k] === undefined || typeof t[k] === "string", `${id}.${k} 可选字符串`);
    }
  }
  // 决定 0074 沿用：并发实测记录在场必须写明实测日期。
  for (const id of ids) {
    const note = doc.traits[id].concurrencyNote;
    if (note === undefined) continue;
    assert.match(note, /measured \d{4}-\d{2}-\d{2}/, `${id}.concurrencyNote 须写明实测日期`);
  }
});

// readLaneTraits 把写得不合格式的车道整条剔除、只记 issue，别处不会变红。
test("283 守卫：在役 config/lane-traits.json 经 readLaneTraits 读取 state ok、invalidIds 与 issues 为空", () => {
  const traits = readLaneTraits();
  assert.equal(traits.state, "ok", `读取状态是 ${traits.state}，issues: ${JSON.stringify(traits.issues)}`);
  assert.deepEqual(traits.invalidIds, [], `被静默剔除的车道 ${JSON.stringify(traits.invalidIds)}，issues: ${JSON.stringify(traits.issues)}`);
  assert.deepEqual(traits.issues, [], `形状校验 issues: ${JSON.stringify(traits.issues)}`);
});

// ── 0087：隔离守卫（纯函数化——walk 逻辑可被夹具反例复用）──────────────────────

/** 收集 (repo 相对 posix 路径, 文件内容) 清单：真实 src/ 或合成夹具树。 */
function collectSourceFiles(dir, rootPrefix) {
  const files = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (/\.(js|mjs|cjs)$/.test(name)) {
        files.push({ path: toPosix(p.slice(rootPrefix.length + 1)), content: readFileSync(p, "utf8") });
      }
    }
  };
  walk(dir);
  return files;
}

/** 字面引用扫描（纯函数）：files 中含画像文件名字面量且不在白名单者 = 违规。 */
export function literalOffenders(files) {
  // 画像文件的读取与形状校验归 core 的句柄合成器（src/registry.js）；application
  // 投影层（laneProfile.js）只转出/投影，不读盘。
  const WHITELIST = new Set(["src/registry.js"]);
  return files
    .filter((f) => f.content.includes("lane-traits") && !WHITELIST.has(f.path))
    .map((f) => f.path);
}

/** 导入边扫描（纯函数）：解析相对 import 边，违规引用目标 = 违规。
 *  允许边（0087 §5；0097 修订；156 批再修；229 批 per-tool 拆分追新面；344 批
 *  lanePlan 追两面）：laneProfile ← lanesView/leadPreflight/laneFactsLine/laneRules；
 *  laneFactsLine ← commands/run.js、mcp/server.js、mcp/tools/run_dispatch.js、
 *  application/consultService.js（会审每席一行车道事实）；laneRules（156 批：
 *  laneRules 字段单一构造）← commands/run.js、mcp/server.js、
 *  mcp/tools/run_dispatch.js、mcp/tools/shared.js（LANE_RULES_OUTPUT 回执 schema）、
 *  application/consultService.js；lanesView ← commands/lanes.js、
 *  application/lanePlan.js（344 批：routeLaneRows 与预检路径的视图自备都归
 *  lanePlan.js）；lanePlan（344 批：派工路线的共用
 *  计算）← commands/lanes.js、application/leadPreflight.js；lanes ←
 *  commands/wao.js；leadPreflight ← mcp/server.js、mcp/tools/lead_preflight.js、
 *  mcp/tools/shared.js（聚合器这一跳同守——第 229 批起 MCP 面拆到 tools/，
 *  server.js 处理函数与拆出的 schema 文件是同一"adapter 面"的边）。 */
export function importEdgeOffenders(files) {
  const ALLOWED_IMPORTERS = {
    "src/application/laneProfile.js": new Set(["src/application/lanesView.js", "src/application/leadPreflight.js", "src/application/laneFactsLine.js", "src/application/laneRules.js"]),
    "src/application/laneFactsLine.js": new Set(["src/commands/run.js", "src/mcp/server.js", "src/mcp/tools/run_dispatch.js", "src/application/consultService.js"]),
    "src/application/laneRules.js": new Set(["src/commands/run.js", "src/mcp/server.js", "src/mcp/tools/run_dispatch.js", "src/mcp/tools/shared.js", "src/application/consultService.js"]),
    "src/application/lanesView.js": new Set(["src/commands/lanes.js", "src/application/lanePlan.js"]),
    // 346 批：routeCheck（派发时按路线核对）经 lanePlan 取路线结果；路线数学只用
    // routeLaneRows 的 id/族系/暂停/高峰/额度，不读评分与成本档。
    "src/application/lanePlan.js": new Set(["src/commands/lanes.js", "src/application/leadPreflight.js", "src/application/routeCheck.js"]),
    "src/commands/lanes.js": new Set(["src/commands/wao.js"]),
    "src/application/leadPreflight.js": new Set(["src/mcp/server.js", "src/mcp/tools/lead_preflight.js", "src/mcp/tools/shared.js"]),
  };
  const byPath = new Map(files.map((f) => [f.path, f]));
  const resolveImport = (fromPath, spec) => {
    if (!spec.startsWith(".")) return null; // 裸说明符（node:/包名）不指向仓内
    const base = fromPath.split("/").slice(0, -1).join("/");
    const stack = (base ? base.split("/") : []);
    for (const part of spec.split("/")) {
      if (part === "." || part === "") continue;
      if (part === "..") stack.pop();
      else stack.push(part);
    }
    let target = stack.join("/");
    for (const suffix of ["", ".js", ".mjs", ".cjs"]) {
      const cand = target + suffix;
      if (byPath.has(cand)) return cand;
    }
    return null; // 指向不存在的文件（如夹具外的模块）——非本守卫标的
  };
  const offenders = [];
  for (const f of files) {
    const re = /(?:import|export)\s[^;]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g;
    let m;
    while ((m = re.exec(f.content)) !== null) {
      const spec = m[1] ?? m[2];
      const target = resolveImport(f.path, spec);
      if (target && ALLOWED_IMPORTERS[target] && !ALLOWED_IMPORTERS[target].has(f.path)) {
        offenders.push(`${f.path} → ${target}`);
      }
    }
  }
  return offenders;
}

// ── 第 160 批：原始两块视图（rawBlocks）的导入边白名单 ───────────────────────────
//
// readRegistry 句柄给三种视图：规范化生效 / 未规范化生效 / 原始两块。原始视图只许
// schema 校验（registry validate）、doctor 的退役覆盖诊断、一次性迁移脚本
// 取——别的读取面拿原始两块就会重新长出"自己合并"的分支。
const RAW_BLOCKS_WHITELIST = new Set([
  "src/registry.js", // 定义处（合成器自己组装句柄）
  "src/commands/registry.js", // registry validate：两块形状/归属校验
  "src/commands/doctor.js", // 退役覆盖 INFO + 块级配置错误 WARN
  "src/application/onboarding.js", // 原样保留两块写新格式（读原文 + 受护栏写盘）
  "src/dispatchResolution.js", // 车道表读取（config/lanes.json，不是 agent 注册表）
  "scripts/migration/registry-lane-overrides.mjs", // 一次性迁移（读原文 → 规划 → 受护栏写盘）
  "scripts/canonical-test.mjs", // 读的是测试干扰登记册（不是 agent 注册表）
  "scripts/reliability/componentDrills.mjs", // 只读自己生成的临时夹具注册表（_fixture_* 自包含条目）
  "scripts/run-component-check.mjs", // 取 certification.fixtures 块（自包含夹具声明）
]);

/**
 * 原始读取越界扫描（纯函数）。第 160 批：守卫不只认 rawBlocks(——原始读取的常见
 * 写法是"自己解析注册表文件再读 .agents/.certification"，那种读法会绕开合成器、
 * 看不到 laneOverrides 里的启用车道。
 *
 * 覆盖到（静态、逐行）：
 *   - rawBlocks( 调用；
 *   - 同一行里 JSON.parse / safeJsonParse 与"注册表文件"同时出现（registry /
 *     agents.json / REGISTRY_PATH 字样）；
 *   - readFile(Sync)(...agents.json...) 或实参含 registryPath 的读取。
 * 覆盖不到（如实声明）：跨行拼路径、先读文件再交给别的变量解析、第三方库读取。
 * 这些只能靠代码评审——本批已把生产读取面收敛到 readRegistry/registryFromDoc
 * （白名单见交付报告）。
 */
const RAW_READ_PATTERNS = [
  /rawBlocks\s*\(/,
  /(?:JSON\.parse|safeJsonParse)\s*\([^\n]*(?:registryPath|REGISTRY|agents\.json|lanes\.json)/i,
  /readFile(?:Sync)?\s*\([^\n)]*(?:registryPath|REGISTRY_PATH|agents\.json)/i,
];

/** @returns {string[]} 违规文件路径 */
export function rawBlocksOffenders(files) {
  return files
    .filter((f) => {
      if (RAW_BLOCKS_WHITELIST.has(f.path)) return false;
      return f.content.split(/\r?\n/).some((line) => RAW_READ_PATTERNS.some((re) => re.test(line)));
    })
    .map((f) => f.path);
}

test("160 原始视图白名单：rawBlocks 只在合成器/校验/诊断/迁移对拍出现（src + scripts）", () => {
  const files = [
    ...collectSourceFiles(join(ROOT, "src"), ROOT),
    ...collectSourceFiles(join(ROOT, "scripts"), ROOT),
  ];
  assert.deepEqual(rawBlocksOffenders(files), [],
    "原始两块视图只准白名单文件取——其余读取面必须走生效条目视图（test/registry-roles/laneTraits.test.js 的导入边钉）");
  // 反例（夹具合成清单——不触 src/）：越界引用必红。
  const offenders = rawBlocksOffenders([
    { path: "src/runManager.js", content: "const blocks = handle.rawBlocks();" },
    { path: "src/commands/registry.js", content: "handle.rawBlocks()" },
  ]);
  assert.deepEqual(offenders, ["src/runManager.js"]);
});
test("0087 隔离钉①：字面引用白名单外零命中（src/ 真实树）", () => {
  const offenders = literalOffenders(collectSourceFiles(join(ROOT, "src"), ROOT));
  assert.deepEqual(offenders, [],
    "src/ 中画像文件名字面引用只准出现在 src/application/laneProfile.js（加载器唯一归宿）");
});

test("0087 隔离钉②：导入边守卫（真实树）——laneProfile/lanesView/lanes/leadPreflight 只准被既定面引用", () => {
  const offenders = importEdgeOffenders(collectSourceFiles(join(ROOT, "src"), ROOT));
  assert.deepEqual(offenders, [],
    "laneProfile←lanesView+leadPreflight、lanesView←lanes.js、lanes←wao.js、leadPreflight←server.js 之外的导入边违规（防派发/门禁/MCP 间接引入画像）");
});

test("0087 隔离钉反例（夹具合成清单——不触 src/）：白名单外字面/违规导入边必红", () => {
  const fixtures = [
    // 合法边全套（真实守卫边的合成镜像）——必须零误报。
    { path: "src/registry.js", content: "const p = 'config/lane-traits.json';" },
    // 投影层（唯一归宿已迁到 core；这里只转出/投影，不读盘）。
    { path: "src/application/laneProfile.js", content: "export { readLaneTraits } from '../registry.js';" },
    { path: "src/application/lanesView.js", content: "import { readLaneTraits } from './laneProfile.js';" },
    { path: "src/application/leadPreflight.js", content: "import { projectLaneProfiles } from './laneProfile.js';" },
    { path: "src/application/laneFactsLine.js", content: "import { readLaneTraits } from './laneProfile.js';" },
    // 156 批：laneRules（laneRules 字段单一构造）引用 laneProfile；三个出口引用它；
    // consultService 引用 laneFactsLine（每席一行车道事实）。
    { path: "src/application/laneRules.js", content: "import { projectLaneProfiles } from './laneProfile.js';" },
    { path: "src/commands/run.js", content: "import { laneFactsLine } from '../application/laneFactsLine.js';\nimport { buildLaneRules } from '../application/laneRules.js';" },
    { path: "src/mcp/server.js", content: "import { aggregateLeadPreflight } from '../application/leadPreflight.js';\nimport { laneFactsLine } from '../application/laneFactsLine.js';\nimport { buildLaneRules } from '../application/laneRules.js';" },
    // 229 批：MCP 面拆到 src/mcp/tools/（同一 adapter 面的合法边，镜像追新）。
    { path: "src/mcp/tools/lead_preflight.js", content: "import { aggregateLeadPreflight } from '../../application/leadPreflight.js';" },
    { path: "src/mcp/tools/run_dispatch.js", content: "import { laneFactsLine } from '../../application/laneFactsLine.js';\nimport { degradedLaneRules } from '../../application/laneRules.js';" },
    { path: "src/mcp/tools/shared.js", content: "import { OWNER_RULES_CAP } from '../../application/leadPreflight.js';\nimport { RULES_HINT } from '../../application/laneRules.js';" },
    { path: "src/application/consultService.js", content: "import { laneFactsLine } from './laneFactsLine.js';\nimport { buildLaneRules } from './laneRules.js';" },
    { path: "src/commands/lanes.js", content: "import { computeLanePlan } from '../application/lanePlan.js';\nimport { buildLanesView } from '../application/lanesView.js';" },
    // 344 批：lanePlan（派工路线的共用计算）被命令层与预检聚合器引用；它自己取
    // lanesView 的 routeLaneRows/buildLanesView（合法边全套的合成镜像）。
    { path: "src/application/lanePlan.js", content: "import { routeLaneRows, buildLanesView } from './lanesView.js';" },
    { path: "src/application/leadPreflight.js", content: "import { preflightLanePlan } from './lanePlan.js';" },
    { path: "src/commands/wao.js", content: "import { lanesCommand } from './lanes.js';" },
    // 反例 1：白名单外文件出现画像文件名字面量。
    { path: "src/runManager.js", content: "// reads config/lane-traits.json\nexport const x = 1;" },
    // 反例 2：派发解析面引用画像加载模块（无字面量——字面钉抓不住，导入边钉必须红）。
    { path: "src/dispatchResolution.js", content: "import { readLaneTraits } from './application/laneProfile.js';" },
    // 反例 3：应用服务（非 server）引用 preflight 聚合器——聚合器这一跳同守。
    { path: "src/application/runDispatch.js", content: "import { aggregateLeadPreflight } from './leadPreflight.js';" },
    // 反例 4（0097）：laneFactsLine 被白名单外的面引用（门禁等——156 批起
    // consultService 是合法引用方，反例换别的面）。
    { path: "src/application/runStop.js", content: "import { laneFactsLine } from './laneFactsLine.js';" },
    // 反例 5（156 批）：laneRules 构造被白名单外的面引用（出口自己拼装就是违规）。
    { path: "src/commands/consult.js", content: "import { buildLaneRules } from '../application/laneRules.js';" },
  ];
  const lit = literalOffenders(fixtures);
  assert.ok(lit.includes("src/runManager.js"), "白名单外字面引用被抓");
  assert.equal(lit.filter((p) => p !== "src/runManager.js").length, 0, "白名单内字面引用不误报");
  const edges = importEdgeOffenders(fixtures);
  assert.ok(edges.includes("src/dispatchResolution.js → src/application/laneProfile.js"), "派发路径间接引入被抓");
  assert.ok(edges.includes("src/application/runDispatch.js → src/application/leadPreflight.js"), "聚合器被 server 之外引用被抓");
  assert.ok(edges.includes("src/application/runStop.js → src/application/laneFactsLine.js"), "laneFactsLine 被白名单外面引用被抓");
  assert.ok(edges.includes("src/commands/consult.js → src/application/laneRules.js"), "laneRules 被白名单外面引用被抓（出口不得自己拼装）");
  assert.equal(edges.length, 4, "合法边（含 156 批 laneRules 三出口边）零误报");
});

// ── 第 275 批：个人设定住私有注册表（ownerRules / lanePolicy） ─────────────────

import { registryFromDoc, validateRegistryBlocks, validOwnerRules, readLaneTraits, validUse, USE_MAX_CHARS, makeLaneFactsHandle } from "../../src/registry.js";
import { lanesDocFromRaw } from "../../src/dispatchResolution.js";
import { buildLaneRules, RULES_EMPTY_HINT, RULES_UNAVAILABLE_REASON } from "../../src/application/laneRules.js";

test("275 守卫：仓库两个公开文件不含 ownerRules / costTier / dispatchHold（个人设定只在私有注册表）", () => {
  const traits = JSON.parse(read("config/lane-traits.json"));
  const lanesTable = JSON.parse(read("config/lanes.json"));
  assert.equal("ownerRules" in traits, false, "lane-traits.json 顶层无 ownerRules");
  for (const [id, entry] of Object.entries(traits.traits ?? {})) {
    assert.equal("costTier" in entry, false, `lane-traits.json traits.${id} 无 costTier`);
    // 277 批：Owner 体感格也是个人设定——公开画像不再携带（只认 measured/official）。
    for (const [dim, cell] of Object.entries(entry.ratings ?? {})) {
      assert.notEqual(cell?.basis, "owner", `lane-traits.json traits.${id}.ratings.${dim} 无 owner 格`);
    }
  }
  for (const lane of lanesTable.lanes ?? []) {
    assert.equal("dispatchHold" in lane, false, `lanes.json lane ${lane.id} 无 dispatchHold`);
  }
});

// 私有层两键的形状纪律（夹具自造，不读真实 config/agents.json）。
const PERSONAL_LANES = lanesDocFromRaw(JSON.stringify({
  schema: 2,
  lanes: [
    { id: "sol", backend: "codex", model: { id: "m1" }, reasoning: { effort: "high" }, aliases: {}, certification: { profile: "strict" } },
  ],
}), { path: "fixture/lanes.json" });
const EMPTY_TRAITS = { state: "ok", path: null, sha256: "cd".repeat(32), scale: { "5": "a", "4": "b", "3": "c", "2": "d", "1": "e" }, costTierScale: null, ownerRules: [], traits: {}, invalidIds: [], issues: [], observations: [] };

test("275 私有层 ownerRules：合法/缺席=合法的空（ruleCount 0 + 空指针句）；坏值=null + 观察 + validate issue", () => {
  const okHandle = registryFromDoc({ ownerRules: ["规则甲"], laneOverrides: { sol: { cwd: "." } } }, PERSONAL_LANES, { laneTraits: EMPTY_TRAITS });
  assert.deepEqual(okHandle.laneProfiles().ownerRules, ["规则甲"]);
  const absentHandle = registryFromDoc({ laneOverrides: { sol: { cwd: "." } } }, PERSONAL_LANES, { laneTraits: EMPTY_TRAITS });
  assert.deepEqual(absentHandle.laneProfiles().ownerRules, [], "缺席=合法的空（不是读不出）");
  const emptyRules = buildLaneRules({ handle: absentHandle });
  assert.equal(emptyRules.ruleCount, 0);
  assert.equal(emptyRules.rulesHint, RULES_EMPTY_HINT, "空指针句说明还没有设、在哪里设");

  const badRules = [
    42,
    Array.from({ length: OWNER_RULES_CAP + 1 }, (_, i) => `r${i}`),
    [""],
    ["x".repeat(OWNER_RULE_MAX_CHARS + 1)],
    ["a\u0007b"],
    [null],
    Array.from({ length: 2 }, () => "x".repeat(OWNER_RULES_TOTAL_MAX_CHARS / 2 + 1)),
  ];
  for (const rules of badRules) {
    const handle = registryFromDoc({ ownerRules: rules, laneOverrides: { sol: { cwd: "." } } }, PERSONAL_LANES, { laneTraits: EMPTY_TRAITS });
    assert.equal(handle.laneProfiles().ownerRules, null, `ownerRules=${JSON.stringify(rules).slice(0, 30)} 置 null（读不出/不合法，不是空）`);
    assert.ok(handle.laneProfiles().observations.some((o) => o.includes("ownerRules（私有注册表顶层）不合法")), "恰一条降级观察");
    const degraded = buildLaneRules({ handle });
    assert.equal(degraded.ruleCount, null);
    assert.equal(degraded.rulesReason, RULES_UNAVAILABLE_REASON);
    const v = validateRegistryBlocks({ ownerRules: rules }, PERSONAL_LANES);
    assert.equal(v.issues.length, 1, "validate 把坏 ownerRules 报成 issue");
    assert.match(v.issues[0], /ownerRules（私有注册表顶层）不合法/);
  }
  // validOwnerRules 纯函数（上限 SSOT 直测）。
  assert.equal(validOwnerRules([]), true);
  assert.equal(validOwnerRules(["x"]), true);
  assert.equal(validOwnerRules("x"), false);
  assert.equal(validOwnerRules(null), false);
});

test("275 私有层 lanePolicy：坏值只降级那一处 + 观察（不拦派发）；validate 报 issue；孤儿与未知子键 INFO", () => {
  const handle = registryFromDoc({
    laneOverrides: { sol: { cwd: "." } },
    lanePolicy: {
      sol: { costTier: 1.5, dispatchHold: "暂停原话" },
      ghost: { dispatchHold: "孤儿不生效" },
      weird: { custom: 1, costTier: 99, dispatchHold: "" },
    },
  }, PERSONAL_LANES, { laneTraits: EMPTY_TRAITS });
  assert.deepEqual(handle.dispatchHolds(), { sol: "暂停原话" }, "孤儿/坏值不连累合法车道");
  assert.deepEqual(handle.laneProfiles().ownerRules, [], "没写 ownerRules=合法的空");
  const obs = handle.laneProfiles().observations;
  assert.ok(obs.some((o) => o.includes('lanePolicy["ghost"] 不在车道表')), "孤儿 id 观察");
  assert.ok(obs.some((o) => o.includes('lanePolicy["weird"].custom 是未知键')), "未知子键观察");
  assert.ok(obs.some((o) => o.includes('lanePolicy["weird"].costTier 不合法')), "坏 costTier 观察");
  assert.ok(obs.some((o) => o.includes('lanePolicy["weird"].dispatchHold 不合法')), "坏 dispatchHold 观察");

  // lanePolicy: null 与缺席不同——null 不是"没给"，走"必须是对象"那条 issue。
  const nullHandle = registryFromDoc({ laneOverrides: { sol: { cwd: "." } }, lanePolicy: null }, PERSONAL_LANES, { laneTraits: EMPTY_TRAITS });
  assert.deepEqual(nullHandle.laneProfiles().ownerRules, [], "ownerRules 不受连累");
  assert.deepEqual(nullHandle.dispatchHolds(), {}, "null lanePolicy 不产出暂停条目");
  assert.ok(nullHandle.laneProfiles().observations.some((o) => o.includes("lanePolicy（私有注册表顶层）必须是对象")), "null 给一条降级观察");
  const vNull = validateRegistryBlocks({ lanePolicy: null }, PERSONAL_LANES);
  assert.ok(vNull.issues.some((x) => x.includes("lanePolicy（私有注册表顶层）必须是对象")), "validate 同报 issue");
  const v = validateRegistryBlocks({
    lanePolicy: { sol: { costTier: 7, dispatchHold: 42 }, ghost: { dispatchHold: "y" }, weird: { custom: 1 } },
  }, PERSONAL_LANES);
  assert.ok(v.issues.some((s) => s.includes('lanePolicy["sol"].costTier 不合法')), "坏 costTier 是 issue");
  assert.ok(v.issues.some((s) => s.includes('lanePolicy["sol"].dispatchHold 不合法')), "坏 dispatchHold 是 issue");
  assert.ok(v.infos.some((s) => s.includes('lanePolicy["ghost"] 不在车道表')), "孤儿 id 是 INFO");
  assert.ok(v.infos.some((s) => s.includes('lanePolicy["weird"].custom 是未知键')), "未知子键是 INFO");
  assert.ok(!v.issues.some((s) => s.includes("ghost")), "孤儿不进 issues");

  // 误写进 laneOverrides 的三个字段：配置错误，报错点名正确位置。
  for (const key of ["ownerRules", "lanePolicy", "costTier", "dispatchHold"]) {
    const doc = { laneOverrides: { sol: { cwd: ".", [key]: key === "ownerRules" ? [] : "x" } } };
    assert.throws(() => registryFromDoc(doc, PERSONAL_LANES), /私有注册表/, `${key} 误入覆盖即拒`);
    const v2 = validateRegistryBlocks(doc, PERSONAL_LANES);
    assert.ok(v2.issues.some((s2) => s2.includes(key) && s2.includes("私有注册表")), `validate 同报：${key}`);
  }
});

test("275 私有层 lanePolicy：不进执行条目；未启用车道也能有 lanePolicy（只进车道视图）", () => {
  const handle = registryFromDoc({
    laneOverrides: { sol: { cwd: "." } },
    lanePolicy: { sol: { costTier: 1.5, dispatchHold: "暂停" }, other: { dispatchHold: "未启用车道的暂停" } },
  }, PERSONAL_LANES, { laneTraits: EMPTY_TRAITS });
  // 生效条目与派发输入看不到个人设定。
  for (const [id, entry] of handle.effectiveEntries()) {
    assert.equal("costTier" in entry, false, `${id} 生效条目无 costTier`);
    assert.equal("dispatchHold" in entry, false, `${id} 生效条目无 dispatchHold`);
    assert.equal("lanePolicy" in entry, false, `${id} 生效条目无 lanePolicy`);
  }
  const normalized = handle.listAgents();
  for (const a of normalized) {
    assert.equal("costTier" in a, false);
    assert.equal("dispatchHold" in a, false);
  }
  // 未启用的车道（other 不在 PERSONAL_LANES）也带 lanePolicy —— 行里可见的是
  // 表内车道；表内未启用车道（如把 sol 从 overrides 删掉）的暂停照样投影。
  const disabled = registryFromDoc({
    laneOverrides: {},
    lanePolicy: { sol: { dispatchHold: "未启用也暂停" } },
  }, PERSONAL_LANES, { laneTraits: EMPTY_TRAITS });
  assert.deepEqual(disabled.dispatchHolds(), { sol: "未启用也暂停" }, "启用与否只看 laneOverrides，暂停照给");
  assert.equal(disabled.laneById("sol").enabled, false);
  assert.equal(disabled.laneById("sol").dispatchHold, "未启用也暂停");
});

test("lanePolicy.use 合法：去首尾空白后原样进车道视图行与 laneUsages()；不进执行条目", () => {
  const handle = registryFromDoc({
    laneOverrides: { sol: { cwd: "." } },
    lanePolicy: { sol: { use: "  只做会审  " } },
  }, PERSONAL_LANES, { laneTraits: EMPTY_TRAITS });
  assert.equal(handle.laneById("sol").use, "只做会审", "存的是去首尾空白后的值");
  assert.deepEqual(handle.laneUsages(), { sol: { use: "只做会审" } }, "名册 join 面（laneUsages()）同一份");
  for (const a of handle.listAgents()) {
    assert.equal("use" in a, false, "use 不进生效/运行条目（不进派发解析与运行记录）");
  }
  // 没设 use 的车道：视图行 null，laneUsages() 无条目。
  const absent = registryFromDoc({ laneOverrides: { sol: { cwd: "." } } }, PERSONAL_LANES, { laneTraits: EMPTY_TRAITS });
  assert.equal(absent.laneById("sol").use, null, "没设=null（投影面不写占位）");
  assert.deepEqual(absent.laneUsages(), {});
  // validUse 纯函数（上限 SSOT 直测）。
  assert.equal(validUse(" 只做会审 "), "只做会审");
  assert.equal(validUse("x".repeat(USE_MAX_CHARS)), "x".repeat(USE_MAX_CHARS), "恰好上限合法");
  assert.equal(validUse("x".repeat(USE_MAX_CHARS + 1)), null, "超上限非法");
  assert.equal(validUse("a\u0007b"), null, "控制字符非法");
  assert.equal(validUse("   "), null, "空白非法");
  assert.equal(validUse(42), null, "非字符串非法");
});

test("lanePolicy.use 坏值：只降级那一处 + 观察与 validate 点名位置；同车道其他字段不连累", () => {
  const handle = registryFromDoc({
    laneOverrides: { sol: { cwd: "." } },
    lanePolicy: { sol: { use: "x".repeat(USE_MAX_CHARS + 1), dispatchHold: "暂停不受连累" } },
  }, PERSONAL_LANES, { laneTraits: EMPTY_TRAITS });
  assert.deepEqual(handle.laneUsages(), {}, "坏 use 按未给处理");
  assert.equal(handle.dispatchHolds().sol, "暂停不受连累", "同车道 dispatchHold 不连累");
  assert.ok(handle.laneProfiles().observations.some((o) => o.includes('lanePolicy["sol"].use 不合法')),
    "观察点名车道与字段");
  const v = validateRegistryBlocks({ lanePolicy: { sol: { use: "" } } }, PERSONAL_LANES);
  assert.ok(v.issues.some((s) => s.includes('lanePolicy["sol"].use 不合法')), "validate 报 issue（空串）");
  const vCtrl = validateRegistryBlocks({ lanePolicy: { sol: { use: "a\u0007b" } } }, PERSONAL_LANES);
  assert.ok(vCtrl.issues.some((s) => s.includes('lanePolicy["sol"].use 不合法')), "validate 报 issue（控制字符）");
});

test("lanePolicy.use 未启用车道也能写（启用与否只看 laneOverrides）", () => {
  const disabled = registryFromDoc({
    laneOverrides: {},
    lanePolicy: { sol: { use: "只做会审" } },
  }, PERSONAL_LANES, { laneTraits: EMPTY_TRAITS });
  assert.deepEqual(disabled.laneUsages(), { sol: { use: "只做会审" } }, "未启用车道的 use 照给");
  assert.equal(disabled.laneById("sol").enabled, false);
  assert.equal(disabled.laneById("sol").use, "只做会审");
});

test("lanePolicy.use 误写进 laneOverrides：配置错误即拒，validate 点名正确位置", () => {
  const doc = { laneOverrides: { sol: { cwd: ".", use: "x" } } };
  assert.throws(() => registryFromDoc(doc, PERSONAL_LANES), /私有注册表/, "use 误入覆盖即拒（注册表合成抛错）");
  const v = validateRegistryBlocks(doc, PERSONAL_LANES);
  assert.ok(v.issues.some((s) => s.includes('"use"') && s.includes("私有注册表")), "validate 同报 issue");
});

test("327 lanePolicy.hideOnDashboard：字面 true 进句柄藏卡集合；其他值一条 issue 按未给；未知键照旧 INFO", () => {
  const handle = registryFromDoc({
    laneOverrides: { sol: { cwd: "." } },
    lanePolicy: { sol: { hideOnDashboard: true } },
  }, PERSONAL_LANES, { laneTraits: EMPTY_TRAITS });
  assert.deepEqual([...handle.dashboardHiddenLanes()], ["sol"], "字面 true 收进藏卡集合");
  assert.deepEqual(handle.dispatchHolds(), {}, "藏卡不是暂停：暂停映射为空");
  assert.equal(handle.laneById("sol").dispatchHold, null, "车道视图的暂停说明不受藏卡影响");
  assert.ok([...handle.effectiveEntries()].every(([, entry]) => !("hideOnDashboard" in entry)), "hideOnDashboard 不出现在 effectiveEntries()");
  assert.ok(handle.listAgents().every((a) => !("hideOnDashboard" in a)), "hideOnDashboard 不出现在 listAgents()");
  // 降级车道事实句柄与注册表句柄同一次合成：藏卡集合同形。
  const facts = makeLaneFactsHandle(PERSONAL_LANES, {
    laneTraits: EMPTY_TRAITS,
    personal: { ownerRules: [], lanePolicy: { sol: { hideOnDashboard: true } }, issues: [], infos: [] },
  });
  assert.deepEqual([...facts.dashboardHiddenLanes()], ["sol"], "降级句柄同形");
  assert.deepEqual(facts.dispatchHolds(), {});
  const unusable = makeLaneFactsHandle(
    { ok: false, sha256: "00".repeat(32), issues: [], lanes: [{ id: "sol" }] },
    { laneTraits: EMPTY_TRAITS, personal: { ownerRules: [], lanePolicy: { sol: { hideOnDashboard: true } }, issues: [], infos: [] } },
  );
  assert.deepEqual([...unusable.dashboardHiddenLanes()], [], "车道表不可用：dashboardHiddenLanes() 为空");

  // 只认字面 true：false/"yes"/1/"true"/null 各一条 issue 按未给处理，集合保持空。
  for (const bad of [false, "yes", 1, "true", null]) {
    const v = validateRegistryBlocks({ lanePolicy: { sol: { hideOnDashboard: bad } } }, PERSONAL_LANES);
    assert.equal(v.issues.length, 1, `hideOnDashboard=${JSON.stringify(bad)} 恰一条 issue`);
    assert.ok(v.issues[0].includes('lanePolicy["sol"].hideOnDashboard 不合法'), "validate 点名车道与字段");
    assert.deepEqual(v.infos, []);
    const degraded = registryFromDoc({
      laneOverrides: { sol: { cwd: "." } },
      lanePolicy: { sol: { hideOnDashboard: bad } },
    }, PERSONAL_LANES, { laneTraits: EMPTY_TRAITS });
    assert.deepEqual([...degraded.dashboardHiddenLanes()], [], "坏值按未给：集合为空");
    assert.ok(degraded.laneProfiles().observations.some((o) => o.includes('lanePolicy["sol"].hideOnDashboard 不合法')), "坏值进读取面观察");
  }

  // 加键不动未知键判定：custom 照旧 INFO（只认清单里的键）。
  const vUnknown = validateRegistryBlocks({ lanePolicy: { sol: { hideOnDashboard: true, custom: "x" } } }, PERSONAL_LANES);
  assert.deepEqual(vUnknown.issues, [], "合法值不产生 issue");
  assert.ok(vUnknown.infos.some((s) => s.includes('lanePolicy["sol"].custom 是未知键')), "未知键照旧 INFO");
});

// ── 第 277 批：Owner 评分（私有评分）住 lanePolicy.ratings ─────────────────────

const UNRATED_CELL = { stars: null, basis: null };
const RATING_MATCH = { backend: "codex", modelId: "m1", providerID: null, effort: "high" };
// 两车道：sol 带公开画像、bare 在车道表但无画像（不造假画像的缝）。
const RATINGS_LANES = lanesDocFromRaw(JSON.stringify({
  schema: 2,
  lanes: [
    { id: "sol", backend: "codex", model: { id: "m1" }, reasoning: { effort: "high" }, aliases: {}, certification: { profile: "strict" } },
    { id: "bare", backend: "codex", model: { id: "m2" }, reasoning: { effort: "high" }, aliases: {}, certification: { profile: "delta" } },
  ],
}), { path: "fixture/lanes-ratings.json" });
/** sol 一条全未评画像（ratedAgainst null）；over 换 ratings/ratedAgainst。 */
function ratingTraits(over = {}) {
  return {
    state: "ok", path: null, sha256: "ab".repeat(32),
    scale: { "5": "a", "4": "b", "3": "c", "2": "d", "1": "e" },
    costTierScale: null, ownerRules: [],
    traits: {
      sol: {
        ratings: { research: UNRATED_CELL, code: UNRATED_CELL, review: UNRATED_CELL, design: UNRATED_CELL, longHorizon: UNRATED_CELL, writing: UNRATED_CELL, visual: UNRATED_CELL },
        ratedAgainst: null,
        cost: null, caveats: [],
        contextWindow: { tokens: 1000000, source: "official（测试）" },
        multimodal: { image: false, video: false, source: "official" },
        ...over,
      },
    },
    invalidIds: [], issues: [], observations: [],
  };
}

test("277 私有评分合成：公开未评格填成 owner 格（稀疏）；ratedAgainst 公开 null 用私有；身份一致即 current、不另带 ownerRatedAgainst", () => {
  const handle = registryFromDoc({
    laneOverrides: { sol: { cwd: "." } },
    lanePolicy: {
      sol: { ratings: { design: { stars: 4, note: "方案 advisor" }, code: { stars: 5 } }, ratedAgainst: RATING_MATCH },
    },
  }, RATINGS_LANES, { laneTraits: ratingTraits() });
  const t = handle.laneProfiles().traits.sol;
  assert.deepEqual(t.ratings.design, { stars: 4, basis: "owner", note: "方案 advisor" }, "合成 owner 格带 note");
  assert.deepEqual(t.ratings.code, { stars: 5, basis: "owner" }, "没写 note 就不带");
  assert.deepEqual(t.ratings.research, UNRATED_CELL, "没写的维度保持未评");
  assert.deepEqual(t.ratedAgainst, RATING_MATCH, "公开 ratedAgainst 为 null 时用私有的");
  assert.equal("ownerRatedAgainst" in t, false, "身份相同不另带（输出不变）");
  assert.equal(handle.laneById("sol").ratingsState, "current", "身份一致无待复核");
  assert.deepEqual(handle.laneById("sol").reviewReasons, []);
  assert.ok(!handle.laneProfiles().observations.some((o) => o.includes("私有评分") || o.includes("评分")), "新用户无评分观察");
});

test("277 没写私有评分：画像条目原样（无 owner 格、无观察）——新用户一切正常", () => {
  const handle = registryFromDoc({ lanePolicy: { sol: { costTier: 1 } } }, RATINGS_LANES, { laneTraits: ratingTraits() });
  const t = handle.laneProfiles().traits.sol;
  assert.deepEqual(t.ratings.design, UNRATED_CELL);
  assert.equal("ownerRatedAgainst" in t, false);
  assert.equal(handle.laneById("sol").ratingsState, "unrated", "全未评恒 unrated");
});

test("277 公开格已评则公开生效：私有格不显示并给 INFO；公开未评的格子照常填入", () => {
  const traits = ratingTraits({
    ratings: {
      research: { stars: 2, basis: "measured", n: 5, evidence: "e" },
      code: UNRATED_CELL, review: UNRATED_CELL, design: UNRATED_CELL,
      longHorizon: UNRATED_CELL, writing: UNRATED_CELL, visual: UNRATED_CELL,
    },
    ratedAgainst: RATING_MATCH,
  });
  const handle = registryFromDoc({
    lanePolicy: { sol: { ratings: { research: { stars: 5 }, design: { stars: 4 } }, ratedAgainst: RATING_MATCH } },
  }, RATINGS_LANES, { laneTraits: traits });
  const t = handle.laneProfiles().traits.sol;
  assert.equal(t.ratings.research.basis, "measured", "公开实测生效");
  assert.equal(t.ratings.research.stars, 2);
  assert.equal(t.ratings.design.basis, "owner", "公开未评格照常填入私有评分");
  const obs = handle.laneProfiles().observations;
  assert.ok(obs.some((o) => o.includes('lanePolicy["sol"].ratings["research"] 不生效')),
    "被覆盖的格子给一条 INFO（实际 " + JSON.stringify(obs) + "）");
  assert.equal(obs.filter((o) => o.includes("已有评分")).length, 1, "只覆盖 research 一格");
  // 私有格全被公开实测盖住：旧的打分身份不参与比对，不触发待复核。
  const covered = registryFromDoc({
    lanePolicy: { sol: { ratings: { research: { stars: 5 } }, ratedAgainst: { ...RATING_MATCH, modelId: "m-old" } } },
  }, RATINGS_LANES, { laneTraits: traits });
  assert.equal("ownerRatedAgainst" in covered.laneProfiles().traits.sol, false);
  assert.equal(covered.laneById("sol").ratingsState, "current");
});

test("277 打分身份：公开 null 时私有身份当 ratedAgainst 比对（无前缀）；公开在场且不同才另带 ownerRatedAgainst，原因句带「Owner 评分：」前缀", () => {
  // 公开 ratedAgainst 为 null：私有的填进去，就是条目自己的打分身份——按
  // ratedAgainst 比对（原因句不带前缀），不另带 ownerRatedAgainst。
  const filled = registryFromDoc({
    lanePolicy: { sol: { ratings: { design: { stars: 4 } }, ratedAgainst: { backend: "codex", modelId: "m-old", providerID: null, effort: "high" } } },
  }, RATINGS_LANES, { laneTraits: ratingTraits() });
  const filledT = filled.laneProfiles().traits.sol;
  assert.deepEqual(filledT.ratedAgainst, { backend: "codex", modelId: "m-old", providerID: null, effort: "high" });
  assert.equal("ownerRatedAgainst" in filledT, false);
  assert.deepEqual(filled.laneById("sol").reviewReasons, ["modelId：打分时 m-old，现为 m1"]);

  // 公开 ratedAgainst 在场（与车道一致）且私有身份不同：条目另带 ownerRatedAgainst，
  // 两份身份都比对，私有那份的原因句带「Owner 评分：」前缀。
  const both = registryFromDoc({
    lanePolicy: { sol: { ratings: { design: { stars: 4 } }, ratedAgainst: { backend: "codex", modelId: "m-old", providerID: null, effort: "high" } } },
  }, RATINGS_LANES, { laneTraits: ratingTraits({ ratedAgainst: RATING_MATCH }) });
  const bothT = both.laneProfiles().traits.sol;
  assert.deepEqual(bothT.ratedAgainst, RATING_MATCH, "公开 ratedAgainst 保持原值");
  assert.deepEqual(bothT.ownerRatedAgainst, { backend: "codex", modelId: "m-old", providerID: null, effort: "high" }, "不同才另带");
  const row = both.laneById("sol");
  assert.equal(row.ratingsState, "review");
  assert.deepEqual(row.reviewReasons, ["Owner 评分：modelId：打分时 m-old，现为 m1"],
    "公开身份一致、只有私有身份不一致（实际 " + JSON.stringify(row.reviewReasons) + "）");
});

test("277 私有评分坏值分级：坏格只作废该格并报 issue；缺/坏 ratedAgainst 整块不生效；未知维度 INFO；都不拦派发", () => {
  const handle = registryFromDoc({
    lanePolicy: { sol: {
      ratings: {
        design: { stars: 6 },            // 坏 stars：该格不生效（issue）
        code: { stars: 3, basis: "measured" }, // 依据由来源定：写了也按 owner
        review: { stars: 4, note: "" },  // 坏 note：该格不生效（issue）
        visual: { stars: 2, note: "ok" }, // 合法：生效
        ghost: { stars: 5 },             // 未知维度：INFO
      },
      ratedAgainst: RATING_MATCH,
    } },
  }, RATINGS_LANES, { laneTraits: ratingTraits() });
  const t = handle.laneProfiles().traits.sol;
  assert.deepEqual(t.ratings.design, UNRATED_CELL, "坏 stars 格不生效");
  assert.deepEqual(t.ratings.code, { stars: 3, basis: "owner" }, "依据恒为 owner");
  assert.deepEqual(t.ratings.review, UNRATED_CELL, "坏 note 格不生效");
  assert.deepEqual(t.ratings.visual, { stars: 2, basis: "owner", note: "ok" }, "合法格照常生效");
  const obs = handle.laneProfiles().observations;
  assert.ok(obs.some((o) => o.includes('lanePolicy["sol"].ratings["design"] 不合法（stars')), "坏 stars 是 issue");
  assert.ok(obs.some((o) => o.includes('lanePolicy["sol"].ratings["review"] 不合法（note')), "坏 note 是 issue");
  assert.ok(obs.some((o) => o.includes("ghost") && o.includes("未知维度")), "未知维度是 INFO");
  assert.equal(handle.laneById("sol").ratingsState, "current", "坏值不拦派发，合法格照常合成");

  // 缺 ratedAgainst：整块不生效（issue）。
  const noRa = registryFromDoc({ lanePolicy: { sol: { ratings: { design: { stars: 4 } } } } }, RATINGS_LANES, { laneTraits: ratingTraits() });
  assert.deepEqual(noRa.laneProfiles().traits.sol.ratings.design, UNRATED_CELL, "整块不生效");
  assert.ok(noRa.laneProfiles().observations.some((o) => o.includes("打分身份") && o.includes("私有评分不生效")));
  // ratings 非对象：整块不生效（issue）。
  const badRatings = registryFromDoc({ lanePolicy: { sol: { ratings: 42, ratedAgainst: RATING_MATCH } } }, RATINGS_LANES, { laneTraits: ratingTraits() });
  assert.ok(badRatings.laneProfiles().observations.some((o) => o.includes('lanePolicy["sol"].ratings 必须是对象')));
  assert.deepEqual(badRatings.laneProfiles().traits.sol.ratings.design, UNRATED_CELL);
  // 空 ratings、或只写 ratedAgainst：等于没评。
  for (const policy of [{ ratings: {}, ratedAgainst: RATING_MATCH }, { ratedAgainst: RATING_MATCH }]) {
    const none = registryFromDoc({ lanePolicy: { sol: policy } }, RATINGS_LANES, { laneTraits: ratingTraits() });
    assert.equal(none.laneProfiles().traits.sol.ratedAgainst, null);
    assert.equal(none.laneById("sol").ratingsState, "unrated");
  }

  // registry validate 同一套判据按通道分报：坏值 issue、未知维度 INFO。
  const v = validateRegistryBlocks({
    lanePolicy: { sol: { ratings: { design: { stars: 0 }, ghostdim: { stars: 5 } }, ratedAgainst: RATING_MATCH }, bare: { ratings: { design: { stars: 4 } }, ratedAgainst: { backend: "codex" } } },
  }, RATINGS_LANES);
  assert.ok(v.issues.some((s) => s.includes('lanePolicy["sol"].ratings["design"] 不合法')), "坏 stars 进 issues");
  assert.ok(v.issues.some((s) => s.includes('lanePolicy["bare"] 有 ratings 就须带合法的打分身份')), "缺四键的 ratedAgainst 进 issues");
  assert.ok(v.infos.some((s) => s.includes("ghostdim") && s.includes("未知维度")), "未知维度进 infos");
});

test("277 没有公开画像的车道不造假画像：lanePolicy.ratings 不产生画像条目", () => {
  // bare 在车道表里但无画像键。
  const bare = registryFromDoc({
    lanePolicy: { bare: { ratings: { design: { stars: 4 } }, ratedAgainst: { backend: "codex", modelId: "m2", providerID: null, effort: "high" } } },
  }, RATINGS_LANES, { laneTraits: ratingTraits() });
  const row = bare.laneById("bare");
  assert.equal(row.traitsState, "absent", "无画像键仍是 absent");
  assert.equal(row.traits, null);
  assert.equal(row.ratingsState, null);
  // ghost 连车道表都不在：孤儿 INFO 照旧，traits 不出现 ghost。
  const ghost = registryFromDoc({
    lanePolicy: { ghost: { ratings: { design: { stars: 4 } }, ratedAgainst: RATING_MATCH } },
  }, RATINGS_LANES, { laneTraits: ratingTraits() });
  assert.equal(ghost.laneProfiles().traits.ghost, undefined);
  assert.ok(ghost.laneProfiles().observations.some((o) => o.includes('lanePolicy["ghost"] 不在车道表')));
});
