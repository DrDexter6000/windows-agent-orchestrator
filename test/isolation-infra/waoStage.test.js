// waoStage.test.js
//
// TD-83：Lead 阶段声明（stage）读写测试。声明让 Lead 走 pipeline 的进度
// 对用户/dashboard 可见——强制力是曝光不是拦截。
//
// idiom：临时 .wao/ + initWaoDir + addStage + 读回验证。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initWaoDir, getWaoDir } from "../../src/waoDir.js";
import { addStage, listStages, summarizeStages, STAGE_NUMBERS } from "../../src/waoStage.js";

async function makeInitWao() {
  const dir = await mkdtemp(join(tmpdir(), "wao-stage-"));
  await initWaoDir(dir, join(dir, ".wao"), join(dir, ".wao"));
  return dir;
}

test("TD-83: STAGE_NUMBERS 阶段号 SSOT 值钉（自 docs-consistency TD-83 代码值钉迁入）", () => {
  // 代码值钉归代码测试文件（TD-168 清扫）：docs-consistency 侧只保留 SKILL
  // 文面钉（提及 wao stage 入口 + 不复制阶段号）。
  assert.deepEqual(STAGE_NUMBERS, [1, 2, 3, 4, 5, 6], "waoStage.js 阶段号 SSOT 漂移");
});

test("TD-83: addStage 建正文(STAGE- 前缀 + 结构化 frontmatter) + 更新 map", async () => {
  const dir = await makeInitWao();
  try {
    const waoDir = getWaoDir(dir);
    const path = await addStage(waoDir, {
      stage: 1,
      task: "起草 /api/auth 接口契约",
      artifacts: ["docs/01-prd.md"],
      note: "验收标准: 401/403 区分",
    });
    // 正文存在且用 STAGE- 前缀（与 ADR 的 NNNN- 区分）
    assert.ok(existsSync(path), "正文文件应被创建");
    const fileName = path.split(/[\\/]/).pop();
    assert.match(fileName, /^STAGE-1-/, "阶段声明文件名用 STAGE-<n>- 前缀");
    // 结构化 frontmatter（供 dashboard 解析）
    const body = await readFile(path, "utf8");
    assert.match(body, /type: stage/, "正文含 type: stage frontmatter");
    assert.match(body, /stage: 1/, "正文含 stage frontmatter");
    assert.match(body, /task: /, "正文含 task frontmatter");
    // map 索引行用 STAGE 前缀标记（与 ADR 行视觉区分）
    // TD-91：STAGE 索引在 pipeline/map.md（不在 decisions/map.md）
    const map = await readFile(join(waoDir, "pipeline", "map.md"), "utf8");
    assert.match(map, /^STAGE \| 1 \|/m, "map 含 STAGE 索引行（含阶段号）");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("TD-83: stage 枚举校验——非法 stage 抛错（防跳号逃避 pipeline 门控）", async () => {
  const dir = await makeInitWao();
  try {
    const waoDir = getWaoDir(dir);
    // 合法枚举值都能写入
    for (const stage of STAGE_NUMBERS) {
      await addStage(waoDir, { stage, task: `阶段 ${stage}` });
    }
    const stages = await listStages(waoDir);
    assert.equal(stages.length, STAGE_NUMBERS.length, "每个合法 stage 各写一条");
    // 非法 stage 抛错（0/7/字符串/负数）
    for (const bad of [0, 7, -1, "1.5", "x"]) {
      await assert.rejects(
        () => addStage(waoDir, { stage: bad, task: "x" }),
        /stage 必须是/,
        `非法 stage ${bad} 必须被拒（防跳号/自造阶段）`
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("TD-83: 空 task 抛错（task 是可见性的核心，不能空）", async () => {
  const dir = await makeInitWao();
  try {
    const waoDir = getWaoDir(dir);
    await assert.rejects(
      () => addStage(waoDir, { stage: 1, task: "   " }),
      /task 不能为空/,
      "空 task 必须被拒"
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("TD-83: listStages 从 map 读回阶段声明（不读正文）", async () => {
  const dir = await makeInitWao();
  try {
    const waoDir = getWaoDir(dir);
    await addStage(waoDir, { stage: 1, task: "理解任务", artifacts: ["docs/spec.md"] });
    await addStage(waoDir, { stage: 3, task: "派发实现", artifacts: ["runs/run_xxx.jsonl"] });
    const stages = await listStages(waoDir);
    assert.equal(stages.length, 2, "列出 2 条阶段声明");
    assert.ok(stages.some((s) => s.stage === 1 && s.task.includes("理解")), "含阶段 1 声明");
    assert.ok(stages.some((s) => s.stage === 3), "含阶段 3 声明");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("TD-83: summarizeStages 聚合 declared 集合（供 dashboard 渲染阶段缺口）", async () => {
  const dir = await makeInitWao();
  try {
    const waoDir = getWaoDir(dir);
    // Lead 只走了阶段 1 和 3（跳了 2/4/5/6——典型"敷衍"模式）
    await addStage(waoDir, { stage: 1, task: "spec" });
    await addStage(waoDir, { stage: 3, task: "派工" });
    const summary = await summarizeStages(waoDir);
    assert.equal(summary.count, 2, "声明 2 个阶段");
    assert.ok(summary.declared.has(1), "阶段 1 已声明");
    assert.ok(summary.declared.has(3), "阶段 3 已声明");
    assert.ok(!summary.declared.has(2), "阶段 2 缺口（未声明）——dashboard 应显示 —");
    assert.ok(!summary.declared.has(6), "阶段 6 缺口（未声明）");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// TD-84：目标项目未 init（没有 .wao/）时，写入路径先自建 pipeline/，不再 ENOENT
// 崩溃；只读列表路径在目录缺失时返回空列表（不崩、不建文件）。
test("TD-84: 未 init 的空目录上 addStage 自建 pipeline/ 落盘；listStages 返回空", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wao-stage-uninit-"));
  try {
    const waoDir = join(dir, ".wao");
    assert.ok(!existsSync(waoDir), "夹具：目录里没有 .wao/");
    // 只读列表路径：缺失的 .wao/pipeline/ 不是错误，返回空列表。
    assert.deepEqual(await listStages(waoDir), [], "未 init 时 listStages 返回空列表");
    assert.equal((await summarizeStages(waoDir)).count, 0, "聚合同样返回空");
    assert.ok(!existsSync(waoDir), "只读路径不创建 .wao/");
    // 写入路径：自己建 .wao/pipeline/，正文与 map 索引都落盘。
    const path = await addStage(waoDir, { stage: 1, task: "未 init 项目上的阶段声明" });
    assert.ok(existsSync(path), "正文文件应被创建");
    assert.ok(path.startsWith(join(waoDir, "pipeline")), "正文落在 .wao/pipeline/ 下");
    const map = await readFile(join(waoDir, "pipeline", "map.md"), "utf8");
    assert.match(map, /^STAGE \| 1 \|/m, "map 索引同样落盘");
    const stages = await listStages(waoDir);
    assert.equal(stages.length, 1, "读回 1 条阶段声明");
    assert.equal(stages[0].stage, 1, "阶段号读回正确");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("TD-83/TD-91: STAGE- 在 pipeline/，ADR 在 decisions/，两者独立不混", async () => {
  const dir = await makeInitWao();
  try {
    const waoDir = getWaoDir(dir);
    // TD-91：ADR 进 decisions/，STAGE 进 pipeline/——不再混在一个目录
    const { addDecision } = await import("../../src/waoDecisions.js");
    await addDecision(waoDir, { title: "架构决策", body: "b" });
    await addStage(waoDir, { stage: 1, task: "阶段声明" });
    await addDecision(waoDir, { title: "第二条决策", body: "b2" });
    // decisions/ 只应有 ADR（NNNN-），不应有 STAGE-
    const decisionsFiles = readdirSync(join(waoDir, "decisions")).filter((f) => f.endsWith(".md") && f !== "map.md");
    const adrFiles = decisionsFiles.filter((f) => /^\d{4}-/.test(f));
    assert.equal(adrFiles.length, 2, "decisions/ 有 2 个 ADR");
    assert.equal(decisionsFiles.filter((f) => /^STAGE-/.test(f)).length, 0,
      "decisions/ 不应有 STAGE-（TD-91 已挪到 pipeline/）");
    // pipeline/ 应有 STAGE-
    const pipelineFiles = readdirSync(join(waoDir, "pipeline")).filter((f) => f.endsWith(".md") && f !== "map.md");
    assert.equal(pipelineFiles.filter((f) => f.startsWith("STAGE-")).length, 1, "pipeline/ 有 1 个 STAGE");
    // ADR 编号连续不受 STAGE 干扰
    assert.ok(adrFiles.some((f) => f.startsWith("0001-")), "ADR 0001 存在");
    assert.ok(adrFiles.some((f) => f.startsWith("0002-")), "ADR 0002 存在（编号未被打断）");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// 旧数据仍可存在：已退役的 DECL 正文与索引行可能还留在旧 .wao/pipeline/ 里。
// 读侧只按 STAGE 前缀取行——旧文件/旧行不影响 stage 列表、汇总与 dashboard 进度。
test("旧数据兼容: pipeline/ 里的历史 DECL 正文与 DECL 索引行不干扰 STAGE 读面", async () => {
  const dir = await makeInitWao();
  try {
    const waoDir = getWaoDir(dir);
    await addStage(waoDir, { stage: 2, task: "方案声明" });
    // 模拟旧资产：历史正文 + 往 map.md 追加旧索引行。
    const pipelineDir = join(waoDir, "pipeline");
    await writeFile(join(pipelineDir, "DECL-20260921T004247-旧声明.md"), "legacy", "utf8");
    const mapPath = join(pipelineDir, "map.md");
    const map = await readFile(mapPath, "utf8");
    await writeFile(mapPath, `${map}DECL | 旧声明 | high-constitutional-risk\n`, "utf8");

    const stages = await listStages(waoDir);
    assert.equal(stages.length, 1, "旧 DECL 索引行不计入 stage 列表");
    assert.equal(stages[0].stage, 2, "STAGE 行照常解析");
    const summary = await summarizeStages(waoDir);
    assert.equal(summary.count, 1, "旧 DECL 正文/索引行不计入阶段数");
    assert.deepEqual([...summary.declared].sort((a, b) => a - b), [2], "已声明阶段只有 2");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── 0065（0045 §1.2 终局）：panel.derived 形状闭集（core 只收纯数据）──────────
test("0065: panel.derived 形状校验——合法通过；未知键/坏 authorContext/缺 basis/无 seats 拒绝", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wao-stage-derived-shape-"));
  try {
    await mkdir(join(dir, "pipeline"), { recursive: true });
    const good = {
      seats: ["auditor"],
      derived: {
        authorContext: "derived", reviewedRunIds: ["run_x"], authors: [], seats: [],
        pairwise: [], authorAvoidanceViolations: [], basis: "seats=registry 当前配置事实；authors=run.started",
      },
    };
    await addStage(dir, { stage: 4, task: "合法派生形状", panel: good });

    const badKey = { seats: ["auditor"], derived: { ...good.derived, bogus: 1 } };
    await assert.rejects(addStage(dir, { stage: 4, task: "x", panel: badKey }), /panel\.derived 未知键 "bogus"/);

    const badCtx = { seats: ["auditor"], derived: { ...good.derived, authorContext: "maybe" } };
    await assert.rejects(addStage(dir, { stage: 4, task: "x", panel: badCtx }), /authorContext 必须在闭集/);

    const noBasis = { seats: ["auditor"], derived: { ...good.derived, basis: "" } };
    await assert.rejects(addStage(dir, { stage: 4, task: "x", panel: noBasis }), /basis 必须是非空字符串/);

    // 无 seats 的派生对象=错用（skip 分支无派生面）。
    await assert.rejects(
      addStage(dir, { stage: 4, task: "x", panel: { skipReason: "low_risk_small_task", derived: good.derived } }),
      /panel\.derived 只与 --panel-seats 同给/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
