// test/registry-roles/laneReadSurfaceGuard.test.js
//
// 车道信息分层的**源码扫描守卫**：注册表句柄是车道信息的唯一合成入口后，
// src/ 里除句柄合成模块（及其车道表读取实现、后台 runner 这个独立进程入口）外，不得再
//   ① 直接引用车道表/画像的读盘函数（loadLanesConfig / readLaneTraits /
//      lanesDocFromRaw）——按**标识符引用**扫（赋值别名、默认参数、间接调用都算），
//      不再只看 `名字(` 调用形态；
//   ② 出现已删除的第二份暂停索引（laneDispatchHoldIndex）；
//   ③ 引用注册表读取/句柄合成（readRegistry / readRegistryAttempt / registryFromDoc /
//      makeLaneFactsHandle——后者不带表时会读本机车道表）——按同一口径扫。执行链
//      模块（派发/续接/会审/停止/纠偏/会话释放/预检/RunManager）因此不能自己读盘
//      或重建句柄：句柄只在入口合成一次，往下传同一个对象。允许面 = 句柄合成模块、
//      各入口（CLI 命令处理函数 / MCP 处理器与 server 装配 / 后台 runner 进程入口 /
//      smoke 脚本入口），以及第 264 批只读投影面 registryInventory 的既有读取缝
//      （非执行链，本批不改；条目在收口它时删除）。
//
// 允许清单是**冻结精确集合**（文件 + 规则 + 原因）：不在清单内的新命中即红；
// 清单内条目不再产生任何命中同样红（失效即删，防"名单比现实宽"）。
//
// 扫描是静态文本（剥离注释后逐行、按出现处报，不按"文件+规则"去重），覆盖不到
// 跨行拼接、变量间接调用、运行时动态取字段——与其他源码守卫同一披露口径。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { registryFromDoc, makeLaneFactsHandle } from "../../src/registry.js";
import { getRegistryInventory, getRegistryInventoryWithIssues } from "../../src/application/registryInventory.js";
import { laneDispatchHold, dispatchHoldsByLane } from "../../src/dispatchResolution.js";
import { buildLaneRules } from "../../src/application/laneRules.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const toPosix = (p) => p.split("\\").join("/");

// ===== 规则与允许清单（冻结精确集合——变更须在评审中点名）=====

const RULES = Object.freeze({
  /** 车道表/画像读盘函数的标识符引用（调用、别名、默认参数、属性简写都算）。 */
  laneReadDisk: /\b(?:loadLanesConfig|readLaneTraits|lanesDocFromRaw)\b/,
  /** 已删除的第二份暂停索引（恢复即红）。 */
  retiredHoldIndex: /\blaneDispatchHoldIndex\b/,
  /** 注册表读取 + 句柄合成标识符（执行链不得自己读盘/重建句柄；入口与合成模块才允许）。 */
  handleRead: /\b(?:readRegistry|readRegistryAttempt|registryFromDoc|makeLaneFactsHandle)\b/,
});

const ALLOWED = Object.freeze([
  // 允许清单写到"文件 + 具体出现次数"：同一文件里新增一处同类读法即红
  // （只放行这里点名的数量，不按"文件+规则"整文件豁免）。
  // ── 句柄合成模块（车道信息唯一入口 / 全仓执行链唯一的读盘点）──
  {
    path: "src/registry.js",
    counts: { laneReadDisk: 7, handleRead: 10 },
    reason: "注册表句柄合成 + 本次请求车道表的唯一读取面（readRegistry/readRegistryAttempt/requestLanesDoc/lanesDocForCall/画像读取/降级句柄的缺省表）；275 批：readRegistryAttempt 对缺省车道表现读一次（laneReadDisk +1）",
  },
  // ── 车道表读取与结构校验的唯一实现（core 同层）──
  {
    path: "src/dispatchResolution.js",
    counts: { laneReadDisk: 3 },
    reason: "车道表读取/结构校验的唯一实现（loadLanesConfig / lanesDocFromRaw 定义处）",
  },
  // ── 入口：后台 runner 进程启动处（独立进程，跨进程校验口径不变）──
  {
    path: "src/backgroundRunner.js",
    counts: { laneReadDisk: 3, handleRead: 5 },
    reason: "后台 runner 进程入口：本进程恰读一次车道表 + 注册表（--lanes-merge 哈希核对 + 对象注入缝），材料复核/显式解析/RunManager.start|resume 共用同一份",
  },
  // ── 入口：CLI 命令处理函数（每次调用恰一次）──
  {
    path: "src/commands/consult.js",
    counts: { handleRead: 5 },
    reason: "CLI consult 入口：合成一次句柄（席位解析/身份事实/每席派发共用）；346 批：旧计数 6 含一处被引号带偏的注释误计，真实为 5",
  },
  {
    path: "src/commands/lanes.js",
    counts: { handleRead: 4 },
    reason: "CLI lanes 入口：只读展示面自己读一次（第 264 批只读面）",
  },
  {
    path: "src/commands/lifecycle.js",
    counts: { handleRead: 8 },
    reason: "CLI retry / resume 入口：各自合成一次句柄（RunManager 不再读盘）",
  },
  {
    path: "src/commands/registry.js",
    counts: { handleRead: 4 },
    reason: "CLI registry 入口：只读展示面读一次（第 264 批只读面）",
  },
  {
    path: "src/commands/run.js",
    counts: { handleRead: 6 },
    reason: "CLI run 入口：解析块合成一次句柄（前台 start / 后台 dispatchRun 共用）",
  },
  {
    path: "src/commands/runsLifecycle.js",
    counts: { handleRead: 3 },
    reason: "CLI runs continue / correct 入口：各自合成一次句柄",
  },
  {
    path: "src/commands/serve.js",
    counts: { handleRead: 2 },
    reason: "CLI serve 入口：解析目标 serve 时读一次（第 264 批只读面）",
  },
  {
    path: "src/commands/stop.js",
    counts: { handleRead: 2 },
    reason: "CLI stop 入口：合成一次句柄（停止目标解析）",
  },
  {
    path: "src/commands/wao.js",
    counts: { handleRead: 2 },
    reason: "CLI wao stage 入口：--reviewed-run/--panel-seats 共用一次句柄",
  },
  {
    path: "src/commands/worktree.js",
    counts: { handleRead: 2 },
    reason: "CLI worktree reclaim 入口：整批会话释放共用一次句柄",
  },
  // ── 入口：MCP 处理器与 server 装配 ──
  {
    path: "src/mcp/server.js",
    counts: { handleRead: 4 },
    reason: "MCP server 装配：各工具处理器共用的请求句柄合成面（readRegistryOfRequest，入口一次）",
  },
  {
    path: "src/mcp/tools/lead_preflight.js",
    counts: { handleRead: 4 },
    reason: "MCP lead_preflight 处理器：入口用一次读取合成结果（275 批：readRegistryAttempt 整结果对象传聚合器，聚合器不补读；叶层缺省 readRegistry）",
  },
  {
    path: "src/smoke.js",
    counts: { handleRead: 4 },
    reason: "smoke 脚本入口：每个场景在入口合成一次句柄",
  },
  {
    path: "src/commands/doctor.js",
    counts: { handleRead: 4 },
    reason: "CLI doctor 入口：诊断面自己读一次注册表/合成一次句柄（第 264 批只读面）",
  },
  {
    path: "src/application/quotaBoard.js",
    counts: { handleRead: 2 },
    reason: "看板额度服务：看板进程常驻，每轮读取前取一次句柄（车道、暂停与品牌都从它来）",
  },
  // ── 例外（非入口、非执行链）：第 264 批只读面/CLI onboarding 的既有读取缝，本批不改 ──
  {
    path: "src/application/registryInventory.js",
    counts: { handleRead: 4 },
    reason: "第 264 批只读投影面（名册/认证明细）：无句柄时自读一次；不在本批执行链范围，收口时删条目",
  },
  {
    path: "src/application/leadPreflight.js",
    counts: { handleRead: 3 },
    reason: "第 264 批 lead_preflight 聚合器：无句柄时从本次请求的车道表合成车道事实（只读面；非执行链，本批不改）；344 批：lanePlan 段同口径——聚合器只收入口的读取结果，直接应用层调用无句柄时按本次车道表现合成（makeLaneFactsHandle 第 3 处）",
  },
  {
    path: "src/application/onboarding.js",
    counts: { handleRead: 5 },
    reason: "CLI onboarding 的 application 服务：迁移/预览从自己读到的文档合成句柄（写配置的工作流；非执行链，本批不改）",
  },
]);

// ===== 纯函数扫描器 =====

/** 剥离行注释与块注释（保留字符串/模板字面量内容；长度与换行不变——行号对齐）。 */
function stripComments(text) {
  const out = text.split("");
  let state = "code";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = i + 1 < text.length ? text[i + 1] : "";
    if (state === "code") {
      if (c === "/" && n === "/") { out[i] = " "; out[i + 1] = " "; i++; state = "line"; }
      else if (c === "/" && n === "*") { out[i] = " "; out[i + 1] = " "; i++; state = "block"; }
      else if (c === "'") state = "squote";
      else if (c === "\"") state = "dquote";
      else if (c === "`") state = "template";
    } else if (state === "line") {
      if (c === "\n") state = "code"; else out[i] = " ";
    } else if (state === "block") {
      if (c === "*" && n === "/") { out[i] = " "; out[i + 1] = " "; i++; state = "code"; }
      else if (c !== "\n") out[i] = " ";
    } else if (state === "squote" || state === "dquote") {
      if (c === "\\") i++;
      else if ((state === "squote" && c === "'") || (state === "dquote" && c === "\"")) state = "code";
    } else if (state === "template") {
      if (c === "\\") i++;
      else if (c === "`") state = "code";
    }
  }
  return out.join("");
}

/**
 * 扫描清单 [{path, text}] → 命中 [{path, rule, line, column}]：**按每一处出现**计数
 * （同一行两个引用算两处；注释内提及不算）。排序：path → line → column → rule。
 */
export function scanLaneReadSurfaces(files) {
  const hits = [];
  for (const file of files) {
    const code = stripComments(file.text);
    code.split(/\r?\n/).forEach((lineText, index) => {
      for (const [rule, re] of Object.entries(RULES)) {
        const scanner = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
        for (const match of lineText.matchAll(scanner)) {
          hits.push({ path: file.path, rule, line: index + 1, column: match.index + 1 });
        }
      }
    });
  }
  return hits.sort((a, b) => {
    if (a.path !== b.path) return a.path.localeCompare(b.path);
    if (a.line !== b.line) return a.line - b.line;
    if (a.column !== b.column) return a.column - b.column;
    return a.rule.localeCompare(b.rule);
  });
}

/** path+rule → 允许的出现次数（未登记 = 0）。 */
function allowedCountOf(allowed, path, rule) {
  const entry = allowed.find((candidate) => candidate.path === path);
  const count = entry?.counts?.[rule];
  return Number.isInteger(count) && count >= 0 ? count : 0;
}

/**
 * 超出允许出现次数的命中：按 (path, rule) 逐处计数，前 N 处放行、其余每一处都算
 * 违规——允许的文件里新增一处同类读法即红（不再整文件豁免）。
 */
export function unallowedHits(hits, allowed = ALLOWED) {
  const seen = new Map();
  const offenders = [];
  for (const hit of hits) {
    const key = `${hit.path}\u0000${hit.rule}`;
    const index = seen.get(key) ?? 0;
    seen.set(key, index + 1);
    if (index >= allowedCountOf(allowed, hit.path, hit.rule)) {
      offenders.push({ ...hit, allowedCount: allowedCountOf(allowed, hit.path, hit.rule) });
    }
  }
  return offenders;
}

/** 允许清单里声明次数与现实不符的条目（少了=失效即删；多了=新增出现处须点名）。 */
export function staleAllowedEntries(hits, allowed = ALLOWED) {
  const actual = new Map();
  for (const hit of hits) {
    const key = `${hit.path}\u0000${hit.rule}`;
    actual.set(key, (actual.get(key) ?? 0) + 1);
  }
  const stale = [];
  for (const entry of allowed) {
    for (const [rule, expected] of Object.entries(entry.counts ?? {})) {
      const seen = actual.get(`${entry.path}\u0000${rule}`) ?? 0;
      if (seen !== expected) {
        stale.push({ path: entry.path, rule, expected, actual: seen, reason: entry.reason });
      }
    }
  }
  return stale;
}

/** 递归收集 src/ 下全部 .js（repo 相对 posix 路径 + 原文）。 */
export function collectSrcFiles(root = REPO_ROOT) {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      if (statSync(abs).isDirectory()) walk(abs);
      else if (name.endsWith(".js")) {
        files.push({ path: toPosix(abs.slice(root.length + 1)), text: readFileSync(abs, "utf8") });
      }
    }
  };
  walk(join(root, "src"));
  return files;
}

const hitLabel = (hit) => `${hit.path}:${hit.line}:${hit.column}:${hit.rule}`;

// ===== 真实树守卫 =====

const REAL_HITS = scanLaneReadSurfaces(collectSrcFiles());

test("真实树：读盘函数引用 / 已删索引——每一处出现都恰在冻结允许次数内", () => {
  assert.deepEqual(
    unallowedHits(REAL_HITS).map((hit) => `${hitLabel(hit)}（允许 ${hit.allowedCount} 处）`),
    [],
    "src/ 里出现允许清单外的/超出允许次数的车道信息直接读取（应改为经注册表句柄取）",
  );
});

test("真实树：允许清单的每一处计数都与现实一致（新增一处即红；少了即删）", () => {
  assert.deepEqual(staleAllowedEntries(REAL_HITS), [],
    "允许清单的声明次数与现实不符——新增出现处要点名，收口掉的要删条目（防名单漂移）");
  const paths = ALLOWED.map((e) => e.path);
  assert.deepEqual([...new Set(paths)], paths, "允许清单 path 不重复");
  for (const entry of ALLOWED) {
    const counted = Object.entries(entry.counts ?? {});
    assert.ok(counted.length > 0, `允许条目的 counts 非空：${entry.path}`);
    assert.ok(typeof entry.reason === "string" && entry.reason.trim().length > 0, `允许条目必须写清原因：${entry.path}`);
    for (const [rule, count] of counted) {
      assert.ok(rule in RULES, `未知规则名：${rule}`);
      assert.ok(Number.isInteger(count) && count > 0, `出现次数须为正整数：${entry.path} ${rule}`);
    }
  }
  assert.ok(REAL_HITS.length > 0, "真实树扫描面异常（零命中）");
});

// ===== 有牙性（合成清单，不触 src/）=====

test("有牙：允许清单外的新读法必红（含赋值别名/默认参数等间接引用），按每一处出现计数", () => {
  const fixtures = [
    // 反例 1：应用层服务自己读车道表/画像。
    { path: "src/application/newReader.js", text: "import { loadLanesConfig } from '../dispatchResolution.js';\nconst d = loadLanesConfig();\n" },
    { path: "src/application/newReader2.js", text: "import { readLaneTraits } from '../laneProfile.js';\nconst t = readLaneTraits();\n" },
    // 反例 2：间接引用（以前守卫抓不到的形态）——赋值别名 / 默认参数 / 属性简写。
    { path: "src/commands/newAlias.js", text: "import { loadLanesConfig } from '../dispatchResolution.js';\nconst loadFn = loadLanesConfig;\nexport { loadFn };\n" },
    { path: "src/mcp/tools/newDefault.js", text: "export function f({ lanesDocFn = loadLanesConfig } = {}) { return lanesDocFn(); }\n" },
    { path: "src/application/newShorthand.js", text: "const table = { loadLanesConfig };\nexport { table };\n" },
    // 反例 3：恢复第二份暂停索引。
    { path: "src/application/oldIndex.js", text: "const map = laneDispatchHoldIndex(lanesDoc);\n" },
    // 合法样例：允许清单内的合成/实现文件不误报（次数在清单以内）。
    { path: "src/registry.js", text: "const raw = loadLanesConfig();\nconst t = readLaneTraits();\n" },
    { path: "src/dispatchResolution.js", text: "export function loadLanesConfig(p) { return lanesDocFromRaw('', { path: p }); }\n" },
    // 合法样例：对象键/字符串键写法的成员访问不误报（不是读盘函数引用）。
    { path: "src/commands/okView.js", text: "const out = { dispatchHold: row.dispatchHold };\n" },
    // 合法样例：注释里的提及不算（剥离注释后）。
    { path: "src/application/notes.js", text: "// loadLanesConfig 与 readLaneTraits 只在注释里出现\nexport const x = 1;\n" },
  ];
  const hits = scanLaneReadSurfaces(fixtures);
  assert.deepEqual(
    unallowedHits(hits).map(hitLabel),
    [
      // import 语句本身也是标识符引用（按每一处出现逐条报，含列号）。
      "src/application/newReader.js:1:10:laneReadDisk",
      "src/application/newReader.js:2:11:laneReadDisk",
      "src/application/newReader2.js:1:10:laneReadDisk",
      "src/application/newReader2.js:2:11:laneReadDisk",
      "src/application/newShorthand.js:1:17:laneReadDisk",
      "src/application/oldIndex.js:1:13:retiredHoldIndex",
      "src/commands/newAlias.js:1:10:laneReadDisk",
      "src/commands/newAlias.js:2:16:laneReadDisk",
      "src/mcp/tools/newDefault.js:1:34:laneReadDisk",
    ],
    "反例全部命中（含 import/间接引用），白名单内与注释样例零误报",
  );
});

test("有牙：执行链自己读注册表必红（readRegistry/readRegistryAttempt 只许合成模块与入口）", () => {
  const fixtures = [
    // 反例：应用层服务回退成自己读注册表（第 266 批两席实测过的回退面）。
    { path: "src/application/backslideDispatch.js", text: "import { readRegistry } from '../registry.js';\nconst h = await readRegistry(path, doc);\n" },
    { path: "src/application/backslideContinue.js", text: "const a = readRegistryAttempt(path, doc);\n" },
    // 成员访问同样算（如把读取器挂回 RunManager 实例）。
    { path: "src/runManager.js", text: "const h = await this.readRegistry(p);\n" },
    // 自己重新合成句柄/车道事实同样算（等价于自己读盘）。
    { path: "src/application/backslideSynthesize.js", text: "const h = registryFromDoc(doc, lanes);\n" },
    { path: "src/application/backslideFacts.js", text: "const f = makeLaneFactsHandle();\n" },
    // 合法样例：允许清单内的合成模块（真实树清单已冻结次数）。
    { path: "src/registry.js", text: "export function f(p) { return readRegistry(p); }\nconst g = makeLaneFactsHandle(doc);\n" },
  ];
  const hits = scanLaneReadSurfaces(fixtures);
  const flagged = unallowedHits(hits).map((hit) => `${hit.path}:${hit.rule}`);
  assert.deepEqual(flagged, [
    "src/application/backslideContinue.js:handleRead",
    "src/application/backslideDispatch.js:handleRead",
    "src/application/backslideDispatch.js:handleRead",
    "src/application/backslideFacts.js:handleRead",
    "src/application/backslideSynthesize.js:handleRead",
    "src/runManager.js:handleRead",
  ], "执行链自己读注册表/合成句柄 = 红（按每一处出现计）；合成模块样例零误报");
});
test("有牙：允许文件里新增一处同类读法必红（按文件+出现次数放行，不整文件豁免）", () => {
  const allowed = [
    { path: "src/registry.js", counts: { laneReadDisk: 1 }, reason: "夹具：只允许一处" },
  ];
  // 恰好一处 → 绿。
  const one = scanLaneReadSurfaces([{ path: "src/registry.js", text: "loadLanesConfig();\n" }]);
  assert.deepEqual(unallowedHits(one, allowed), [], "恰在允许次数内：零违规");
  assert.deepEqual(staleAllowedEntries(one, allowed), [], "计数吻合：无失效条目");
  // 同一文件新增第二处 → 第二处红（以前"文件+规则"放行会漏掉）。
  const two = scanLaneReadSurfaces([{ path: "src/registry.js", text: "loadLanesConfig();\nreadLaneTraits();\n" }]);
  assert.deepEqual(unallowedHits(two, allowed).map(hitLabel), ["src/registry.js:2:1:laneReadDisk"],
    "允许文件里新增一处同类读法即红");
  // 同一行两个引用 = 两处出现（不再按行去重）。
  const sameLine = scanLaneReadSurfaces([
    { path: "src/registry.js", text: "loadLanesConfig(); loadLanesConfig();\n" },
  ]);
  assert.deepEqual(sameLine.map(hitLabel), [
    "src/registry.js:1:1:laneReadDisk",
    "src/registry.js:1:20:laneReadDisk",
  ], "同一行两个引用算两处");
  assert.deepEqual(unallowedHits(sameLine, allowed).map(hitLabel), ["src/registry.js:1:20:laneReadDisk"],
    "同行第二处同样被计数拦住");
  // 实际少于声明 → 失效条目红（名单不得比现实宽）。
  const stale = staleAllowedEntries(
    [{ path: "src/registry.js", rule: "laneReadDisk", line: 1, column: 1 }],
    [
      { path: "src/registry.js", counts: { laneReadDisk: 2 }, reason: "x" },
      { path: "src/dispatchResolution.js", counts: { laneReadDisk: 1 }, reason: "y" },
    ],
  );
  assert.deepEqual(stale.map((e) => `${e.path}:${e.rule}:${e.actual}/${e.expected}`), [
    "src/registry.js:laneReadDisk:1/2",
    "src/dispatchResolution.js:laneReadDisk:0/1",
  ], "次数少了/没出现的允许条目都被抓");
});

// ===== 行为钉：名册与车道画像的暂停说明来自同一份暂停映射 =====

test("同一句柄：workers[].dispatchHold 与车道视图/暂停映射同源（同一次逐行取值派生；275 批原话在 lanePolicy）", async () => {
  const lanesDoc = {
    ok: true, sha256: "ab".repeat(32), issues: [],
    lanes: [
      { id: "held-lane", backend: "claude-code", model: { id: "fixture-m" }, reasoning: {} },
      { id: "plain-lane", backend: "claude-code", model: { id: "fixture-m" }, reasoning: {} },
      // 车道 id 叫 constructor：暂停映射是 Map（或自有属性对象）——不能取到
      // 原型链上的函数。
      { id: "constructor", backend: "claude-code", model: { id: "fixture-m3" }, reasoning: {} },
    ],
  };
  const traitsResult = {
    state: "ok", path: null, sha256: "cd".repeat(32),
    scale: { "5": "a", "4": "b", "3": "c", "2": "d", "1": "e" },
    costTierScale: null, ownerRules: [],
    traits: {}, invalidIds: [], issues: [], observations: [],
  };
  const handle = registryFromDoc(
    {
      laneOverrides: { "held-lane": { cwd: "." }, "plain-lane": { cwd: "." }, constructor: { cwd: "." } },
      lanePolicy: {
        "held-lane": { dispatchHold: "夹具：暂停说明" },
        "constructor": { dispatchHold: "夹具：constructor 名" },
      },
    },
    lanesDoc,
    { laneTraits: traitsResult },
  );
  const holds = handle.dispatchHolds();
  const workers = await getRegistryInventory({ registry: handle });
  const held = workers.find((w) => w.id === "held-lane");
  const plain = workers.find((w) => w.id === "plain-lane");
  assert.equal(holds["held-lane"], "夹具：暂停说明");
  assert.equal(held.dispatchHold, holds["held-lane"], "名册的暂停说明=句柄暂停映射（同一份）");
  assert.equal(plain.dispatchHold, null, "无说明车道 → null");
  assert.equal(handle.laneById("held-lane").dispatchHold, holds["held-lane"], "车道画像行同源");
  assert.equal(holds.constructor, "夹具：constructor 名", "constructor 键取到自有值（不是原型函数）");
  assert.equal(laneDispatchHold(handle, "constructor"), "夹具：constructor 名", "laneDispatchHold 按自有属性判断");
  assert.equal(handle.laneById("constructor").dispatchHold, "夹具：constructor 名", "车道视图同源");
  // laneDispatchHold / dispatchHoldsByLane 从句柄取（不另扫车道表；不再接受原始表）。
  let calls = 0;
  const counted = { ...handle, dispatchHolds: () => { calls += 1; return handle.dispatchHolds(); } };
  assert.equal(laneDispatchHold(counted, "held-lane"), "夹具：暂停说明");
  assert.deepEqual(dispatchHoldsByLane(counted), holds);
  assert.equal(calls, 2, "两次取用都走句柄的暂停映射");
  assert.equal(laneDispatchHold(lanesDoc, "held-lane"), null, "原始车道表不再被接受（一处事实一个取法）");
});

test("车道事实句柄：车道表坏/缺失时画像与个人设定仍可用（只按车道表+私有层设定合成，不抛）", () => {
  const traitsResult = {
    state: "ok", path: null, sha256: "ef".repeat(32),
    scale: { "5": "a", "4": "b", "3": "c", "2": "d", "1": "e" },
    costTierScale: "成本档说明", ownerRules: [],
    traits: {}, invalidIds: [], issues: [], observations: [],
  };
  // 275 批：ownerRules/lanePolicy 是私有层个人设定——降级句柄经 personal 注入
  //（生产路径按 registryPath 宽松现读，此处直接注入同形状）。
  const personal = { ownerRules: ["夹具规则"], lanePolicy: { "held-lane": { dispatchHold: "夹具：暂停说明" } }, issues: [], infos: [] };
  const bad = { ok: false, sha256: "ff".repeat(32), issues: ["夹具：结构坏"], lanes: [] };
  const missing = { ok: true, sha256: null, issues: [], lanes: [] };
  for (const doc of [bad, missing]) {
    const handle = makeLaneFactsHandle(doc, { laneTraits: traitsResult, personal });
    assert.equal(handle.laneProfiles().state, "ok", "画像结果仍在（车道表坏不连累画像）");
    assert.equal(handle.laneProfiles().ownerRules[0], "夹具规则", "ownerRules 从私有层取");
    assert.deepEqual(handle.dispatchHolds(), {}, "表不可用 → 空暂停映射（不猜）");
    assert.doesNotThrow(() => handle.laneView());
    assert.doesNotThrow(() => handle.laneWiring("kimi"));
  }
  const usable = {
    ok: true, sha256: "aa".repeat(32), issues: [],
    lanes: [{ id: "held-lane", backend: "claude-code", model: { id: "m" }, reasoning: {} }],
  };
  const handle = makeLaneFactsHandle(usable, { laneTraits: traitsResult, personal });
  assert.equal(handle.dispatchHolds()["held-lane"], "夹具：暂停说明");
  assert.equal(handle.laneById("held-lane").dispatchHold, "夹具：暂停说明");
  assert.deepEqual(handle.laneWiring("held-lane"), {
    backend: "claude-code", model: { id: "m" }, cwd: ".",
  }, "未启用车道也按车道 wiring 合成（同一合成器）");
});

test("降级路径：注册表合成失败时退回车道事实句柄（带画像与私有层设定）——规则摘要/事实行不因注册表坏而降级", () => {
  const lanesDoc = {
    ok: true, sha256: "aa".repeat(32), issues: [],
    lanes: [{ id: "held-lane", backend: "claude-code", model: { id: "m" }, reasoning: {} }],
  };
  const traitsResult = {
    state: "ok", path: null, sha256: "bb".repeat(32),
    scale: { "5": "a", "4": "b", "3": "c", "2": "d", "1": "e" },
    costTierScale: "成本档说明", ownerRules: [],
    traits: {}, invalidIds: [], issues: [], observations: [],
  };
  // run_dispatch / consultService 的降级分支用的就是这种句柄（不是裸 {lanesDoc}）：
  // 画像与私有层个人设定（ownerRules/lanePolicy，275 批经 personal 注入；生产
  // 路径按 registryPath 宽松现读）随句柄一起在场，规则摘要给出条数而非降级形。
  const fallback = makeLaneFactsHandle(lanesDoc, {
    laneTraits: traitsResult,
    personal: { ownerRules: ["夹具规则一", "夹具规则二"], lanePolicy: {}, issues: [], infos: [] },
  });
  const laneRules = buildLaneRules({ handle: fallback });
  assert.equal(laneRules.ruleCount, 2, "规则条数按私有层给（不是 ruleCount:null 降级）");
  assert.ok(typeof laneRules.rulesHint === "string", "指针句在场");
  assert.ok(laneRules.now != null, "此刻快照在场");
  // 车道表本身坏 → 规则投影不可得 → 仍降级（不造默认值）。
  const badLanes = { ok: false, sha256: "cc".repeat(32), issues: ["夹具：结构坏"], lanes: [] };
  const badRules = buildLaneRules({ handle: makeLaneFactsHandle(badLanes, {
    laneTraits: traitsResult,
    personal: { ownerRules: ["夹具规则一", "夹具规则二"], lanePolicy: {}, issues: [], infos: [] },
  }) });
  assert.deepEqual(badRules, { ruleCount: null, rulesReason: "ownerRules 读不出或不合法", now: null },
    "车道表不可用 → 整字段降级（与旧版一致）");
});
test("继承属性名：无说明的 constructor 车道在严格与容错名册里都投影 dispatchHold:null（JSON 不丢字段）", async () => {
  const lanesDoc = {
    ok: true, sha256: "ab".repeat(32), issues: [],
    lanes: [
      { id: "constructor", backend: "claude-code", model: { id: "fixture-m" }, reasoning: {} },
      { id: "toString", backend: "claude-code", model: { id: "fixture-m2" }, reasoning: {} },
    ],
  };
  const handle = registryFromDoc(
    { laneOverrides: { constructor: { cwd: "." }, toString: { cwd: "." } } },
    lanesDoc,
  );
  const strict = await getRegistryInventory({ registry: handle });
  const tolerant = (await getRegistryInventoryWithIssues({ registry: handle })).agents;
  for (const workers of [strict, tolerant]) {
    for (const id of ["constructor", "toString"]) {
      const worker = workers.find((w) => w.id === id);
      assert.ok(worker, `名册里有 ${id}`);
      assert.equal(worker.dispatchHold, null, `${id}：继承属性名不得取到原型函数`);
      assert.ok(JSON.stringify(worker).includes('"dispatchHold":null'),
        `${id}：dispatchHold 字段必须保留（JSON 序列化后仍在）`);
    }
  }
});
test("暂停原话只校验一次：建句柄 + 取暂停映射 + 取车道视图，每条车道的原话各校验一次（275 批：来源=lanePolicy）", () => {
  // 计数 getter 夹具：任何一次 lanePolicy 条目读取都会让计数 +1。
  const counter = { reads: 0 };
  const lanePolicy = {
    held: { get dispatchHold() { counter.reads += 1; return "夹具：暂停说明"; } },
  };
  const plainLane = { id: "plain", backend: "claude-code", model: { id: "m2" }, reasoning: {} };
  const lanesDoc = { ok: true, sha256: "ab".repeat(32), issues: [], lanes: [
    { id: "held", backend: "claude-code", model: { id: "m1" }, reasoning: {} },
    plainLane,
  ] };
  // 建句柄：挂接时逐行取值一次。
  const handle = registryFromDoc({ lanePolicy, laneOverrides: { held: { cwd: "." }, plain: { cwd: "." } } }, lanesDoc);
  assert.equal(counter.reads, 1, "建句柄：带暂停说明的车道只校验一次");
  // 取暂停映射与取车道视图都消费同一份逐行结果，不重读字段。
  const holds = handle.dispatchHolds();
  const view = handle.laneView();
  assert.equal(counter.reads, 1, "取映射/取视图不重复读字段");
  assert.equal(holds.held, "夹具：暂停说明");
  assert.equal(view.rows.find((row) => row.id === "held").dispatchHold, "夹具：暂停说明");

  // 坏形状（纯空白）fail-to-null：同一次逐行取值里校验，不产生第二份读法。
  const badCounter = { reads: 0 };
  const badHandle = registryFromDoc(
    { lanePolicy: { bad: { get dispatchHold() { badCounter.reads += 1; return "  "; } } } },
    { ok: true, sha256: "cd".repeat(32), issues: [], lanes: [{ id: "bad", backend: "claude-code", model: { id: "m3" }, reasoning: {} }] },
  );
  assert.equal(badHandle.dispatchHolds().bad, undefined, "坏形状不进 id 级映射");
  assert.equal(badHandle.laneById("bad").dispatchHold, null, "坏形状 → null");
  assert.equal(badCounter.reads, 1, "坏形状也只校验一次");

  // 重复 id：两行同取该 id 的 lanePolicy 原话（按 id 一份，275 批语义）。
  const dupHandle = registryFromDoc(
    { lanePolicy: { dup: { dispatchHold: "夹具：重复甲" } } },
    { ok: true, sha256: "dd".repeat(32), issues: [], lanes: [
      { id: "dup", backend: "claude-code", model: { id: "a" }, reasoning: {} },
      { id: "dup", backend: "claude-code", model: { id: "b" }, reasoning: {} },
    ] },
  );
  const dupView = dupHandle.laneView();
  assert.deepEqual(dupView.rows.map((row) => row.dispatchHold), ["夹具：重复甲", "夹具：重复甲"],
    "重复 id：两行同取该 id 的 lanePolicy 原话");
  assert.deepEqual(dupHandle.dispatchHolds(), { dup: "夹具：重复甲" });
});