// test/process/genReadmeLanes.test.js
//
// scripts/gen-readme-lanes.mjs（README 预置车道一览生成器）的单元回归：夹具车道表 → 期望块；
// 未知 backend 失败；版本缺失写 —；harness-inventory 用注入替身，不探本机、不读注册表、不联网。

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import {
  LANES_END,
  LANES_START,
  cleanVersion,
  collectLocalVersions,
  generateReadmeLanes,
  harnessName,
  laneModelName,
  laneVersionsFromRows,
  maskLanesBlock,
  readLanes,
  renderLanesBlock,
  spliceLanesBlock,
  testedOn,
} from "../../scripts/gen-readme-lanes.mjs";

const LANES = [
  { id: "glm-flash", backend: "zcode", model: { id: "bigmodel-api/GLM-5.3-Flash" } },
  { id: "astra", backend: "codex", model: { id: "gpt-6.3-astra" } },
  { id: "opus", backend: "claude-code", model: { id: "claude-opus-5-5" } },
];

test("型号：去掉最后一个 / 之前的部分，大小写原样；缺 model.id 失败", () => {
  assert.equal(laneModelName(LANES[0]), "GLM-5.3-Flash");
  assert.equal(laneModelName({ id: "x", model: { id: "a/b/C-1" } }), "C-1");
  assert.equal(laneModelName(LANES[1]), "gpt-6.3-astra");
  assert.throws(() => laneModelName({ id: "x", model: {} }), /model\.id missing/);
});

test("harness 名：固定映射，未知 backend 失败不猜", () => {
  assert.deepEqual(
    ["zcode", "kimi-web", "codex", "deepseek-acp", "claude-code", "minimax-code", "antigravity-cli"].map(harnessName),
    ["ZCode", "Kimi Code", "Codex CLI", "dsh", "Claude Code", "MiniMax Code", "Antigravity CLI"],
  );
  assert.throws(() => harnessName("brand-new"), /no harness name/);
  assert.throws(
    () => renderLanesBlock([{ id: "n", backend: "brand-new", model: { id: "m" } }], new Map(), "en"),
    /brand-new/,
  );
});

test("版本清洗：ZCode 取前三段，其余去掉多余前后缀，读不出 → null", () => {
  assert.equal(cleanVersion("zcode", "4.2.0.10870"), "4.2.0");
  assert.equal(cleanVersion("codex", "codex-cli 0.177.4"), "0.177.4");
  assert.equal(cleanVersion("claude-code", "2.1.347 (Claude Code)"), "2.1.347");
  assert.equal(cleanVersion("deepseek-acp", "1.2.3-rc.1"), "1.2.3-rc.1");
  assert.equal(cleanVersion("codex", null), null);
  assert.equal(cleanVersion("codex", "unknown"), null);
});

test("夹具车道表 → 期望块（英文；版本缺失写 —）", () => {
  const versions = new Map([["glm-flash", "4.2.0"], ["astra", null]]);
  assert.equal(renderLanesBlock(LANES, versions, "en"), [
    "<details>",
    "<summary>Preconfigured lanes (model + harness)</summary>",
    "",
    "Versions are the ones last verified on the maintainer's machine.",
    "",
    "| Lane | Model | Harness | Tested on |",
    "|---|---|---|---|",
    "| glm-flash | GLM-5.3-Flash | ZCode 4.2.0 | Windows, Linux |",
    "| astra | gpt-6.3-astra | Codex CLI — | Windows, Linux |",
    "| opus | claude-opus-5-5 | Claude Code — | Windows, Linux |",
    "",
    "</details>",
  ].join("\n"));
});

test("中文块：summary、说明句、表头按语言", () => {
  const block = renderLanesBlock(LANES.slice(0, 1), new Map([["glm-flash", "4.2.0"]]), "zh");
  assert.match(block, /<summary>预置车道（模型 \+ harness）<\/summary>/);
  assert.match(block, /\n版本是维护者本机最近一次验证时用的。\n/);
  assert.match(block, /\n\| 车道 \| 模型 \| harness \| 已测试平台 \|\n\|---\|---\|---\|---\|\n\| glm-flash \| GLM-5\.3-Flash \| ZCode 4\.2\.0 \| Windows, Linux \|\n/);
  assert.throws(() => renderLanesBlock(LANES, new Map(), "fr"), /unknown language/);
});

test("已测试平台按 harness 记：一家跑通，用它的车道都标上", () => {
  assert.equal(testedOn("codex"), "Windows, Linux");
  assert.equal(testedOn("antigravity-cli"), "Windows, Linux");
  assert.equal(testedOn("not-tried-elsewhere"), "Windows");
  for (const lane of readLanes(join(import.meta.dirname, "..", ".."))) {
    assert.equal(testedOn(lane.backend), "Windows, Linux", `${lane.id}：车道表里的 harness 都在 Linux 上跑过；改名要跟着改，新加的一家先去跑`);
  }
});

test("版本取行：先按席位，再按唯一 backend 行；多行同 backend 且无席位命中 → null", () => {
  const rows = [
    { backend: "zcode", seats: ["glm-flash"], localVersion: "4.2.0.10870" },
    { backend: "codex", seats: ["other"], localVersion: "codex-cli 0.177.4" },
    { backend: "claude-code", seats: ["x"], localVersion: "2.1.347 (Claude Code)" },
    { backend: "claude-code", seats: ["y"], localVersion: "2.0.0" },
  ];
  const got = laneVersionsFromRows(LANES, rows);
  assert.equal(got.get("glm-flash"), "4.2.0");
  assert.equal(got.get("astra"), "0.177.4", "该 backend 只有一行");
  assert.equal(got.get("opus"), null, "两行都不是它的席位，不猜");
  assert.equal(laneVersionsFromRows(LANES, []).get("astra"), null);
});

test("标记块：替换只动标记之间；标记缺失/不成对失败；掩码等长", () => {
  const text = `head\n${LANES_START}\nOLD\n${LANES_END}\ntail\n`;
  assert.equal(spliceLanesBlock(text, "NEW"), `head\n${LANES_START}\nNEW\n${LANES_END}\ntail\n`);
  assert.throws(() => spliceLanesBlock("no markers", "NEW"), /缺少标记/);
  assert.throws(() => spliceLanesBlock(`${LANES_START} only`, "NEW"), /各出现一次/);
  assert.throws(() => spliceLanesBlock(`${LANES_END} ${LANES_START}`, "NEW"), /之前/);
  assert.throws(() => spliceLanesBlock(`x ${LANES_START}\nOLD\n${LANES_END}\n`, "NEW"), /独占一行/, "标记与正文同行会被重写吞掉");
  assert.throws(() => spliceLanesBlock(`${LANES_START}\nOLD\n${LANES_END} y\n`, "NEW"), /独占一行/);
  const masked = maskLanesBlock(text);
  assert.equal(masked.length, text.length);
  assert.ok(!masked.includes("OLD") && masked.startsWith("head\n") && masked.endsWith("\ntail\n"));
  assert.equal(masked.split("\n").length, text.split("\n").length, "行号不变");
  assert.equal(maskLanesBlock("no markers OLD"), "no markers OLD");
});

test("generateReadmeLanes：两份 README 都重写；渲染失败时一个字节都不写", () => {
  const files = new Map([
    ["README.md", `a\n${LANES_START}\n${LANES_END}\n`],
    ["README.zh-CN.md", `b\n${LANES_START}\n旧\n${LANES_END}\n`],
  ]);
  const writes = [];
  const reads = [];
  const io = {
    readFile: (file) => { reads.push(file); return files.get(file); },
    writeFile: (file, text) => { writes.push(file); files.set(file, text); },
  };
  const rows = [{ backend: "zcode", seats: ["glm-flash"], localVersion: "4.2.0.1" }];
  const { changed } = generateReadmeLanes({ root: "unused", lanes: LANES, rows, ...io });
  assert.deepEqual(reads, ["README.md", "README.zh-CN.md"], "每份 README 只读一次");
  assert.deepEqual(changed, ["README.md", "README.zh-CN.md"]);
  assert.match(files.get("README.md"), /\| glm-flash \| GLM-5\.3-Flash \| ZCode 4\.2\.0 \|/);
  assert.match(files.get("README.zh-CN.md"), /\| 车道 \| 模型 \| harness \|/);
  // 再跑一次：内容不变，不重写。
  writes.length = 0;
  assert.deepEqual(generateReadmeLanes({ root: "unused", lanes: LANES, rows, ...io }).changed, []);
  assert.deepEqual(writes, []);
  // 中文版缺标记：先渲染的英文版也不能被写。
  files.set("README.md", `a\n${LANES_START}\n${LANES_END}\n`);
  files.set("README.zh-CN.md", "没有标记\n");
  assert.throws(() => generateReadmeLanes({ root: "unused", lanes: LANES, rows, ...io }), /缺少标记/);
  assert.deepEqual(writes, []);
  // 未知 backend：同样不写。
  const bad = [{ id: "n", backend: "brand-new", model: { id: "m" } }];
  assert.throws(() => generateReadmeLanes({ root: "unused", lanes: bad, ...io }), /brand-new/);
  assert.deepEqual(writes, []);
});

test("collectLocalVersions：只取 inventory 的 JSON 行，官方最新侧全部桩掉；退出码非 0 失败", async () => {
  let seen;
  const rows = await collectLocalVersions({
    stderr: { write() {} },
    inventoryFn: async (argv, deps) => {
      seen = { argv, deps };
      deps.stdout.write(JSON.stringify({ registry: "r", rows: [{ backend: "codex", localVersion: "codex-cli 0.1.2" }] }));
      return 0;
    },
  });
  assert.deepEqual(rows, [{ backend: "codex", localVersion: "codex-cli 0.1.2" }]);
  assert.deepEqual(seen.argv, ["--format", "json"]);
  assert.equal((await seen.deps.npmViewFn("pkg")).tags, null, "不查 npm");
  assert.equal((await seen.deps.manifestFn("url")).version, null, "不查更新清单");
  assert.equal(seen.deps.readUpdaterFn().conclusion, null, "不读更新器日志");
  await assert.rejects(
    collectLocalVersions({ stderr: { write() {} }, inventoryFn: async () => 1 }),
    /exited with 1/,
  );
  // 注册表路径按传入的仓库根解析（不按当前工作目录）；根下没有注册表就不传 --registry。
  const argvOf = async (existsFn) => {
    let argv;
    await collectLocalVersions({
      root: join("D:", "repo"),
      stderr: { write() {} },
      existsFn,
      inventoryFn: async (a, deps) => { argv = a; deps.stdout.write('{"rows":[]}'); return 0; },
    });
    return argv;
  };
  assert.deepEqual(await argvOf(() => true), ["--format", "json", "--registry", join("D:", "repo", "config", "agents.json")]);
  assert.deepEqual(await argvOf(() => false), ["--format", "json"]);
});

test("readLanes：经仓库的车道表读取入口取真实车道表；缺文件失败", () => {
  const root = join(import.meta.dirname, "..", "..");
  const lanes = readLanes(root);
  assert.ok(lanes.length > 0 && lanes.every((lane) => typeof lane.id === "string" && lane.model?.id), "真实车道表可读");
  // 指向没有车道表的目录：loadLanesConfig 的缺文件语义是空车道表，脚本不拿空表生成。
  assert.throws(() => readLanes(join(root, "no-such-dir")), /no lanes/);
});
