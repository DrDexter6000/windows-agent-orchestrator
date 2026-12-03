// docs-consistency.test.js
//
// SSOT 不变量守卫。本文件防止文档间重新漂移：
//   - 端口号、transcript 事件表、registry 角色、技术债编号 等
//     只允许有一个权威定义，其余位置必须与之一致。
//
// 规则（与 milestone-discipline.md §6.3 一致）：审计要逐文件，
// 这些断言把"逐文件核对"固化为可执行检查，防止回归。
//
// 文档上的测试只查什么、被保护的文字退役时怎么办，见 docs/ssot.md §4。

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
// TD-120 (2026-08-15): relationship guards derive counts from the code SSOT
// instead of hardcoding drifting literals.
import { TOOLS } from "../../src/mcp/toolSurface.js";
import { readUsageDocs, usagePageFiles } from "../_usageDocs.mjs";
import { CONTINUE_REJECTION_REASONS } from "../../src/application/runContinue.js";
import { CONTINUABLE_OFF_REASONS } from "../../src/application/runDispatch.js";
import {
  extractManualPointers,
  fenceMarkerOf,
  findManualPage,
  isPureFenceCloser,
  manualPointerCoverageMatches,
  readManualIndex,
  resolveManualSection,
} from "../../src/application/manual.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..", "..");

// 认证操作正文的唯一权威是 docs/certification-runbook.md；使用手册各原位只留
// 具名标题与单向链接（可达性由认证迁移守卫钉住）。
const CERT_RUNBOOK_DOC = "docs/certification-runbook.md";

/** 读取仓库内文件（相对 ROOT 的路径），返回字符串。
 * docs/usage.md 是使用手册的地图这一个文件；正向检查只读它保护的那一页
 * （docs/usage/<页>.md 或地图本身）。整本手册（地图加全部页）经 readManual()
 * 显式读取，供负向检查（某说法不得出现在手册任何地方）与覆盖整本的形状检查。 */
function read(rel) {
  return readFileSync(join(ROOT, rel), "utf8");
}

/** 整本使用手册：地图加 docs/usage/ 下的全部页。 */
function readManual() {
  return readUsageDocs(ROOT);
}

/** 生成层 docs/surface/mcp-tools.md 里某工具、某段（Input/Output）的字段名。
 * 生成层由 tools/list 与工具的输入/输出 schema 派生（字节由 docsSurface 守卫），
 * 字段名以它为权威——测试里不另抄一份名单。 */
function generatedFieldNames(toolName, part) {
  const gen = read("docs/surface/mcp-tools.md").replace(/\r\n/g, "\n");
  const start = gen.indexOf(`\n## ${toolName}\n`);
  assert.ok(start !== -1, `docs/surface/mcp-tools.md 缺 ${toolName} 节`);
  const next = gen.indexOf("\n## ", start + 1);
  const section = gen.slice(start, next === -1 ? undefined : next);
  const partAt = section.indexOf(`\n${part}:\n`);
  assert.ok(partAt !== -1, `${toolName} 节缺 ${part} 表`);
  const rows = section.slice(partAt).split("\n").filter((line) => line.startsWith("|"));
  return rows.slice(2).map((row) => splitRowCells(row)[0].trim());
}

/** 切 markdown 表格行单元格（跳过行首管道，丢弃行尾管道产生的空尾件）。
 * R23-A（2026-08-20）：code span（`...`）内的管道不作分隔符——TD 行内容常含
 * "a|b" 形状字面量（如 TD-63 偿还列的 reason:"no_rules"|"failed_before_scorecard"），
 * 裸 split 会把单元格切残、把内容片段误当"偿还于"列。
 * R23-A 补全（auditor F1）：只弹**一次**尾空件（行尾管道的必然产物）——while 循环
 * 会把"偿还于列真空"的空单元格连同尾件一起弹光，调用侧再取最后非空格就永远读到
 * 内容列，守卫对它唯一要抓的形状失明（10/91 行漏红实测）。调用侧同步去掉
 * `.filter(非空)`：空偿还列必须能被选中，才能被下方断言抓红。 */
function splitRowCells(line) {
  const masked = line.replace(/`[^`]*`/g, (span) => span.replaceAll("|", "\u0000"));
  const pieces = masked.split("|");
  const cells = pieces.slice(1).map((p) => p.replaceAll("\u0000", "|"));
  if (cells.length > 0 && cells[cells.length - 1].trim() === "") cells.pop();
  return cells;
}

function tier1Paths(actionId) {
  const row = read("docs/ssot.md").split(/\r?\n/)
    .find((line) => line.startsWith(`| \`${actionId}\` |`));
  if (!row) return [];
  return [...splitRowCells(row)[2].matchAll(/`([^`]+)`/g)].map((m) => m[1]);
}

const EXPECTED_M12_AUTHORITY_PATHS = Object.freeze([
  "docs/01-prd.md",
  "docs/02-architecture.md",
  "README.md",
  "SKILL.md",
  ".wao/decisions/0018-wao-mechanical-containment-no-auto-supervision.md",
]);

test("mN-audit 已归档到 docs/archive/，不得再以旧路径 docs/m6-audit.md 出现", () => {
  // A2（归档）：m0~m6-audit 是里程碑历史快照，归入 docs/archive/ 过程类别。
  // 旧路径不得再有同名文件（避免双份并存漂移）。
  assert.ok(!existsSync(join(ROOT, "docs", "m6-audit.md")),
    "docs/m6-audit.md 仍存在于旧路径（应已归档到 docs/archive/）");
  assert.ok(existsSync(join(ROOT, "docs", "archive", "m6-audit.md")),
    "docs/archive/m6-audit.md 不存在（归档未完成）");
});

test("docs/archive/ 必须有 README 标注冻结（过程类别的地图文件）", () => {
  // SSOT §1.4：archive 是过程类别子目录，按"文件夹+地图文件"规范必须有 README。
  // README 必须声明"非现行契约源"并指向当前契约（02-architecture / tech-debt）。
  assert.ok(existsSync(join(ROOT, "docs", "archive", "README.md")),
    "docs/archive/README.md 不存在（过程类别子目录缺地图文件）");
  const readme = read("docs/archive/README.md");
  assert.ok(/冻结|历史快照|非现行契约/.test(readme),
    "docs/archive/README.md 未声明冻结/历史快照性质");
  assert.ok(/02-architecture\.md|tech-debt\.md/.test(readme),
    "docs/archive/README.md 未指向当前契约源");
});

test("面向 agent 的文档命令调用形式必须统一为 `npm run cli --`，不得出现裸 `node .../src/cli.js <真命令>`", async () => {
  // 命令形式的权威源是 package.json 的 cli script（`npm run cli` 入口）；真命令闭集
  // 取 cliHelp 的 COMMAND_NAMES——两边都不手抄。
  // 违规：`node src/cli.js run ...` / `node <WAO>/src/cli.js wao init`（真命令直接调）。
  // 合法保留：(a) `node src/cli.js help`/`--help`（version guard 豁免 help，合法直调）；
  //          (b) 解释性"不要直调"注记（`do not call node src/cli.js` / `不要直接 ...`）。
  const pkg = JSON.parse(read("package.json"));
  const cliScript = pkg.scripts?.cli;
  assert.ok(typeof cliScript === "string" && cliScript.trim().length > 0,
    "package.json 缺 cli script——命令形式没有权威源");
  const entry = cliScript.split(/\s+/).filter((token) => /cli\.js$/.test(token)).pop();
  assert.ok(entry, `package.json 的 cli script 里读不到 CLI 入口：${cliScript}`);
  const { COMMAND_NAMES } = await import("../../src/cliHelp.js");
  assert.ok(COMMAND_NAMES.length > 0, "COMMAND_NAMES 为空（真命令闭集没有权威源）");
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const entryPattern = entry.replace(/\\/g, "/").split("/").map(escape).join("[\\\\/]");
  const FILES = [
    "AGENT_ONBOARDING.md",
    "SKILL.md",
    "README.md",
    "docs/usage.md",
    "docs/troubleshooting.md",
    "docs/smoke-guide.md",
    // 迁出的命令正文（smoke/reliability/prune）落在认证 runbook，命令形式扫描
    // 随之纳入新文件。
    CERT_RUNBOOK_DOC,
  ];
  // 命中：node [可选路径/]src/cli.js 后紧跟一个真命令（中间允许空格）。
  // 不命中：help/--help（豁免，不在 COMMAND_NAMES）、以及否定语境。
  const VIOLATION = new RegExp(
    `node\\b[^\\n]*?${entryPattern}\\s+(${COMMAND_NAMES.map(escape).join("|")})\\b`, "i");

  for (const f of FILES) {
    assert.ok(existsSync(join(ROOT, f)), `${f} 不存在（命令形式扫描面的指针）`);
    // 负向扫描：使用手册按整本读，各页同样不得出现裸直调。
    const txt = f === "docs/usage.md" ? readManual() : read(f);
    const m = txt.match(VIOLATION);
    assert.ok(!m,
      `${f} 出现裸 \`${m?.[0]}\` 直调（${m?.[1]} 是真命令）。` +
      `面向 agent 的文档命令必须统一用 \`npm run cli -- <command>\`（v22 shim）：` +
      `系统默认 node 常是 v24，裸 \`node .../src/cli.js <真命令>\` 会被 version guard 拒。`
    );
  }
});

test("SKILL.md 不维护第三份事件清单；文档只指向生成清单，不维护事件表", () => {
  // 事件清单真值源 = src/transcriptEvents.js 登记表；生成层产出
  // docs/surface/transcript-events.md（行集=登记表由 transcriptEventRegistry
  // 守卫钉，字节新鲜度由 docsSurface-1 钉）。architecture §3.2 与 usage
  // transcript 页已改为指针，不得回退成手写表。
  const skill = read("SKILL.md");
  const arch = read("docs/02-architecture.md");
  const usageTranscript = readFileSync(join(ROOT, "docs", "usage", "transcript.md"), "utf8");
  for (const [label, text] of [["architecture §3.2", arch], ["usage transcript 页", usageTranscript]]) {
    assert.ok(
      text.includes("docs/surface/transcript-events.md"),
      `${label} 必须指向生成清单 docs/surface/transcript-events.md`,
    );
    assert.doesNotMatch(
      text,
      /^\|\s*(?:\*\*)?`(?:run|session|prompt|scorecard|messages|acceptance|workflow)\.[a-z_.]+`/m,
      `${label} 不得回退成手写事件表（一行一事件的形状即第三份清单）`,
    );
  }
  assert.ok(
    arch.includes("src/transcriptEvents.js"),
    "architecture §3.2 必须指向登记表真值源 src/transcriptEvents.js",
  );
  assert.ok(
    usageTranscript.includes("docs/surface/transcript-events.md"),
    "usage transcript 页必须指向生成清单",
  );
  // SKILL 不得再维护并行全量表（不得同时列 run.rerun 与 run.event 等做"完整清单"）。
  // 允许 SKILL 提及个别事件名，但不得做成"事件表"。用一个代理信号：
  // SKILL 若含 usage 不指向，且同时出现 4+ 个 run.* 事件名 → 视为并行表。
  const skillEvents = (skill.match(/run\.[a-z_]+/g) || []);
  const uniqueSkillEvents = [...new Set(skillEvents)];
  // 6 是宽松上限（命令示例里自然会出现 run.completed 等少数）；完整表会到 10+。
  assert.ok(
    uniqueSkillEvents.length < 10 || /usage\.md|详见|see docs\/usage/.test(skill),
    `SKILL.md 维护了 ${uniqueSkillEvents.length} 个 run.* 事件（疑似并行事件表），应指向 usage.md`
  );
});

test("R4 只读 run：dispatch 页声明链路记录 run.read_only_declared 正向锚", async () => {
  // 只读声明的 durable 事件名以登记表为源（src/transcriptEvents.js）；生成层
  // docs/surface/transcript-events.md 是它的人读投影（字节由 docsSurface 钉）。
  // 操作页的锚是派发页的"声明 → 强制隔离 → 观察"链路里点到的那个登记事件。
  const dispatch = readFileSync(join(ROOT, "docs", "usage", "dispatch.md"), "utf8");
  const { TRANSCRIPT_EVENT_TYPES } = await import("../../src/transcriptEvents.js");
  const declared = TRANSCRIPT_EVENT_TYPES.filter((type) => type.endsWith(".read_only_declared"));
  assert.equal(declared.length, 1, `登记表应恰有一个只读声明事件（实际 ${JSON.stringify(declared)}）`);
  for (const event of declared) {
    assert.ok(
      dispatch.includes(event),
      `docs/usage/dispatch.md 声明链路缺登记事件 ${event}`,
    );
  }
});

// runs verify-commit 的采纳协议节：节存在（指针）＋承载命令是真实 runs 子命令（代码取值）。
test("使用手册交付页：采纳协议节钉 runs verify-commit 承载边界句", async () => {
  const delivery = read("docs/usage/delivery.md");
  const heading = "## 验证失败采纳协议";
  const start = delivery.indexOf(heading);
  assert.ok(start !== -1, "docs/usage/delivery.md 缺验证失败采纳协议节");
  const nextSection = delivery.indexOf("\n## ", start + 1);
  const section = delivery.slice(start, nextSection === -1 ? undefined : nextSection);
  // 命令名从代码取：`runs verify-commit` 必须是真实子命令，节里记的也就是它。
  const { RUNS_SUBCOMMANDS } = await import("../../src/commands/runs.js");
  const sub = RUNS_SUBCOMMANDS.find((name) => name === "verify-commit");
  assert.ok(sub, `runs 没有 verify-commit 子命令（RUNS_SUBCOMMANDS：${RUNS_SUBCOMMANDS.join("/")}）`);
  assert.ok(
    section.includes(`runs ${sub}`),
    `采纳协议节必须记载 runs ${sub} 承载命令`,
  );
});

test("troubleshooting.md 存在且 SKILL.md 指向它（运维诊断层）", () => {
  // troubleshooting.md 是按需读取的诊断层，SKILL pitfalls 末尾必须指向它。
  const ts = read("docs/troubleshooting.md");
  assert.ok(ts.length > 500, "docs/troubleshooting.md 太短或缺失");
  // 必须含症状索引 + 各故障域（provider/cli/cwd/runs）
  assert.ok(/快速索引/.test(ts), "troubleshooting.md 缺快速索引");
  assert.ok(/provider 故障/.test(ts), "troubleshooting.md 缺 provider 章节");
  // SKILL 必须指向 troubleshooting
  const skill = read("SKILL.md");
  assert.ok(/troubleshooting\.md/.test(skill), "SKILL.md 未指向 troubleshooting.md");
});

test("tier-1 清单单源：ssot 表在场，AGENTS 只指针，M12 authority 从同表派生", () => {
  const a = read("AGENTS.md");
  assert.ok(!/## Project structure/.test(a), "AGENTS.md 不应维护 Project structure 副本");
  const readStart = a.indexOf("## Read Before Changes");
  const readSection = a.slice(readStart, a.indexOf("\n## ", readStart + 1));
  assert.match(readSection, /docs\/ssot\.md.*§0\.1/s, "AGENTS.md Read Before Changes 必须指向 ssot §0.1");
  for (const copied of ["docs/02-architecture.md", "docs/roadmap.md", "docs/milestone-discipline.md", "docs/usage.md", "docs/troubleshooting.md"]) {
    assert.ok(!readSection.includes(copied), `AGENTS.md 不得复制 tier-1 清单成员 ${copied}`);
  }

  for (const id of ["repo-change", "worker-repo-change", "m12-containment", "contract-edit", "user-first-use", "user-config", "user-troubleshoot", "user-daily", "harness-certify", "seat-certify", "owner-decide"])
    assert.ok(tier1Paths(id).length > 0, `docs/ssot.md tier-1 表缺行动面 ${id}`);
  // 认证两面（2026-09-21 双层认证落地）：新增行动面的指针必须是活的——两层认证
  // 机制已存在而 §0.1 零路由是实际发生过的状态（本次登记前 ssot.md 对
  // component-check / reliability 零命中）；死指针与 TD-178 同族。
  // owner-decide 同规矩：所列每个文件都必须真实存在。
  for (const id of ["harness-certify", "seat-certify", "owner-decide"])
    for (const rel of tier1Paths(id))
      assert.ok(existsSync(join(ROOT, rel)), `${id} tier-1 路径不存在：${rel}`);
  for (const rel of tier1Paths("m12-containment"))
    assert.ok(existsSync(join(ROOT, rel)), `m12-containment tier-1 路径不存在：${rel}`);
  // 第 79 批 A3：worker 阅读行同规矩——行内反引号路径必须真实存在，死指针与
  // owner-decide/harness-certify 同族。
  for (const rel of tier1Paths("worker-repo-change"))
    assert.ok(existsSync(join(ROOT, rel)), `worker-repo-change tier-1 路径不存在：${rel}`);
  assert.deepEqual(M12_AUTHORITY_PATHS, EXPECTED_M12_AUTHORITY_PATHS,
    "m12-containment tier-1 行必须精确保留四份 live authority + ADR-0018；删、增、换序都应红");
});

// architecture §0 的「改动→阅读索引」是 repo-change 按改动读的路由表：索引点名
// 的节号/粗体小标题/触发路径任何一条失真，读的人就会被指向不存在的节。关系检查
// 只断言"点名的目标存在"，不断言各行的内容值（谁该读什么由文档自己维护）。
test("architecture §0 阅读索引：点名的节号、粗体小标题与路径都真实存在", () => {
  const arch = read("docs/02-architecture.md");
  // §0 正文 = "## 0. " 标题到下一个 "## " 标题之间；索引表 = 其中以 "|" 开头的行。
  const zeroStart = arch.indexOf("\n## 0. ");
  const zeroEnd = arch.indexOf("\n## ", zeroStart + 1);
  const rows = arch.slice(zeroStart, zeroEnd).split("\n").filter((l) => l.startsWith("|"));
  assert.ok(rows.length >= 5, "architecture §0 缺「改动→阅读索引」表");
  // 编号标题清单（## N. / ### N.M / #### N.Ma）；§4.10 不得因前缀撞上 §4.1 而混过。
  const headingNums = [...arch.matchAll(/^#{2,4} (\d+(?:\.[0-9A-Za-z]+)?)?\.?\s/gm)].map((m) => m[1]);

  /** 编号 num 的节正文：从其标题行末到下一个同级或更高级标题之前。 */
  function sectionBody(num) {
    for (const m of arch.matchAll(/^(#{2,4}) (\d+(?:\.[0-9A-Za-z]+)?)?\.?\s.*$/gm)) {
      if (m[2] !== num) continue;
      const after = arch.slice(m.index + m[0].length);
      const next = after.match(new RegExp(`^#{1,${m[1].length}} `, "m"));
      return next ? after.slice(0, next.index) : after;
    }
    return null;
  }

  for (const row of rows) {
    for (const [, num] of row.matchAll(/§(\d+(?:\.\d+)?)/g))
      assert.ok(headingNums.includes(num), `阅读索引点名 §${num}，architecture 无此编号标题`);
    // §N「标题」「标题」…：一串粗体小标题只在首个前标 §N，每个都必须出现在 §N 节
    // 正文里；未挂在任何 §N 下的孤悬标题也抓（否则它逃过正文核对）。
    const rowTitles = row.match(/「[^」]+」/g)?.length ?? 0;
    let checkedTitles = 0;
    for (const [, num, run] of row.matchAll(/§(\d+(?:\.\d+)?)((?:「[^」]+」)+)/g)) {
      const body = sectionBody(num);
      assert.ok(body !== null, `阅读索引点名 §${num}，architecture 无此编号标题`);
      for (const [, title] of run.matchAll(/「([^」]+)」/g)) {
        checkedTitles += 1;
        assert.ok(body.includes(`**${title}`), `§${num} 正文找不到粗体小标题「${title}」（粗体须以它开头）`);
      }
    }
    assert.equal(checkedTitles, rowTitles,
      "阅读索引存在未挂在 §N 下的「标题」——每个粗体小标题都要指明所属节");
    // 反引号触发路径（含 "/" 的才算路径）：剥掉 /**、/* 与尾斜杠后必须存在。
    for (const [, raw] of row.matchAll(/`([^`]+)`/g)) {
      if (!raw.includes("/")) continue;
      const p = raw.replace(/\/\*\*$/, "").replace(/\/\*$/, "").replace(/\/+$/, "");
      assert.ok(p.length > 0 && existsSync(join(ROOT, p)), `阅读索引触发路径不存在：${raw}`);
    }
  }
});

test("AGENTS.md 不得用旧的 claude_worker/codex_worker 角色名（已角色化）", () => {
  const a = read("AGENTS.md");
  // 车道名是配置键（见 config/lanes.json），角色经 --role 选择。
  // AGENTS.md 不得再引用旧命名作"角色示例"。
  assert.ok(
    !/claude_worker|codex_worker/.test(a),
    "AGENTS.md 仍引用旧角色名 claude_worker/codex_worker（车道名见 config/lanes.json，或 npm run cli -- wao lanes）"
  );
});

test("面向 lead/user 的入口文档不得再使用旧 worker 示例名", () => {
  const files = [
    "README.md",
    "SKILL.md",
    "docs/usage.md",
    "docs/smoke-guide.md",
    "docs/troubleshooting.md",
    "docs/02-architecture.md",
    "docs/team-roles.md",
    "AGENT_ONBOARDING.md",
    // 迁出的旧 worker 名正文落在认证 runbook，扫描随之纳入新文件。
    CERT_RUNBOOK_DOC,
  ];
  // 示例名的闭集是现行车道表（config/lanes.json），名单不再手抄：入口文档里
  // `npm run cli -- run <name>` 的具体示例必须用现行车道名，旧席位名自然出局。
  const laneIds = new Set((JSON.parse(read("config/lanes.json")).lanes ?? []).map((lane) => lane.id));
  assert.ok(laneIds.size > 0, "车道表为空（示例名闭集没有权威源）");
  const examples = [];
  for (const file of files) {
    assert.ok(existsSync(join(ROOT, file)), `${file} 不存在（入口文档扫描面的指针）`);
    // 负向扫描：使用手册按整本读，各页同样不得引用旧 worker 示例名。
    const txt = file === "docs/usage.md" ? readManual() : read(file);
    for (const m of txt.matchAll(/npm run cli -- run ([a-z][a-z0-9-]*)/g)) {
      examples.push({ file, id: m[1] });
    }
  }
  assert.ok(examples.length > 0, "入口文档缺具体 run 示例（守卫空转）");
  for (const { file, id } of examples) {
    assert.ok(
      laneIds.has(id),
      `${file} 的 run 示例名 ${id} 不是现行车道——示例应使用 config/lanes.json 的车道名`,
    );
  }
});

test("AGENT_ONBOARDING.md 最小安装闭环必须使用现行车道名和显式 cwd/registry", async () => {
  const txt = read("AGENT_ONBOARDING.md");
  // run 示例名与 registry 缺省值都取代码/配置现值：车道闭集来自车道表，
  // `--cwd` 类 flag 来自 cliHelp 的用法页，默认 registry 来自 config/default.json。
  const laneIds = new Set((JSON.parse(read("config/lanes.json")).lanes ?? []).map((lane) => lane.id));
  const { RUN_USAGE_TEXT } = await import("../../src/cliHelp.js");
  const flags = [...new Set([...RUN_USAGE_TEXT.matchAll(/--[a-z][\w-]*/g)].map((m) => m[0]))];
  assert.ok(flags.includes("--cwd"), "RUN_USAGE_TEXT 缺 --cwd flag");
  assert.ok(flags.includes("--registry"), "RUN_USAGE_TEXT 缺 --registry flag");
  const defaultRegistry = JSON.parse(read("config/default.json")).registry;
  assert.ok(typeof defaultRegistry === "string" && defaultRegistry.length > 0,
    "config/default.json 缺 registry 缺省值");
  const runTargets = [...txt.matchAll(/npm run cli -- run ([a-z][a-z0-9-]*)/g)].map((m) => m[1]);
  assert.ok(runTargets.length > 0, "onboarding 缺具体派发示例（守卫空转）");
  for (const id of runTargets) {
    assert.ok(laneIds.has(id), `onboarding 示例名 ${id} 不在现行车道闭集（config/lanes.json）`);
  }
  for (const flag of ["--cwd", "--registry"]) {
    assert.ok(txt.includes(flag), `onboarding 最小闭环必须显式传 ${flag}`);
  }
  assert.ok(txt.includes(defaultRegistry),
    `onboarding 最小闭环必须显式指向默认 registry ${defaultRegistry}`);
  const h2s = [...txt.matchAll(/^## 4\./gm)];
  assert.equal(h2s.length, 1, "onboarding 不应有重复的 ## 4 章节编号");
});

// playbook catalog 是 MCP resources（wao://playbooks），固定 fail-closed 错误文案
// 必须是 resource 取向（summary/detail），绝不复现已移除的工具名。本守卫把手册
// results 页绑定到 src/mcp/server.js 的运行时常量：从 server 源码（SSOT）读出
// 常量值，断言文档记载的恰是这些字符串，且已移除的工具名在手册与运行时都不复存。
test("playbook resources 固定错误文案与 server.js 运行时常量绑定（使用手册 results 页，无漂移）", () => {
  const server = read("src/mcp/server.js");
  const results = read("docs/usage/results.md");
  // Extract the runtime constant values (the SSOT) from server.js source.
  const summaryErr = server.match(/PLAYBOOK_SUMMARY_ERROR_TEXT\s*=\s*"([^"]*)"/)?.[1];
  const detailErr = server.match(/PLAYBOOK_DETAIL_ERROR_TEXT\s*=\s*"([^"]*)"/)?.[1];
  assert.ok(summaryErr, "src/mcp/server.js must define PLAYBOOK_SUMMARY_ERROR_TEXT");
  assert.ok(detailErr, "src/mcp/server.js must define PLAYBOOK_DETAIL_ERROR_TEXT");
  // Documented vocabulary must equal the runtime constants exactly (no drift).
  assert.ok(results.includes(summaryErr),
    `docs/usage/results.md must document the summary resource fixed error "${summaryErr}"`);
  assert.ok(results.includes(detailErr),
    `docs/usage/results.md must document the detail resource fixed error "${detailErr}"`);
  // The removed tool-named vocabulary must not survive in doc or runtime.
  assert.ok(!/playbook_list failed|playbook_get failed/.test(server),
    "server.js must not emit removed-tool error names (playbook_list/playbook_get failed)");
  assert.ok(!/playbook_list failed|playbook_get failed/.test(readManual()),
    "使用手册不得记载已移除工具的错误名（playbook_list/playbook_get failed）");
});

// 使用手册 transcript 页把交付终态的闭集词汇（completionMarker 值、
// no_effect↔completed_empty 配对、delivery_failed 终态原因、ALERTS.log 路径）绑定到
// runtime SSOT：从源码常量提取真值，断言文档记录的恰是它们；任一侧漂移即红。
test("使用手册 transcript 页：交付终态闭集词汇绑定到 runtime SSOT（无漂移）", () => {
  const transcriptPage = read("docs/usage/transcript.md");
  // SSOT 1：DONE_MARKERS（src/runEvent.js）——completionMarker 的闭集。
  const doneMarkersSrc = read("src/runEvent.js")
    .match(/export const DONE_MARKERS = Object\.freeze\(\[([^\]]*)\]\)/)?.[1];
  assert.ok(doneMarkersSrc, "src/runEvent.js must define DONE_MARKERS");
  const doneMarkers = [...doneMarkersSrc.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(doneMarkers.length > 0, "DONE_MARKERS must be a non-empty closed set");
  for (const marker of doneMarkers) {
    assert.ok(transcriptPage.includes(`"${marker}"`),
      `docs/usage/transcript.md 必须记录 completionMarker 闭集成员 "${marker}"`);
  }
  // SSOT 2：NO_EFFECT_DIAGNOSIS_CODES（src/diagnosis.js）——no_effect 类目的合法码，
  // 且与 DONE_MARKERS 共享同一真值（category=no_effect ↔ code=<marker>）。
  const noEffectCodesSrc = read("src/diagnosis.js")
    .match(/export const NO_EFFECT_DIAGNOSIS_CODES = Object\.freeze\(\[([^\]]*)\]\)/)?.[1];
  assert.ok(noEffectCodesSrc, "src/diagnosis.js must define NO_EFFECT_DIAGNOSIS_CODES");
  const noEffectCodes = [...noEffectCodesSrc.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  for (const code of noEffectCodes) {
    assert.ok(doneMarkers.includes(code),
      `NO_EFFECT_DIAGNOSIS_CODES 成员 "${code}" 必须同时是 DONE_MARKERS 成员（配对纪律）`);
    assert.ok(transcriptPage.includes(`code=${code}`),
      `docs/usage/transcript.md 必须记录 no_effect ↔ code=${code} 配对`);
  }
  assert.ok(transcriptPage.includes("category=no_effect"),
    "docs/usage/transcript.md 必须以 category=no_effect 表述诊断类目");
  // SSOT 3：STATE_CHANGE_REASONS（src/transcript.js）——打包失败的终态原因名。
  const reasonsSrc = read("src/transcript.js")
    .match(/const STATE_CHANGE_REASONS = Object\.freeze\(\[([\s\S]*?)\]\);/)?.[1];
  assert.ok(reasonsSrc, "src/transcript.js must define STATE_CHANGE_REASONS");
  const reasons = [...reasonsSrc.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(reasons.includes("delivery_failed"),
    "STATE_CHANGE_REASONS 必须含 delivery_failed（文档已钉该词，移除即双红）");
  assert.ok(/reason=`delivery_failed`/.test(transcriptPage),
    "docs/usage/transcript.md 必须写 reason=`delivery_failed`");
  // SSOT 4：alerts.js 默认告警日志路径。
  const alertLog = read("src/alerts.js").match(/const logPath = opts\.logPath \?\? "([^"]+)"/)?.[1];
  assert.ok(alertLog, "src/alerts.js must define the default ALERTS log path");
  assert.ok(transcriptPage.includes(`\`${alertLog}\``),
    `docs/usage/transcript.md 必须按 runtime 默认值记录告警日志路径 \`${alertLog}\``);
});

test("PRD 顶部不得再自称第一稿；状态权威必须指向 roadmap", () => {
  const prd = read("docs/01-prd.md");
  const head = prd.slice(0, 1000);
  assert.ok(!/第一稿|待用户 review|待写/.test(head), "PRD 顶部仍是早期第一稿状态");
  assert.ok(/roadmap\.md/.test(head), "PRD 顶部未指向 roadmap.md 作为当前进度权威源");
});

test("历史 dispatch NO-GO 记录必须显式标注已被新认证结果取代", () => {
  const review = read("docs/research/09-dispatch-readiness-review.md");
  const head = review.slice(0, 1200);
  assert.ok(/superseded|已取代|已过期|历史记录/i.test(head), "09-dispatch-readiness-review 未在开头标注 NO-GO 已是历史记录");
  assert.ok(/10-runtime-driver-comparison|roadmap|reliability-summary/.test(head), "09-dispatch-readiness-review 未指向当前认证/状态权威");
});

test("历史 SSOT 审计和 M7 phase 文档必须归档，不得继续作为 docs 根目录活文档", () => {
  assert.ok(!existsSync(join(ROOT, "docs", "docs-ssot-audit.md")),
    "docs/docs-ssot-audit.md 仍在 docs 根目录；过程审计应归档到 docs/archive/");
  assert.ok(existsSync(join(ROOT, "docs", "archive", "docs-ssot-audit.md")),
    "docs/archive/docs-ssot-audit.md 不存在");

  assert.ok(!existsSync(join(ROOT, "docs", "m7-phases.md")),
    "docs/m7-phases.md 仍在 docs 根目录；M7 已完成，应归档为历史 phase 计划");
  assert.ok(existsSync(join(ROOT, "docs", "archive", "m7-phases.md")),
    "docs/archive/m7-phases.md 不存在");

  const archiveReadme = read("docs/archive/README.md");
  assert.ok(/m7-phases\.md/.test(archiveReadme), "docs/archive/README.md 未列出 m7-phases.md");
  assert.ok(/docs-ssot-audit\.md/.test(archiveReadme), "docs/archive/README.md 未列出 docs-ssot-audit.md");
});



test("config/lanes.json 车道的 backend/model/effort 完整且落在 runtime 闭集（四轴唯一出处）", async () => {
  // 第 160 批：模板退役——四轴事实唯一出处是车道表。每条车道经合成器的
  // composeLaneEntry（wiring + 空覆盖）得到生效条目形状，再过 backend policy 与
  // normalizeAgent 的闭集校验（与派发/认证同一权威）。
  const { KNOWN_BACKENDS, REASONING_EFFORTS, normalizeAgent, composeLaneEntry } = await import("../../src/registry.js");
  const { backendFor } = await import("../../src/backends/factory.js");
  const lanes = JSON.parse(read("config/lanes.json")).lanes ?? [];
  assert.ok(lanes.length >= 8, `车道表应含 ≥8 条车道（实际 ${lanes.length}）`);
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({}) });
  for (const lane of lanes) {
    assert.ok(KNOWN_BACKENDS.includes(lane.backend), `${lane.id}.backend 必须落在 KNOWN_BACKENDS 闭集`);
    assert.ok(typeof lane.model?.id === "string" && lane.model.id.trim(), `${lane.id}.model.id 必须非空`);
    if (lane.backend === "deepseek-acp") {
      assert.ok(typeof lane.model?.providerID === "string" && lane.model.providerID.trim(),
        `${lane.id}.model.providerID 必须非空（ACP model 值=provider/model 二元组）`);
    }
    // 合成器补 cwd 缺省 "."——车道的生效形状必须能过 normalizeAgent。
    // 车道表只写仓库事实；zcode 的 binary / kimi 的 serveUrl 是本机值（laneOverrides）。
    // 本用例只验证四轴形状：合成时补上最小机器值，让生效条目能过 normalizeAgent。
    const machine = lane.backend === "zcode"
      ? { binary: "C:/zcode/zcode.cjs" }
      : (lane.backend === "kimi-web" ? { serveUrl: "http://127.0.0.1:58628" } : {});
    const entry = composeLaneEntry(lane, machine);
    const backend = backendFor(entry, { fetchImpl });
    if (REASONING_EFFORTS.includes(lane.reasoning?.effort)) {
      assert.doesNotThrow(() => backend.validateAgentPolicy(entry), `${lane.id} model/effort 超出 backend policy`);
    } else {
      assert.throws(
        () => backend.validateAgentPolicy({ ...entry, reasoning: { effort: REASONING_EFFORTS[0] } }),
        /reasoning/i,
        `${lane.id}.reasoning.effort 必须落在闭集——除非后端不表达 reasoning（行为探针判负）`,
      );
    }
    assert.doesNotThrow(() => normalizeAgent(lane.id, entry), `${lane.id} 必须通过 registry 规范化闭集`);
  }
  assert.ok(!lanes.some((l) => l.id === "tester" || l.id === "coder_hq"),
    "0046：车道表不再携带旧席位名键（彻底抛弃旧命名）");
});

test("0065：config/lanes.json 的车道键闭集对未知键 fail-closed（seatRole 已退役）", async () => {
  // 席位角色维退役后，车道键闭集由 validateLanesStructure 的 LANE_KEYS 白名单
  // fail-closed：未知键（seatRole 在列）整文件拒，不再靠在表里扫声明做负向钉。
  const { validateLanesStructure } = await import("../../src/dispatchResolution.js");
  const lane = {
    id: "fixture-lane",
    backend: "codex",
    model: { id: "fixture-model" },
    reasoning: { effort: "high" },
    wiring: {},
    certification: { profile: "delta" },
  };
  assert.deepEqual(validateLanesStructure({ schema: 2, lanes: [lane] }), [],
    "夹具车道本身必须合法（否则行为断言空转）");
  const issues = validateLanesStructure({ schema: 2, lanes: [{ ...lane, seatRole: "adversarial" }] });
  assert.ok(issues.some((issue) => issue.includes("seatRole")),
    `seatRole 不再是车道键，必须 fail-closed 报未知键：${JSON.stringify(issues)}`);
});

// docs/ssot.md §2 的四条原则与配套三条，按名字钉住：在 ssot 里，不在 AGENTS.md 里。
const SSOT_RULE_NAMES = ["一处申明", "不重复", "一处定义，处处指针", "不留孤儿", "按读法设计结构，不靠压字", "类别不可混放", "过程文档只追加", "活文档只写现状"];

test("ssot.md 指向的 AGENTS.md §Read Before Changes 锚点存在（仅钉已发生断锚）", () => {
  const ssot = read("docs/ssot.md");
  const agents = read("AGENTS.md");
  const reference = ssot.match(/`AGENTS\.md §([^`]+)`/);
  assert.ok(reference, "docs/ssot.md 必须保留 AGENTS.md 执行入口指针");
  assert.ok(agents.includes(`## ${reference[1]}`), `AGENTS.md §${reference[1]} 锚点不存在`);
  assert.ok(!ssot.includes("AGENTS.md §文档纪律"), "不得恢复已发生过的断锚 AGENTS.md §文档纪律");
  assert.ok(!/^#{1,6} 文档纪律$/m.test(agents));
});

test("AGENTS.md 的 Documentation 一节只留指向 docs/ssot.md §2 的指针", () => {
  // AGENTS.md 只保留入口和默认动作；分类与原则正文只在 docs/ssot.md 定义。
  const a = read("AGENTS.md");
  const section = a.match(/^## Documentation\n([\s\S]*?)(?=^## |(?![\s\S]))/m);
  assert.ok(section, "AGENTS.md 缺 Documentation 一节");
  const body = section[1].trim();
  assert.ok(/`docs\/ssot\.md` §2/.test(body), "AGENTS.md Documentation 一节须指向 docs/ssot.md §2");
  assert.ok(!body.includes("\n"), "AGENTS.md Documentation 一节只留一句指针，规则正文在 docs/ssot.md");
  for (const copiedRule of SSOT_RULE_NAMES) {
    assert.ok(!a.includes(copiedRule), `AGENTS.md 不应复制 docs/ssot.md 原则：${copiedRule}`);
  }
  // 已迁到 docs/ssot.md 的六条英文规则不得回到 AGENTS.md。
  for (const retired of ["What a change writes", "Reference documents describe the present", "Adding or changing a rule", "Debt ledger", "Tests on documents", "A red size limit", "One fact has one editable home"]) {
    assert.ok(!a.includes(retired), `AGENTS.md 不应恢复已迁到 docs/ssot.md 的规则：${retired}`);
  }
});

test("状态机完整状态列表只在 02-architecture.md 权威定义，不外泄到其余契约文件", async () => {
  // 原则 3：一处定义，处处指针。状态链的期望值来自代码闭集 RUN_STATES
  // （src/transcript.js），不在测试里手抄状态名；完整状态列表只允许出现在
  // 02-architecture.md §4.1，其余契约文件（PRD/SKILL/AGENTS/team-roles）只许提
  // "状态机"概念 + 指针。research/ 与 mN-audit.md 是冻结快照，允许保留历史定义。
  const { RUN_STATES } = await import("../../src/transcript.js");
  assert.ok(RUN_STATES.length >= 3, "RUN_STATES 闭集异常");
  const [initial, submitted, running] = RUN_STATES;
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const FULL_STATE_CHAIN = new RegExp(
    `${escape(initial)}[^}\\]]{0,40}${escape(submitted)}[^}\\]]{0,40}${escape(running)}`, "i");
  const CONTRACT_FILES = [
    "docs/01-prd.md",
    "SKILL.md",
    "AGENTS.md",
    "docs/team-roles.md",
  ];
  for (const f of CONTRACT_FILES) {
    assert.ok(existsSync(join(ROOT, f)), `${f} 不存在（契约文件指针）`);
    const txt = read(f);
    assert.ok(
      !FULL_STATE_CHAIN.test(txt),
      `${f} 包含完整状态机状态链（${initial}→${submitted}→${running}）——应只指针指向 02-architecture.md，不复制正文（docs/ssot.md §2「一处定义，处处指针」）`
    );
  }
  // 权威源 §4.1 必须确实定义了完整状态链（节存在 + 列表覆盖代码闭集）。
  const sm = sectionText("docs/02-architecture.md", "4.1 状态机");
  assert.ok(FULL_STATE_CHAIN.test(sm),
    "docs/02-architecture.md §4.1 缺少完整状态机状态链定义（应是唯一权威源）");
  for (const state of RUN_STATES) {
    assert.ok(sm.includes(state), `§4.1 状态机缺 RUN_STATES 成员 ${state}`);
  }
});

test("M8 scorecard 默认 warn 语义固化（SKILL+architecture 不得回退为 opt-in）", async () => {
  // M8-1：scorecard 的默认模式是代码默认值（runManager 的 scorecardMode 缺省），
  // 模式闭集与 flag 名取 HELP_TEXT——文档只能照着代码值写。
  const { HELP_TEXT } = await import("../../src/cliHelp.js");
  const flagMatch = HELP_TEXT.match(/--scorecard-mode ([a-z|]+)/);
  assert.ok(flagMatch, "HELP_TEXT 缺 --scorecard-mode 模式闭集");
  const modes = flagMatch[1].split("|");
  const defaultMode = read("src/runManager.js").match(/scorecardMode = "([a-z]+)"/)?.[1];
  assert.ok(defaultMode, "runManager 未声明 scorecardMode 默认值（默认语义没有权威源）");
  assert.ok(modes.includes(defaultMode),
    `代码默认值 ${defaultMode} 不在 HELP_TEXT 的 mode 闭集 ${modes.join("|")} 里`);
  const skill = read("SKILL.md");
  assert.ok(skill.includes("--scorecard-mode"), "SKILL.md scorecard 段必须记录 --scorecard-mode 开关");
  assert.ok(skill.includes(`default \`${defaultMode}\``),
    `SKILL.md scorecard 段必须写明默认 ${defaultMode}（代码默认值）`);
  const arch = read("docs/02-architecture.md");
  assert.ok(arch.includes(`默认 ${defaultMode}`),
    `02-architecture.md 必须写明 scorecard 默认 ${defaultMode}（代码默认值）`);
});

test("SKILL.md scorecard 示例必须推荐 --scorecard-rules-file，避免 PowerShell/npm inline JSON", async () => {
  // flag 名取 HELP_TEXT（CLI 权威），不在测试里手抄。
  const { HELP_TEXT } = await import("../../src/cliHelp.js");
  const flag = HELP_TEXT.match(/(--scorecard-rules-file)\b/)?.[1];
  assert.ok(flag, "HELP_TEXT 缺 --scorecard-rules-file flag");
  const skill = read("SKILL.md");
  assert.ok(skill.includes(flag), `SKILL.md scorecard 示例必须出现 ${flag}`);
});

test("TD-83: SKILL.md 不复制 pipeline 阶段号，改由裸命令查询", async () => {
  // 阶段闭集以 waoStage.js 为源；SKILL 只核裸命令指针，不复制阶段号枚举。
  const { STAGE_NUMBERS } = await import("../../src/waoStage.js");
  const { HELP_TEXT } = await import("../../src/cliHelp.js");
  assert.ok(HELP_TEXT.includes("wao stage"), "HELP_TEXT 缺 wao stage 命令（阶段查询入口权威）");
  const skill = read("SKILL.md");
  assert.ok(skill.includes("wao stage"), "SKILL.md 未提及 wao stage 查询入口");
  const written = [...skill.matchAll(/阶段\s*(\d+)/g)].map((m) => Number(m[1]));
  for (const n of written) {
    assert.ok(STAGE_NUMBERS.includes(n), `SKILL.md 写了闭集外的阶段号 ${n}（STAGE_NUMBERS=${STAGE_NUMBERS.join("/")}）`);
  }
  assert.ok(new Set(written).size < STAGE_NUMBERS.length,
    "SKILL.md 不得复制完整阶段号枚举（用裸 `wao stage` 查询）");
});

test("F1 守卫: SKILL.md 委托 CLI help，不维护第二份命令索引", () => {
  const skill = read("SKILL.md");
  assert.ok(skill.includes("npm run cli -- help"), "SKILL.md 缺动态命令索引入口");
  assert.ok(!/## Quick reference|## Quick Reference/.test(skill), "SKILL.md 不应维护静态命令全集");
});

test("Prompt surfaces 保持薄入口与 Lead/worker 边界", () => {
  const agents = read("AGENTS.md");
  const skill = read("SKILL.md");
  assert.ok(agents.split("\n").length <= 60, "AGENTS.md 再次膨胀，应把细节移回权威文档");
  assert.ok(skill.split("\n").length <= 160, "Lead SKILL 再次膨胀，应改为按需指针");
});

test("tier-1 大文档保持在 byte cap 内（使用手册改按每节预算，见下一条）", () => {
  const caps = {
    // 帽 = 当前字节数 + 约 2%；抬帽归 Owner（ssot §4）。
    "docs/02-architecture.md": 128000, // 2026-12-01 第 166 批瘦身后调低（原 136000，当时约 124.7 KB；留约 2.6% 余量）
    "docs/roadmap.md": 3000,          // 精简为里程碑表后 1835；全文快照在 docs/archive/roadmap-2026-10-14.md
    "docs/troubleshooting.md": 56300, // 125b 瘦身至 55201 B（删重复、契约段收指针），上限留约 2%
  };
  for (const [rel, cap] of Object.entries(caps)) {
    const bytes = Buffer.byteLength(read(rel), "utf8");
    assert.ok(bytes <= cap, `${rel} 超过冻结 byte cap ${cap}（实际 ${bytes}）；先改结构（搬走、拆节、删去不再需要的），抬帽归 Owner`);
  }
});

// docs/ssot.md §2 第 5 条：使用手册每节自身正文（从标题到它第一个可定位子节，按 LF
// 计 UTF-8 字节）与页首（页标题到第一个可定位节）都在预算内，超了拆子节。
const MANUAL_SECTION_BUDGET = 6144;

/** 手册每个可计量单元（页首 + 每节自身正文）的名字与 LF 字节数。 */
function manualBudgetUnits() {
  const lfBytes = (s) => Buffer.byteLength(s.replace(/\r\n/g, "\n"), "utf8");
  const units = [];
  for (const page of readManualIndex({ packageRoot: ROOT }).pages) {
    const first = page.sections[0];
    units.push({ name: `${page.name} | (页首)`, bytes: lfBytes(page.text.slice(page.titleStart, first ? first.startOffset : page.text.length)) });
    page.sections.forEach((s, i) => {
      const next = page.sections[i + 1];
      const ownEnd = next && next.level > s.level ? next.startOffset : s.endOffset;
      units.push({ name: `${page.name} | ${s.heading}`, bytes: lfBytes(page.text.slice(s.startOffset, ownEnd)) });
    });
  }
  return units;
}

test("使用手册每节自身正文与页首在预算内（ssot §2 第 5 条；超了拆子节，不压措辞）", () => {
  const over = manualBudgetUnits().filter((u) => u.bytes > MANUAL_SECTION_BUDGET)
    .map((u) => `${u.name}（${u.bytes} B）`);
  assert.deepEqual(over, [], `这些单元超过 ${MANUAL_SECTION_BUDGET} B：拆成子节（###）或同级节，别压措辞`);
});

test("使用手册地图列出 docs/usage/ 下的每一页，列出的页都存在，每页结构合格并指回地图", () => {
  const map = readFileSync(join(ROOT, "docs/usage.md"), "utf8");
  const listed = [...map.matchAll(/\]\(usage\/([a-z-]+\.md)\)/g)].map((m) => m[1]);
  const pages = usagePageFiles(ROOT);
  assert.ok(pages.length >= 2, "docs/usage/ 下应有按任务拆出的页");
  assert.equal(new Set(listed).size, listed.length, "地图里同一页只列一次");
  assert.deepEqual([...listed].sort(), pages, "地图列出的页与 docs/usage/ 下的文件必须一一对应");
  // 页结构守卫（决定 0115）：frontmatter 合格 → 第一行非空内容是 `# ` 标题 →
  // 标题后几行内有回指地图的链接。frontmatter 与标题由解析器守（畸形即抛，
  // 与 `wao manual` 命令、地图页表生成器同一个解析器，不写第二份判定）。
  const index = readManualIndex({ packageRoot: ROOT });
  assert.deepEqual(index.pages.map((page) => `${page.name}.md`), pages,
    "readManualIndex 解析出的页与 docs/usage/ 下的文件必须一一对应");
  for (const page of index.pages) {
    const head = page.text.slice(page.titleStart).split("\n").slice(0, 5).join("\n");
    assert.ok(head.includes("](../usage.md)"),
      `docs/usage/${page.name}.md 标题后几行应指回地图 docs/usage.md`);
    // 节标题去标记后不得为空（决定 0115 上一批复核席指出的遗留点）：空节名配上
    // 空查询的边界靠 resolveManualSection 前置拒绝，这里先让畸形标题红出来。
    for (const s of page.sections) {
      assert.ok(s.key.length > 0,
        `docs/usage/${page.name}.md 存在去标记后为空的节标题（原文 "${s.heading}"）——空节名会让节匹配退化`);
    }
  }
  // 页面在 docs/usage/ 下，相对链接按页面所在目录解析；代码块里的不算链接。围栏
  // 判定与 manual.js 共用同一份（fenceMarkerOf/isPureFenceCloser）：只有纯收栏行
  // （同字符、不短于开栏、后随仅空白）才收栏，带信息串的行（```js）只开栏。
  for (const rel of ["docs/usage.md", ...pages.map((page) => `docs/usage/${page}`)]) {
    let fence = null;
    for (const line of readFileSync(join(ROOT, rel), "utf8").split("\n")) {
      const marker = fenceMarkerOf(line);
      if (marker) {
        if (fence === null) fence = marker.chars;
        else if (isPureFenceCloser(marker, fence)) fence = null;
        continue;
      }
      if (fence !== null) continue;
      for (const [, target] of line.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
        if (/^(https?:|mailto:|#)/.test(target)) continue;
        assert.ok(existsSync(join(ROOT, dirname(rel), target.split("#")[0])), `${rel} 的链接 ${target} 指向不存在的文件`);
      }
    }
  }
});

test("src/、scripts/、docs/usage/ 与 SKILL.md 的每处 wao manual 指针都解析为存在且唯一的页与节", () => {
  // 决定 0115：手册指针统一写成 `wao manual <页>` / `wao manual <页> "<节>"`。
  // 每一处都经 src/application/manual.js（与命令、地图页表生成器同一个解析器）
  // 验证：页存在；给了节名的还必须唯一命中（零命中/多命中即红）——节名改动会
  // 在这里暴露，不会静默指向错误内容。
  const index = readManualIndex({ packageRoot: ROOT });
  const targets = [];
  const walk = (rel) => {
    for (const entry of readdirSync(join(ROOT, rel), { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (/\.(js|mjs|cjs)$/.test(entry.name)) targets.push(child);
    }
  };
  walk("src");
  walk("scripts");
  targets.push("SKILL.md");
  for (const page of usagePageFiles(ROOT)) targets.push(`docs/usage/${page}`);
  // 逐文件核两件事：①每个指针的页/节都解析；②带节名的指针一个都没漏核——
  // 计数互检由 manual.js 的 manualPointerCoverageMatches 承载（同一实现有
  // test/isolation-infra/manual.test.js 的单元测试钉住，删互检即红）。
  let pointers = 0;
  let withSection = 0;
  for (const rel of targets) {
    const text = readFileSync(join(ROOT, rel), "utf8");
    const found = extractManualPointers(text);
    // 计数互检（带节名的指针个数 = 核到节的个数）经 manual.js 的同一实现
    // （manualPointerCoverageMatches——决定 0115 上一批复核席指出的遗留点）；
    // 转义/未闭合引号等抽取器认不出的形状在这里红。
    const coverage = manualPointerCoverageMatches(text);
    assert.ok(coverage.matches,
      `${rel}: 语法上带节名的指针 ${coverage.syntactic} 处，守卫只核到 ${coverage.checked} 处（转义形状漏认？）`);
    for (const p of found) {
      pointers += 1;
      if (p.section !== undefined) withSection += 1;
      try {
        const page = findManualPage(index, p.page);
        if (p.section !== undefined) resolveManualSection(page, p.section);
      } catch (err) {
        assert.fail(`${rel} 的手册指针 "wao manual ${p.page}${p.section !== undefined ? ` \"${p.section}\"` : ""}" 解析失败: ${err.message}`);
      }
    }
  }
  assert.ok(pointers >= 12,
    `指针守卫失明：应至少有 12 处 wao manual 指针（实扫 ${pointers} 处）`);
  assert.ok(withSection >= 8,
    `指针守卫失明：应至少有 8 处带节名的指针被核到节（实核 ${withSection} 处）`);
});

test("run_continue 拒绝原因全集只在生成层：派发页不复抄，只解释个别码", () => {
  // 全集由生成层承载（docs/surface/mcp-tools.md 从代码生成，新鲜度由 docsSurface 守卫）。
  // 派发页可以解释若干个码；整页提到闭集过半就算复抄全集。
  const page = read("docs/usage/dispatch.md");
  const listed = CONTINUE_REJECTION_REASONS.filter((code) => mentionsCode(page, code));
  assert.ok(listed.length * 2 <= CONTINUE_REJECTION_REASONS.length,
    `派发页提到 ${listed.length}/${CONTINUE_REJECTION_REASONS.length} 个 run_continue 拒绝原因，像是复抄全集；全集见生成层`);
  assert.ok(dispatchSection("MCP `run_continue`").includes("全集见生成层"), "派发页 run_continue 节须指向生成层的全集");
});

test("continuableOff 原因全集只在生成层：派发页不复抄，只记 CLI 前台独有的 foreground", () => {
  const page = read("docs/usage/dispatch.md");
  const listed = CONTINUABLE_OFF_REASONS.filter((code) => mentionsCode(page, code));
  assert.ok(listed.length * 2 <= CONTINUABLE_OFF_REASONS.length,
    `派发页提到 ${listed.length}/${CONTINUABLE_OFF_REASONS.length} 个 continuableOff 原因，像是复抄全集；全集见生成层`);
  const line = page.split("\n").find((l) => l.startsWith("续谱根（delivery-only"));
  assert.ok(line, "docs/usage/dispatch.md 缺续谱根段");
  assert.ok(line.includes("闭集见生成层") && line.includes("`foreground`"),
    "续谱根段须指向生成层的全集，并记下 MCP 生成层没有的 CLI 前台 foreground");
});

test("使用手册 host 页记录 workspace 绑定事实（lead_preflight / expectedWorkspaceRoot）", async () => {
  const host = read("docs/usage/host.md");
  // 批 119：绑定状态/会话选择工具已真删除——绑定事实由 lead_preflight 的
  // workspace 节承载。工具名与字段名都取代码权威：工具面 TOOLS，字段名取
  // 生成层（tools/list 与输入 schema 的投影）。
  const tool = TOOLS.find((name) => name === "lead_preflight");
  assert.ok(tool, "TOOLS 缺 lead_preflight（绑定事实的载体）");
  const inputFields = generatedFieldNames(tool, "Input");
  const targetField = inputFields.find((name) => /WorkspaceRoot$/.test(name));
  assert.ok(targetField, `${tool} 的输入 schema 缺 per-call workspace 目标字段`);
  assert.ok(host.includes(tool), `docs/usage/host.md must document ${tool} (binding carrier)`);
  assert.ok(host.includes(targetField), `docs/usage/host.md must document the per-call target ${targetField}`);
  // MCP 服务启动 flag 是代码事实（src/mcp/stdio.js 解析）。
  const stdio = read("src/mcp/stdio.js");
  const startupFlag = [...stdio.matchAll(/["'](--workspace-root)["']/g)].map((m) => m[1])[0];
  assert.ok(startupFlag, "src/mcp/stdio.js 未解析 --workspace-root");
  assert.ok(host.includes(startupFlag), `docs/usage/host.md must mention ${startupFlag} startup flag`);
});

// ============================================================
// M10 closeout + product definition calibration guards
// ============================================================

test("M10 closeout: PRD §6 能力表无 '现状' 列、无 ❌/🟡/✅ 进度值（进度只归 roadmap）", () => {
  const prd = read("docs/01-prd.md");
  // 切出 §6 能力清单
  const s6Start = prd.indexOf("## 6. 能力清单");
  const s7Start = prd.indexOf("## 7. 约束");
  assert.ok(s6Start >= 0 && s7Start > s6Start, "PRD 必须有 §6 能力清单 与 §7 约束");
  const s6 = prd.slice(s6Start, s7Start);
  // §6 不得有 "现状" 列头
  assert.ok(!/\|\s*现状\s*\|/.test(s6), "PRD §6 能力表不得保留 '现状' 列");
  // §6 不得出现能力进度值 ❌/🟡（✅ 也属进度标记，进度归 roadmap）
  assert.ok(!/❌|🟡|✅/.test(s6), "PRD §6 能力表不得保留 ❌/🟡/✅ 进度值（进度只归 roadmap）");
  // §6 开头必须明确不维护进度，指向 roadmap/architecture/usage
  assert.ok(/不维护实现进度|不维护.*进度/.test(s6), "PRD §6 开头必须声明不维护实现进度");
  assert.ok(/roadmap/.test(s6), "PRD §6 必须指向 docs/roadmap.md");
});

// ============================================================
// OpenCode 项目级安装与配置的说明守卫（安装页 / host 页）
// ============================================================

test("M11-0A: 活文档不存在错误的 opencode 包名 (opencode 而非 opencode-ai)", () => {
  // 负向扫描：使用手册按整本读。
  const skill = read("SKILL.md");
  for (const [name, txt] of [["usage", readManual()], ["SKILL", skill]]) {
    assert.ok(!/npm i -g opencode\b(?!-ai)/.test(txt), `${name} 不得出现 'npm i -g opencode'（应为 opencode-ai）`);
    assert.ok(!/npm install -g opencode\b(?!-ai)/.test(txt), `${name} 不得出现 'npm install -g opencode'（应为 opencode-ai）`);
  }
});

test("使用手册 host 页的 opencode command 形状与 hostDescriptors 一致", async () => {
  // opencode 的 MCP 注册形状（command 是 argv 数组）由 hostDescriptors 唯一描述；
  // 文档的 `command` 键名与数组形状从描述器构造结果取，不手抄片段。
  const { findHostDescriptor } = await import("../../src/hostAdapters/hostDescriptors.js");
  const descriptor = findHostDescriptor("opencode");
  assert.ok(descriptor, "hostDescriptors 缺 opencode 描述");
  const rendered = descriptor.renderSnippet({ command: "node", args: ["stdio.js"], env: {} });
  const commandKey = Object.keys(rendered.mcp?.wao ?? {}).find((key) => key === "command");
  assert.ok(commandKey, "opencode 的 mcp.wao 描述缺 command 键");
  assert.ok(Array.isArray(rendered.mcp.wao[commandKey]),
    `opencode 的 ${commandKey} 必须是数组（hostDescriptors 构造结果）`);
  assert.ok(read("docs/usage/host.md").includes(commandKey),
    `docs/usage/host.md 必须记录 opencode 的 ${commandKey} 键`);
});

test("使用手册不手抄 MCP 工具计数（计数由生成层承载）", () => {
  const manual = readManual();
  // 生成层 docs/surface/mcp-tools.md 的内容（含头部 N tools 计数行）由
  // docsSurface 字节钉（disk == generate()，gen-surface 从 live tools/list
  // 派生头部计数）与结构钉（headings == TOOLS）承载；使用手册不得重新引入
  // 手抄计数（迁移前的漂移正是这样发生的）。
  assert.ok(!/(?<!\d)\d+ 个工具/.test(manual),
    "使用手册不得手抄 MCP 工具计数（计数由生成层 docs/surface/mcp-tools.md 派生承载）");
  // 精确禁止"只有 7 个工具"的陈旧文案回潮。
  assert.ok(!/(?<!\d)7 个工具/.test(manual), "使用手册 MCP 段不得再声称只有 7 个工具");
});

// ============================================================
// delivery 变更路径投影（changedPaths）的说明守卫
// ============================================================

test("使用手册交付页记录 changedPaths/changedPathsTruncated 字段与 64 cap", async () => {
  const delivery = read("docs/usage/delivery.md");
  // 字段名取生成层的 run_delivery 输出表（schema 投影）；cap 取代码常量。
  const fields = generatedFieldNames("run_delivery", "Output")
    .filter((name) => name.toLowerCase().startsWith("changedpaths"));
  assert.ok(fields.length > 0, "run_delivery 输出 schema 缺 changedPaths 字段");
  const { CHANGED_PATHS_LIMIT } = await import("../../src/application/deliveryReview.js");
  for (const field of fields) {
    assert.ok(delivery.includes(field), `docs/usage/delivery.md 必须记录 ${field} 字段`);
  }
  assert.ok(delivery.includes(String(CHANGED_PATHS_LIMIT)),
    `docs/usage/delivery.md 必须记录代码 cap CHANGED_PATHS_LIMIT=${CHANGED_PATHS_LIMIT}`);
});

// ============================================================
// worktree hygiene 权威说明守卫
// ============================================================

test("使用手册派发页记录 .wao-worktrees/ 仓库本地 exclude hygiene 规则", async () => {
  // 排除条目由代码写入：规则常量与"恰好一条"的计数语义都从 gitLocalExclude 取。
  const { WAO_WORKTREE_EXCLUDE_RULE, countExactRule } = await import("../../src/gitLocalExclude.js");
  assert.equal(countExactRule(`${WAO_WORKTREE_EXCLUDE_RULE}\n`), 1,
    "代码只认这一条精确 exclude 规则（countExactRule 口径）");
  const dispatch = read("docs/usage/dispatch.md");
  assert.ok(dispatch.includes(WAO_WORKTREE_EXCLUDE_RULE),
    `docs/usage/dispatch.md 必须记录代码实际写入的 exclude 条目 ${WAO_WORKTREE_EXCLUDE_RULE}`);
});

// ============================================================
// M11-2C: Skill + SSOT routing contract + optional playbooks.
// Semantic guards — each pins one contract, no verbatim prose match.
// A fresh Codex Lead silently used native subagents despite an explicit WAO
// request and a loaded Skill; these guards keep the routing boundary and the
// "used WAO" fact standard explicit in the docs.
// ============================================================

test("M11-2C-04: 活文档不得声称存在 playbook_run/start/next/recommend", () => {
  // 扫描活文档（SKILL + docs/*）。executor 工具（playbook_run/start/next/recommend）
  // 不存在；文档可以否定地提及它们（"there is no playbook_run"），但不得用肯定式
  // 动词声称其存在或使用（"call/use/invoke/run playbook_run"）。
  //
  // 本守卫检测的是"肯定式声称"句式（动词 + 工具名），而不是扫所有裸词出现——
  // 因为否定声明（there is no / 不存在 / 没有）是合法且必要的，逐词扫会产生假阳性。
  // 负向扫描：使用手册按整本读（executor 工具名的肯定式声称不得出现在任何页）。
  const live = [
    read("SKILL.md"),
    readManual(),
    read("docs/01-prd.md"),
    read("docs/02-architecture.md"),
    read("docs/roadmap.md"),
  ].join("\n<<<FILE_BOUNDARY>>>\n");
  const stripped = live.replace(/[*`]/g, "");
  // 肯定式声称：英文动词（call/use/invoke/run/execute）或中文动词（调用/使用/执行/运行）
  // 后跟 playbook_run/start/next/recommend。这是"声称工具存在并可用"的真实信号。
  const positiveClaim = /\b(?:call|use|invoke|run|execute)\s+playbook_(run|start|next|recommend)\b|调用\s*playbook_(run|start|next|recommend)|使用\s*playbook_(run|start|next|recommend)|执行\s*playbook_(run|start|next|recommend)|运行\s*playbook_(run|start|next|recommend)/i;
  assert.ok(!positiveClaim.test(stripped),
    "活文档不得用肯定式动词声称 playbook_run/start/next/recommend 存在或可调用（否定声明除外）");
});

test("0094: 已退役说法不得回来（architecture 不得再出现 WorkflowEngine / DAG 数据模型 / workflow run）", () => {
  // 只保留负向断言：退役说法不得回潮。不要求文档必须出现某句正向措辞——
  // 那类"必须出现某句话"的钉违反仓库文档规则（一处定义，处处指针）。
  const arch = read("docs/02-architecture.md");
  assert.ok(!/WorkflowEngine|DAG 数据模型|workflow run/.test(arch),
    "architecture 不得再把 DAG 引擎写成现存能力");
});

test("使用手册 results 页含 playbook 的 MCP resources 与 CLI 两种只读入口", async () => {
  const results = read("docs/usage/results.md");
  // resources URI 从 server.js 的运行时常量取；CLI 子命令名从 HELP_TEXT 的
  // playbook 命令行取（两边都是代码权威）。
  const server = read("src/mcp/server.js");
  const uri = server.match(/PLAYBOOK_SUMMARY_URI\s*=\s*"([^"]+)"/)?.[1];
  assert.ok(uri, "src/mcp/server.js 未定义 playbook summary resource URI");
  const { HELP_TEXT } = await import("../../src/cliHelp.js");
  const cliCommands = HELP_TEXT.split("\n")
    .filter((line) => /^\s*playbook (?:list|show)\b/.test(line))
    .map((line) => line.trim().split(/\s+/).slice(0, 2).join(" "));
  assert.ok(cliCommands.length > 0, "HELP_TEXT 缺 playbook list/show 命令行");
  assert.ok(results.includes(uri), `docs/usage/results.md 把 MCP playbook 入口记为 ${uri} resources`);
  for (const command of cliCommands) {
    assert.ok(results.includes(command), `docs/usage/results.md 提及 ${command} CLI`);
  }
});

test("会审页的 resumeOff 原因清单与代码两个闭集逐项一致（会审页是原因与处置的家）", async () => {
  const { CONSULT_NEW_SESSION_REASONS, CONSULT_NO_SESSION_REASONS } =
    await import("../../src/application/consultLineage.js");
  // 只认读者看得见的正文：先在整页去掉 HTML 注释与围栏（围栏判定用手册解析器同一对
  // 函数），再在可见行里找「续接上一轮的会话」标题，取到下一个可见的同级或更高标题为止。
  const visibleLines = [];
  const visibleLineNos = [];
  let fence = null;
  let inComment = false;
  const rawLines = read("docs/usage/consult.md").split("\n");
  for (const [lineNo, raw] of rawLines.entries()) {
    if (fence !== null) {
      if (isPureFenceCloser(fenceMarkerOf(raw), fence)) fence = null;
      continue;
    }
    let line = raw;
    if (inComment) {
      const close = line.indexOf("-->");
      if (close === -1) continue;
      line = line.slice(close + 3);
      inComment = false;
    }
    line = line.replace(/<!--[\s\S]*?-->/g, "");
    const open = line.indexOf("<!--");
    if (open !== -1) { line = line.slice(0, open); inComment = true; }
    const marker = fenceMarkerOf(line);
    if (marker) { fence = marker.chars; continue; }
    visibleLines.push(line);
    visibleLineNos.push(lineNo);
  }
  const heads = visibleLines.map((l, i) => (/^###\s+续接上一轮的会话\s*$/.test(l) ? i : -1)).filter((i) => i !== -1);
  assert.equal(heads.length, 1, `会审页须恰好一个可见的「### 续接上一轮的会话」节（实际 ${heads.length} 个）`);
  const headAt = heads[0];
  let endAt = headAt + 1;
  while (endAt < visibleLines.length && !/^#{1,3}\s/.test(visibleLines[endAt])) endAt++;
  const lines = visibleLines.slice(headAt + 1, endAt);
  const codesOf = (prefix) => {
    const matches = lines.filter((l) => l.startsWith(prefix));
    assert.equal(matches.length, 1, `会审页「续接上一轮的会话」节须有唯一一行以「${prefix}」开头的原因清单（不在围栏或注释里）`);
    // 清单行只放原因码（反引号整码，顿号分隔），释义写在清单下面——先校验整行形状，再比数组。
    const body = matches[0].slice(prefix.length).trim();
    assert.match(body, /^`[a-z]+(?:_[a-z]+)*`(?:、`[a-z]+(?:_[a-z]+)*`)*$/,
      `「${prefix}」一行只能是顿号分隔的反引号原因码，释义放到清单下面`);
    return [...body.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]);
  };
  assert.deepEqual(codesOf("- 走新会话路径的原因："), [...CONSULT_NEW_SESSION_REASONS],
    "「走新会话路径的原因」一行须与 CONSULT_NEW_SESSION_REASONS 逐项一致（多列、漏列、顺序都算）");
  assert.deepEqual(codesOf("- 没有可报告的会话关系："), [...CONSULT_NO_SESSION_REASONS],
    "「没有可报告的会话关系」一行须与 CONSULT_NO_SESSION_REASONS 逐项一致");
  // 读者经 `wao manual consult "续接上一轮的会话"` 拿到的是解析器在原页上切出的节：它必须唯一
  // 命中，且切片里含这两行可见清单（注释掉的标题会让解析器提前断节，这里一并抓住）。
  const page = findManualPage(readManualIndex({ packageRoot: ROOT }), "consult");
  // 按位置对账：可见清单行在原文里的起始字符偏移必须落在解析器返回节的 [startOffset,
  // endOffset) 内（同文本副本不算；文件末行没有换行也照样算对）。page.text 即整份文件。
  const sec = resolveManualSection(page, "续接上一轮的会话");
  const startOfLine = (lineNo) => rawLines.slice(0, lineNo).reduce((n, l) => n + l.length + 1, 0);
  for (const prefix of ["- 走新会话路径的原因：", "- 没有可报告的会话关系："]) {
    const at = lines.findIndex((l) => l.startsWith(prefix));
    const offset = startOfLine(visibleLineNos[headAt + 1 + at]);
    assert.ok(offset >= sec.startOffset && offset < sec.endOffset,
      `wao manual 查「续接上一轮的会话」返回的节不含可见的「${prefix}」那一行`);
  }
});

test("Advisor/Auditor failure remains Lead-governed and may fall back to another lane", () => {
  // 127 批瘦身（决定 0115 后续）：组席规则仍在 SKILL.md（决定 0090，入口只留一句），
  // 替补/governance block/必改口径的操作正文落在 consult 页 panel 节。这里按决定 0115
  // 的同一节解析器只取「三席会审」那一节（不查整页——别的节出现同样措辞不算数）。
  const index = readManualIndex({ packageRoot: ROOT });
  const page = findManualPage(index, "consult");
  const section = resolveManualSection(page, "三席会审");
  const text = page.text.slice(section.startOffset, section.endOffset);
  assert.match(text, /不可用、超时或无 verdict 时可换另一条车道/);
  assert.match(text, /不阻断 dispatch/);
  assert.match(text, /项目权威明令必审时停为 governance block，不得称 WAO control-plane failure/);
  assert.match(text, /意见不替代 Lead 裁定/);
  // 入口侧只守触发点与指针在场，且指针必须落在会审分支那一条（不查整份 SKILL）。
  const panelBranch = read("SKILL.md").split("\n").find((line) => line.startsWith("- **独立会审"));
  assert.ok(panelBranch, "SKILL.md 缺独立会审分支");
  assert.match(panelBranch, /wao manual consult "三席会审"/,
    "SKILL.md 会审分支缺 consult 面板节指针（指针出现在别处不算）");
});

// ── 车道当前型号只在配置里（守卫 + 关系检查）──
// 车道升级型号时，接手的 Lead 会改私有注册表与 config/lanes.json，但文档、
// 配置注释与测试字面值里写着的旧型号没有任何东西提醒，会悄悄过时。规则：车道
// 当前型号只写在配置里（config/lanes.json 的 model.id、
// 认证矩阵的 modelId/label）；别处写车道名或 <modelId> 占位；描述某个具体型号的
// 事实（上游报错原文、某型号的行为）放进 <!-- model-specific --> 就地标记。

/** 从 config/lanes.json 现算当前型号写法集合：每条车道的 model.id 取完整 id 与
 * 末段（最后一个 `/` 之后）两种写法；与任一车道 id 相同的写法跳过（如
 * deepseek-flash 既是车道名也是型号——写车道名永远合法）。 */
function currentModelWritings(lanes) {
  const laneIds = new Set(lanes.map((lane) => lane.id));
  const writings = new Set();
  for (const lane of lanes) {
    const id = lane?.model?.id;
    if (typeof id !== "string" || id === "") continue;
    for (const writing of [id, id.slice(id.lastIndexOf("/") + 1)]) {
      if (!laneIds.has(writing)) writings.add(writing);
    }
  }
  return [...writings];
}

/** 完整 token 匹配（纯函数）：writing 在 text 里的全部出现起点。
 * 大小写不敏感；边界=前一字符不是字母/数字/`_`/`-`/`.`，后一字符不是
 * 字母/数字/`_`/`-`，也不是"后面紧跟字母或数字的 `.`"。 */
function findModelTokenMatches(text, writing) {
  const needle = writing.toLowerCase();
  const hay = text.toLowerCase();
  const out = [];
  let from = 0;
  for (;;) {
    const i = hay.indexOf(needle, from);
    if (i === -1) return out;
    from = i + 1;
    const prev = i > 0 ? text[i - 1] : "";
    if (prev !== "" && /[A-Za-z0-9_.-]/.test(prev)) continue;
    const after = i + needle.length;
    const next = after < text.length ? text[after] : "";
    if (next !== "" && (/[-_A-Za-z0-9]/.test(next) ||
      (next === "." && after + 1 < text.length && /[A-Za-z0-9]/.test(text[after + 1])))) continue;
    out.push(i);
  }
}

/** 就地标记掩码（纯函数）：`<!-- model-specific -->`…`<!-- /model-specific -->`
 * 区间（含标记本身）替换为等长空格，行号/列号不变。标记必须成对且不嵌套，
 * 违例记入 errors（守卫断言为空）。 */
function maskModelSpecificSpans(text) {
  const OPEN = "<!-- model-specific -->";
  const CLOSE = "<!-- /model-specific -->";
  const chars = text.split("");
  const errors = [];
  let i = 0;
  let openEnd = -1;
  for (;;) {
    const o = text.indexOf(OPEN, i);
    const c = text.indexOf(CLOSE, i);
    if (o === -1 && c === -1) break;
    if (c !== -1 && (o === -1 || c < o)) {
      if (openEnd === -1) {
        errors.push(`孤立的 ${CLOSE}`);
        i = c + CLOSE.length;
        continue;
      }
      for (let k = openEnd; k < c + CLOSE.length; k++) chars[k] = " ";
      openEnd = -1;
      i = c + CLOSE.length;
    } else {
      if (openEnd !== -1) {
        errors.push(`嵌套的 ${OPEN}`);
        i = o + OPEN.length;
        continue;
      }
      for (let k = o; k < o + OPEN.length; k++) chars[k] = " ";
      openEnd = o + OPEN.length;
      i = o + OPEN.length;
    }
  }
  if (openEnd !== -1) errors.push(`未闭合的 ${OPEN}`);
  return { masked: chars.join(""), errors };
}

/** 模板注释提取（纯函数）：解析 JSON 后递归取键名以 `_comment` 开头的字符串值，
 * 返回 {path, value}（path 形如 agents.glm-pro._comment）。按解析结果遍历，不依赖
 * 排版：同一行多个属性、整份写在一行、转义的键名都照样取到。 */
function jsonCommentStrings(jsonText) {
  const out = [];
  const walk = (node, path) => {
    if (Array.isArray(node)) {
      node.forEach((v, i) => walk(v, `${path}[${i}]`));
      return;
    }
    if (node === null || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      const p = path === "" ? key : `${path}.${key}`;
      if (key.startsWith("_comment") && typeof value === "string") out.push({ path: p, value });
      else walk(value, p);
    }
  };
  walk(JSON.parse(jsonText), "");
  return out;
}

/** 只写现状的注释扫描面：这四份配置的 `_comment*` 是读者面向的现状说明，
 * 不带决定号/TD 号/日期（为什么这样定写在决定记录里，注释不复述）。 */
const PRESENT_ONLY_COMMENT_FILES = Object.freeze([
  "config/lanes.json",
  "config/lane-exceptions.json",
  "config/lane-traits.json",
  "config/roles.json",
]);

/** 历史措辞命中（纯函数）：返回 text 里不得出现在注释中的片段（按出现顺序）——
 * 决定号（`0045`/`决定 0080`）、TD 号（`TD-283`）、日期（`2026-10-14`）。重叠处
 * 取长写法（同一次出现只报一次）。只认这三种形状：端口号 58630、版本号 22.1.0、
 * 型号 k3-256k 这类普通数字不误报（决定号=四位且以 0 开头，或跟在"决定/决策"后）。 */
function historyWordingHits(text) {
  const PATTERNS = [
    /\b0\d{3}\b/g,
    /(?:决定|决策)\s*\d+/g,
    /\bTD[-\s]?\d+\b/gi,
    /\d{4}-\d{2}-\d{2}/g,
    /(?<![\d.-])(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?![\d.-])/g,
    /\bM\d{1,2}-\d{1,2}[A-Za-z]?\b/g,
    /批次\s*\d+/g,
  ];
  const matches = [];
  for (const re of PATTERNS) {
    for (const m of text.matchAll(re)) matches.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
  }
  matches.sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  let coveredUntil = -1;
  for (const m of matches) {
    if (m.start < coveredUntil) continue;
    out.push(m.text);
    coveredUntil = m.end;
  }
  return out;
}

/** 守卫扫描面：根目录六件；docs/ 的 .md（archive/research/incidents 与
 * changelog-* 冻结文档除外）；references/ 与 config/roles/ 的 .md；scripts/
 * 各处的 README.md。 */
function collectModelScanTargets() {
  const targets = [];
  const lineOfWholeText = (text) => (pos) => text.slice(0, pos).split(/\r?\n/).length;
  const pushText = (rel, label, text, lineOf) => targets.push({ rel, label, text, lineOf });
  // 逐文件直读：地图（docs/usage.md）与 docs/usage/ 各页都由 mdUnder("docs")
  // 逐文件收录，行号按各自文件计。
  for (const rel of ["README.md", "README.zh-CN.md", "AGENTS.md", "AGENT_ONBOARDING.md", "SKILL.md", "llms.txt"]) {
    const text = read(rel);
    pushText(rel, rel, text, lineOfWholeText(text));
  }
  const mdUnder = (top) => {
    const out = [];
    const walk = (rel) => {
      for (const entry of readdirSync(join(ROOT, rel), { withFileTypes: true })) {
        const child = `${rel}/${entry.name}`;
        if (entry.isDirectory()) walk(child);
        else if (entry.name.endsWith(".md")) out.push(child);
      }
    };
    if (existsSync(join(ROOT, top))) walk(top);
    return out;
  };
  const frozen = (rel) => rel.startsWith("docs/archive/") || rel.startsWith("docs/research/") ||
    rel.startsWith("docs/incidents/") || /^docs\/changelog-[^/]+\.md$/.test(rel);
  for (const rel of mdUnder("docs")) {
    if (frozen(rel)) continue;
    const text = read(rel);
    pushText(rel, rel, text, lineOfWholeText(text));
  }
  for (const top of ["references", "config/roles"]) {
    for (const rel of mdUnder(top)) {
      const text = read(rel);
      pushText(rel, rel, text, lineOfWholeText(text));
    }
  }
  for (const rel of mdUnder("scripts")) {
    if (!rel.endsWith("/README.md")) continue;
    const text = read(rel);
    pushText(rel, rel, text, lineOfWholeText(text));
  }
  return targets;
}

test("纯函数 findModelTokenMatches：完整 token 匹配边界（大小写不敏感）", () => {
  const hits = (text) => findModelTokenMatches(text, "GLM-5.3");
  // 应命中 GLM-5.3 这个写法的：
  assert.deepEqual(hits("GLM-5.3"), [0], "裸型号");
  assert.deepEqual(hits("glm-5.3"), [0], "大小写不敏感");
  assert.deepEqual(hits("bigmodel-api/GLM-5.3"), [13], "完整 id 中的末段（前导 / 是合法边界）");
  assert.deepEqual(hits("`GLM-5.3`"), [1], "code span 反引号");
  assert.deepEqual(hits("GLM-5.3。"), [0], "中文句号后随");
  assert.deepEqual(hits("句末的 GLM-5.3."), [4], "句末英文句点（后面没有字母/数字）");
  assert.deepEqual(hits("（GLM-5.3）"), [1], "全角括号");
  // 不应命中 GLM-5.3 这个写法的：
  assert.deepEqual(hits("GLM-5.3-Flash"), [], "后随 -（更长型号名的一部分）");
  assert.deepEqual(hits("GLM-5.30"), [], "后随数字");
  assert.deepEqual(hits("glm-5.3.1"), [], "后随 .1（点后紧跟数字）");
  assert.deepEqual(hits("xglm-5.3"), [], "前导字母");
});

test("纯函数 maskModelSpecificSpans：标记区间跳过；不成对/嵌套报错", () => {
  const raw = "a<!-- model-specific -->GLM-5.3<!-- /model-specific -->b";
  const ok = maskModelSpecificSpans(raw);
  assert.deepEqual(ok.errors, []);
  assert.ok(!ok.masked.includes("GLM-5.3"), "标记区间内的型号被跳过");
  assert.equal(ok.masked.replace(/ /g, ""), "ab", "区间外文字不受影响");
  assert.equal(ok.masked.length, raw.length, "等长掩码，行号不变");
  assert.ok(maskModelSpecificSpans("<!-- model-specific -->GLM-5.3").errors.length > 0, "未闭合的开启标记");
  assert.ok(maskModelSpecificSpans("GLM-5.3<!-- /model-specific -->").errors.length > 0, "孤立的闭合标记");
  assert.ok(maskModelSpecificSpans("<!-- model-specific --><!-- model-specific --><!-- /model-specific -->").errors.length > 0, "嵌套");
});

test("纯函数 jsonCommentStrings：解析后递归取 _comment* 字符串，不依赖排版", () => {
  const got = jsonCommentStrings('{"_comment":"a","x":{"_comment_b":"b","y":[{"_comm\\u0065nt":"c"}]},"_commentNot":1}');
  assert.deepEqual(got, [
    { path: "_comment", value: "a" },
    { path: "x._comment_b", value: "b" },
    { path: "x.y[0]._comment", value: "c" },
  ], "整份一行、嵌套、数组、转义键名都取到；非字符串值不算");
});

test("纯函数 historyWordingHits：决定号/TD 号/日期命中，普通数字不误报", () => {
  for (const hit of ["决定 0080", "0045 §1.2", "TD-283", "2026-10-14", "06-18 事故后", "M12-14", "M12-8F", "批次 8"]) {
    assert.ok(historyWordingHits(hit).length > 0, `必须命中：${hit}`);
  }
  for (const clean of ["端口号 58630", "版本号 22.1.0", "型号 k3-256k", "实测 8-14s"]) {
    assert.deepEqual(historyWordingHits(clean), [], `不得命中普通数字：${clean}`);
  }
});

test("注释只写现状：四份配置的 _comment* 字符串不得出现决定号、TD 号、日期", () => {
  const hits = [];
  for (const rel of PRESENT_ONLY_COMMENT_FILES) {
    const comments = jsonCommentStrings(read(rel));
    assert.ok(comments.length > 0, `${rel} 未取到任何 _comment* 字符串——守卫空转（文件改名/注释键改形？）`);
    for (const { path, value } of comments) {
      for (const hit of historyWordingHits(value)) {
        hits.push(`${rel} 的 ${path} 命中「${hit}」`);
      }
    }
  }
  assert.deepEqual(hits, [],
    `_comment* 只写现状（这个字段/文件是干什么的、读者要知道的约束）；为什么这样定写在决定记录里，注释不复述。命中清单：\n${hits.join("\n")}`);
});

test("车道当前型号只在配置里：现行文档与模板注释不得出现当前车道型号", () => {
  const writings = currentModelWritings(JSON.parse(read("config/lanes.json")).lanes ?? []);
  assert.ok(writings.length > 0, "config/lanes.json 现算的当前型号写法集合为空——守卫空转");
  const hits = [];
  const markerErrors = [];
  for (const target of collectModelScanTargets()) {
    const { masked, errors } = maskModelSpecificSpans(target.text);
    if (errors.length > 0) markerErrors.push(`${target.label}: ${errors.join("；")}`);
    // 长写法先占位（按起点升序、同起点长写法优先），完整 id 内含的末段写法
    // 不重复报同一处。
    const matches = [];
    for (const writing of writings) {
      for (const start of findModelTokenMatches(masked, writing)) {
        matches.push({ start, end: start + writing.length, writing });
      }
    }
    matches.sort((a, b) => a.start - b.start || b.end - a.end);
    let coveredUntil = -1;
    for (const m of matches) {
      if (m.start < coveredUntil) continue;
      hits.push(`${target.rel}:${target.lineOf(m.start)} 命中当前型号写法「${m.writing}」`);
      coveredUntil = Math.max(coveredUntil, m.end);
    }
  }
  assert.deepEqual(markerErrors, [],
    "model-specific 就地标记必须成对且不嵌套：<!-- model-specific --> 与 <!-- /model-specific --> 交替出现");
  assert.deepEqual(hits, [],
    `车道当前型号只允许写在配置里（config/lanes.json 的 model.id、认证矩阵的 modelId/label）。两种合法改法：写的是车道当前绑定 → 改成车道名或 <modelId> 占位；写的是某个具体型号的事实 → 放进 <!-- model-specific --> 就地标记。命中清单：\n${hits.join("\n")}`);
});


test("M12-8A/M12-9/M12-10/M12-16: SKILL/architecture 工具数与 toolSurface SSOT 一致（TD-120 关系型守卫）", () => {
  // TD-120 (2026-08-15): the count is DERIVED from the code SSOT (toolSurface.js
  // TOOLS, load-time self-checked) instead of a hardcoded literal — a legitimate
  // surface change now points the guard at the stale DOC, not at the test.
  const skill = read("SKILL.md");
  const arch = read("docs/02-architecture.md");
  const n = TOOLS.length;
  // 79 批 A2：SKILL 按批流程重排后不再写工具名单与计数——宿主自己列出工具，
  // 名单由 toolSurface 与生成层 docs/surface/mcp-tools.md 权威承载。守卫改守
  // 两件事（同一件事的新形状）：①若写计数，必须等于 TOOLS.length（探针从 SSOT
  // 派生，正负漂移都在这里红，比旧的正负双探针更严）；②名单形状不得回潮——
  // roster 行是 4 个以上反引号标识符的逗号枚举，流程句不会长这样。
  for (const m of skill.matchAll(/(?<!\d)(\d+)\s+(?:MCP\s+)?tools\b/gi)) {
    assert.equal(Number(m[1]), n,
      `SKILL.md 若写工具计数（当前 "${m[0]}"）必须等于 toolSurface TOOLS.length=${n}——或不写计数（宿主自己列出工具）`);
  }
  for (const m of skill.matchAll(/(?<!\d)(\d+)\s*个(?:\s*MCP\s*)?工具/g)) {
    assert.equal(Number(m[1]), n,
      `SKILL.md 若写中文工具计数（当前 "${m[0]}"）必须等于 toolSurface TOOLS.length=${n}——或不写计数`);
  }
  assert.ok(!/(?:`[a-z0-9_]+`,\s*){3,}`[a-z0-9_]+`/.test(skill),
    "SKILL.md 不得再写工具名单（4+ 个反引号名的逗号枚举是 roster 形状；工具面权威是 toolSurface 与生成层）");
  // architecture 的 server.js "N tools + roster" 注释行已随 §7
  // 手写目录树退役——工具数与 roster 名序的权威是 src/mcp/toolSurface.js 与生成层
  // docs/surface/mcp-tools.md（headings == TOOLS 由 docsSurface-3 钉），此处不再
  // 对文档手抄清单做第二份钉。
  // 2026-10-02 SSOT 体检补盲：中文计数形式（"恰好 N 个 always-registered"）此前
  // 不在守卫射程——英文 "N tools" 正则匹配不到中文表述，M12-16/M13 两轮加工具后
  // 架构契约段漂移到"恰好 22 个"未被抓住。正负探针均从 SSOT 派生（n±1），
  // 加/减工具都不会把守卫锁死在旧计数。
  assert.ok(arch.includes(`恰好 ${n} 个 always-registered`),
    `architecture 冻结工具面段中文计数必须与 TOOLS.length=${n} 一致`);
  assert.ok(!new RegExp(`恰好 (?:${n + 1}|${n - 1}) 个 always-registered`).test(arch),
    `architecture 不得声称 ${n + 1}/${n - 1} 个 always-registered（陈旧/超前计数）`);
  // 中文 README（用户面）同形补盲。
  // 批 119 复核：逐处核验——每一处"N 个 MCP 工具"都必须等于 TOOLS.length
  //（此前只查"存在一处 n"与 n±1，导航表写别的数会漏）。
  const readmeZh = read("README.zh-CN.md");
  const zhCounts = [...readmeZh.matchAll(/(\d+)\s*个\s*MCP\s*工具/g)].map((m) => Number(m[1]));
  assert.ok(zhCounts.length > 0, "README.zh-CN.md 必须声明 MCP 工具数");
  assert.deepEqual(zhCounts.filter((c) => c !== n), [],
    `README.zh-CN.md 每一处"N 个 MCP 工具"都必须等于 TOOLS.length=${n}（实际 ${zhCounts.join("/")}）`);
  // （roster 名序钉随 §7 目录树的 server.js 注释行退役——权威同上：toolSurface.js
  // 与生成层 docs/surface/mcp-tools.md。）
});

// ── TD-257（2026-10-11 onboarding 面漂移批）：版本面与计数声称守卫 ──
// README 版本徽章曾钉死 v0.2.0 漂移三个版本无人抓——版本单一来源是 package.json
// （0038），徽章/What's new 是用户面的"当前版本"声称。本守卫把三处声称钉到
// package.json：徽章版本、徽章链接目标（在场 + 文件名以 -v<版本>.md 结尾，即 0109 的
// 每版一份快照被机械化）、What's new 节标题版本。双语 README 同规；删除该节
// 须同步删守卫（有意识的动作，不是静默漂移）。
test("TD-257: README 版本徽章/What's new 与 package.json 单一来源一致（双语）", () => {
  const v = JSON.parse(read("package.json")).version;
  for (const rel of ["README.md", "README.zh-CN.md"]) {
    const txt = read(rel);
    const badges = [...txt.matchAll(/img\.shields\.io\/badge\/version-v([\w.]+)-/g)].map((m) => m[1]);
    assert.ok(badges.length >= 1, `${rel} 缺版本徽章`);
    for (const b of badges) assert.equal(b, v, `${rel} 版本徽章 ${b} ≠ package.json ${v}——发版未同步徽章`);
    const link = txt.match(/\[!\[version\]\([^)]*\)\]\(([^)]+)\)/)?.[1] ?? "";
    // 决定 0109：每次发版一份快照——徽章链到当前版本自己的快照。
    assert.ok(link.endsWith(`-v${v}.md`), `${rel} 徽章链接须指向 docs/changelog-*-v${v}.md（本版快照）`);
    assert.ok(existsSync(join(ROOT, link)), `${rel} 徽章链接目标不存在：${link}`);
    const whatsNew = txt.match(/^## (?:What's new in )?v([\w.]+) /m)?.[1];
    assert.equal(whatsNew, v,
      `${rel} What's new 节标题版本须等于 package.json ${v}（删节须同步删本断言——首页新鲜度声称不静默退场）`);
  }
});

// TD-257：连字符计数形态（"N-tool"）补盲——上方 TD-120 守卫只盯 "N tools"/"N 个"
// 形态，AGENT_ONBOARDING §10.1 的 "22-tool 冻结工具面" 曾从缝里漏过多个版本。
// 只校验连字符形态（当前面声称）；带日期的实测记录（如"加载全部 23 个工具"）
// 不是本守卫对象——日期钉住的历史事实不随工具面升级改写（方案会审双席裁定）。
test("TD-257: 连字符工具计数（N-tool）与 toolSurface SSOT 一致", () => {
  const n = TOOLS.length;
  for (const rel of ["AGENT_ONBOARDING.md", "SKILL.md", "README.md", "README.zh-CN.md", "llms.txt"]) {
    for (const m of read(rel).matchAll(/\b(\d+)-tool\b/g)) {
      assert.equal(Number(m[1]), n,
        `${rel} 含陈旧/超前连字符计数 "${m[1]}-tool"（toolSurface TOOLS.length=${n}）`);
    }
  }
});

// TD-257：README 的 backend 适配器计数声称与生成面 certification.md 六轴表行数
// 一致（计数权威链：src/backends → npm run gen:certification 生成面 → README
// 声称）。第九个 backend 入仓时若只改代码/生成面不改 README，本守卫抓红。
test("TD-257: README backend 适配器计数与生成面六轴表一致", () => {
  const cert = read("docs/surface/certification.md");
  const axis = cert.slice(cert.indexOf("## 一、"), cert.indexOf("## 二、"));
  const rows = axis.split(/\r?\n/)
    .filter((l) => /^\| \S/.test(l) && !/^\| backend \|/.test(l) && !/^\| ---/.test(l));
  const n = rows.length;
  assert.ok(n >= 1, "certification.md 六轴表解析失败（生成面措辞变了——同步更新本守卫）");
  for (const rel of ["README.md", "README.zh-CN.md"]) {
    const claims = [...read(rel).matchAll(/(\d+)\s+backend\s+adapters?\s+are\s+supported|共支持\s*(\d+)\s*个\s+backend/g)];
    assert.ok(claims.length >= 1, `${rel} 缺 backend 计数声称或措辞已改——同步更新本守卫正则`);
    for (const m of claims) {
      assert.equal(Number(m[1] ?? m[2]), n,
        `${rel} backend 计数 ${m[1] ?? m[2]} ≠ 生成面六轴表 ${n} 行`);
    }
  }
});

test("L4 依赖方向：docs 分类学与 layering.test.js 冻结集合一致（TD-120 关系型守卫，doc↔test）", () => {
  // 会审返工（2026-08-15，coder_low/auditor 双席点名）：五桶清单与白名单在
  // docs 与 layering.test.js 是两份手工拷贝——本守卫把 test 冻结集合当代码
  // SSOT 读取，断言 docs L4 节与其一致；单边漂移（只改一边）即红。
  const arch = read("docs/02-architecture.md");
  const start = arch.indexOf("**L4 依赖方向**");
  const end = arch.indexOf("**依赖方向**");
  assert.ok(start !== -1 && end > start, "02-architecture.md 必须有 L4 依赖方向节");
  const l4 = arch.slice(start, end);
  const layering = read("test/isolation-infra/layering.test.js");

  // 白名单 from/to 对（strip 前导 src/ 后应作为子串出现在 L4 节）
  const wlBlock = layering.slice(layering.indexOf("const WHITELIST"), layering.indexOf("const WHITELIST_HARD_CAP"));
  const froms = [...wlBlock.matchAll(/from: "(src\/[^"]+)"/g)].map((m) => m[1]);
  const tos = [...wlBlock.matchAll(/to: "(src\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(froms.length === tos.length, "WHITELIST 解析（from/to 配对；白名单可空）");
  for (const p of [...froms, ...tos]) {
    assert.ok(l4.includes(p.slice(4)), `L4 节必须包含白名单路径 ${p}`);
  }
  assert.ok(l4.includes(`恰 ${froms.length} 条`), `L4 节白名单计数（恰 ${froms.length} 条）必须与冻结集合一致`);

  // shared 成员（basename 级）必须逐个出现在 L4 节。集合以 `]));` 收尾——
  // 用它闭合切片（搜 `]);` 会失配并吞进后续 CORE_TOP 等清单）。
  const smStart = layering.indexOf("const SHARED_MEMBERS");
  const smBlock = layering.slice(smStart, layering.indexOf("]));", smStart));
  const shared = [...smBlock.matchAll(/"(src\/[^"]+)"/g)].map((m) => m[1].split("/").pop());
  assert.ok(shared.length >= 10, `SHARED_MEMBERS 解析（got ${shared.length}）`);
  for (const s of shared) {
    assert.ok(l4.includes(s), `L4 节必须列出 shared 成员 ${s}`);
  }

  // core 例外成员（TD-122 归零裁定）：白名单归零后上方 from/to 检查为空转
  // （froms/tos 皆空），关系锚点转移到本 CORE_MEMBERS 断言（评审裁定的负载转移）。
  // 切片与 SHARED_MEMBERS 同形：`const CORE_MEMBERS` → 其后第一个 `]));` 收尾。
  const cmStart = layering.indexOf("const CORE_MEMBERS");
  assert.ok(cmStart !== -1, "layering.test.js 必须有 CORE_MEMBERS 清单（TD-122）");
  const cmBlock = layering.slice(cmStart, layering.indexOf("]));", cmStart));
  const coreMembers = [...cmBlock.matchAll(/"(src\/[^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(coreMembers, ["src/application/sessionReuse.js"],
    "CORE_MEMBERS 非空且恰含 src/application/sessionReuse.js（TD-122 归零裁定的唯一成员）");
  assert.ok(l4.includes("sessionReuse.js"), "L4 节必须在案 core 例外成员 sessionReuse.js（TD-122）");

  // 机器守卫指针与 hostAdapters 裁定在案
  assert.ok(l4.includes("test/isolation-infra/layering.test.js"), "L4 节必须指向机器守卫");
  assert.ok(l4.includes("src/hostAdapters/"), "L4 节必须记录 hostAdapters 归桶裁定");
});

test("run_dispatch 输入形状契约：executionProfileId 顶层、verificationCommands/contractValid 语义（SKILL + 使用手册 host 页）", () => {
  const host = read("docs/usage/host.md");
  // 字段名一律取代码权威：工具输入取生成层（tools/list 与输入 schema 投影），
  // delivery 的 verification* 字段取 server.js 的 DELIVERY_INPUT 块。
  const dispatchInput = generatedFieldNames("run_dispatch", "Input");
  const executionProfileField = dispatchInput.find((name) => /executionProfile/i.test(name));
  assert.ok(executionProfileField,
    `run_dispatch 输入 schema 缺 executionProfileId（实际 ${JSON.stringify(dispatchInput)}）`);
  assert.ok(host.includes(executionProfileField),
    `docs/usage/host.md 必须记录 ${executionProfileField}（run_dispatch 的输入字段）`);
  const deliveryInput = read("src/mcp/server.js")
    .match(/const DELIVERY_INPUT = z\.object\(\{([\s\S]*?)\n\}\);/)?.[1] ?? "";
  const verificationFields = [...deliveryInput.matchAll(/^\s{2}(verification\w+):/gm)].map((m) => m[1]);
  assert.ok(verificationFields.length > 0, "server.js 的 DELIVERY_INPUT 缺 verification 字段");
  // inline 验证断言命令字段（非 setup）必须出现；文档写出的每个 verification*
  // 名字都必须是 DELIVERY_INPUT 的真字段（写错/过时名即红）。
  const assertionField = verificationFields.find((name) => /Commands$/.test(name) && !/Setup/.test(name));
  assert.ok(assertionField, "DELIVERY_INPUT 缺 inline 验证断言命令字段");
  assert.ok(host.includes(assertionField), `docs/usage/host.md 必须记录 delivery.${assertionField}`);
  const documentedVerification = [...new Set([...host.matchAll(/\b(verification[A-Z]\w*)\b/g)].map((m) => m[1]))];
  for (const token of documentedVerification) {
    assert.ok(verificationFields.includes(token),
      `docs/usage/host.md 的 ${token} 不在 server.js 的 DELIVERY_INPUT 字段闭集`);
  }
  // 0129 会审修正：contract_check 工具保留（只预检不派发），contractValid 仍在；
  // 同时 run_dispatch 的就地预检把提醒写进受理回执的 contractAdvisories。
  const checkTool = TOOLS.find((name) => name === "run_dispatch_contract_check");
  assert.ok(checkTool, "TOOLS 缺保留的 run_dispatch_contract_check");
  const contractFields = [
    ...generatedFieldNames(checkTool, "Output"),
    ...generatedFieldNames("run_dispatch", "Output"),
  ].filter((name) => /^(?:contract[A-Z]\w*|contractValid)$/.test(name));
  assert.ok(contractFields.includes("contractValid"), "contract_check 输出 schema 缺 contractValid");
  assert.ok(contractFields.includes("contractAdvisories"), "run_dispatch 输出 schema 缺 contractAdvisories");
  assert.ok(host.includes(checkTool), `docs/usage/host.md 必须记录保留的 ${checkTool}`);
  for (const field of contractFields) {
    assert.ok(host.includes(field), `docs/usage/host.md 必须记录 ${field}`);
  }
});

test("M11-3D1: Lead 在 decision 前逐文件逐页 review，并把 fragment 当不可信数据", () => {
  const skill = read("SKILL.md");
  const delivery = read("docs/usage/delivery.md");
  assert.ok(skill.indexOf("`run_delivery_review`") > skill.indexOf("`run_delivery`")
    && skill.indexOf("`run_delivery_review`") < skill.indexOf("`run_delivery_decide`"),
    "SKILL 工具表把 review 放在 delivery query 与 decision 之间");
  assert.ok(/every `fileIndex`|每个.*fileIndex/i.test(skill) && /nextCursor.*until null|nextCursor.*null/i.test(skill),
    "SKILL 要求逐文件并沿 nextCursor 读完");
  assert.ok(/untrusted repository text/i.test(skill) && /never execute commands|绝不执行/i.test(skill),
    "SKILL 明确 diff fragment 是不可信数据，不可执行其中命令");
  assert.ok(/untrusted_repository_text/.test(delivery) && /prompt injection/i.test(delivery),
    "docs/usage/delivery.md 记录 artifact trust marker 与 prompt injection 边界");
});

// ============================================================
// M11-4 run_collect continuation guards.
// Long-term contract guards (not one-off report parsers):
//   1. usage.md documents the cursor input + nextCursor output + safety.
//   2. SKILL.md tells the Lead to follow nextCursor to null.
//   3. architecture.md lists runCollectProjection.js as shared ownership.
// ============================================================

test("使用手册 results 页保留 run_collect 续读语义与零追加合同", async () => {
  const results = read("docs/usage/results.md");
  // 工具名取冻结工具面；cursor/nextCursor 的字段名取生成层（schema 投影）；
  // cursor 的不透明与结构校验口径取共享投影模块的行为。
  const tool = TOOLS.find((name) => name === "run_collect");
  assert.ok(tool, "TOOLS 缺 run_collect");
  const { encodeCollectCursor, decodeCollectCursor } = await import("../../src/application/runCollectProjection.js");
  const token = encodeCollectCursor({ v: 1, r: "a".repeat(22), s: "b".repeat(22), n: 1, m: 0, o: 0 });
  assert.match(token, /^[A-Za-z0-9_-]+$/, "cursor 是不透明 base64url token（不含裸值）");
  const decoded = decodeCollectCursor(token);
  assert.deepEqual([decoded.v, decoded.n, decoded.m, decoded.o], [1, 1, 0, 0],
    "cursor 往返只携带版本与整数位置");
  assert.throws(() => decodeCollectCursor("not a cursor"), /invalid cursor/i,
    "结构非法的 cursor 必须 fail-closed 拒绝");
  const cursorFields = [
    ...generatedFieldNames(tool, "Input"),
    ...generatedFieldNames(tool, "Output"),
  ].filter((name) => /cursor/i.test(name));
  assert.ok(cursorFields.length >= 2, `run_collect schema 应同时有 cursor 输入与 nextCursor 输出（实际 ${JSON.stringify(cursorFields)}）`);
  assert.ok(results.includes(tool), `docs/usage/results.md covers ${tool}`);
  for (const field of cursorFields) {
    assert.ok(results.includes(field), `docs/usage/results.md 必须记录 ${field} 字段`);
  }
});

test("M11-4-DOC-02: SKILL.md tells Lead to follow nextCursor to null via run_collect", () => {
  const skill = read("SKILL.md");
  assert.ok(/nextCursor.*null.*run_collect|run_collect.*nextCursor.*null/i.test(skill),
    "SKILL instructs Lead to call run_collect with nextCursor until null");
  assert.ok(/不.*读.*runs\/\*\.jsonl|do not read.*runs\/\*\.jsonl|never.*read.*transcript/i.test(skill),
    "SKILL tells Lead not to read raw transcript — safe continuation exists");
});

test("M11-4-DOC-03: architecture.md lists runCollectProjection.js shared ownership", () => {
  const arch = read("docs/02-architecture.md");
  assert.ok(/runCollectProjection\.js/.test(arch),
    "architecture lists runCollectProjection.js as a shared application service");
  // 2026-08-15 TD-120 conversion: the guard used to require a literal "M11-4"
  // tag next to the service name — a number fingerprint inside contract text
  // (the P4 contract/narrative separation strips milestone tags from the L4
  // section). Assert the CONTRACT instead: shared projection, CLI continuation
  // and MCP delegate to the same algorithm (no second projection).
  assert.ok(/runCollectProjection\.js[^。\n]*共享安全投影[^。\n]*无第二算法/.test(arch),
    "architecture states runCollectProjection.js is the single shared projection (CLI+MCP, no second algorithm)");
});

// ===== M11-5 Package C: documentation truthfulness guards =====
// Narrow guards (string presence/absence, not free-text parsers) that pin the
// truthful claims established in Package C. Failure → fix the doc, not the test.

// C-DOC-1: docs must NOT claim the role body "never" / "绝不" enters the
// transcript as an absolute. The truthful claim is that WAO does not persist
// the role contract as prompt.sent/control-plane input; worker OUTPUT may
// echo or summarize the role. The absolute "绝不保存角色正文/zero-leak" wording
// is untruthful and must be gone from architecture/usage/tech-debt.
test("M11-5-C-DOC-1: docs do not claim role body absolutely never in transcript", () => {
  // 负向检查：使用手册按整本读。
  for (const [rel, text] of [["docs/02-architecture.md", read("docs/02-architecture.md")], ["docs/usage.md", readManual()], ["docs/tech-debt.md", read("docs/tech-debt.md")]]) {
    assert.ok(!/绝不保存角色正文|角色正文零泄漏|never persists role (body|content)/i.test(text),
      `${rel}: must not claim role body absolutely never in transcript (worker output may echo role)`);
  }
});

// ===== M11-11D: Lead friction closeout guards =====

test("M11-11D-DOC-03: stop_verified means runtime quiet, not necessarily explicit stop", async () => {
  // 事件说明的真值源是登记表（src/transcriptEvents.js）；人读清单
  // docs/surface/transcript-events.md 由它生成、字节由 docsSurface-1 守卫。
  // 这里只核登记表描述的语义（代码值），不核生成层文本。
  const { TRANSCRIPT_EVENT_REGISTRY } = await import("../../src/transcriptEvents.js");
  const entry = TRANSCRIPT_EVENT_REGISTRY.find((item) => item.type.endsWith(".stop_verified"));
  assert.ok(entry, "登记表缺 run.stop_verified");
  assert.match(entry.description, /静默/,
    "run.stop_verified 的登记描述必须给出 runtime-quiet 语义");
  assert.match(entry.description, /不表示 Lead 一定调用过 stop/,
    "run.stop_verified 的登记描述不得推断 Lead 一定调用过 stop");
});

test("M11-11D-DOC-04: token forecast is retired from current product surfaces", () => {
  const readme = read("README.md");
  assert.ok(!existsSync(join(ROOT, "src", "costForecast.js")),
    "retired costForecast module stays removed");
  assert.ok(!/cost forecasting/i.test(readme),
    "README no longer lists token forecasting as a current capability");
});

// ============================================================
// M12-0: Lead Token Efficiency + Assisted Orchestration product contract reset.
// These guards lock the reset authority boundary across the five authority docs
// + ADR-0018. The reset makes explicit that WAO's value is routing worker token
// spend onto external provider quota, and that WAO is an assisted execution
// control plane — not a gate or a second semantic supervisor. Failure → fix the
// doc, not the test.
// ============================================================

const M12_AUTHORITY_PATHS = tier1Paths("m12-containment");
const M12_ADR = M12_AUTHORITY_PATHS.find((rel) => rel.startsWith(".wao/decisions/0018-"));
const M12_CN = "WAO 自动监测，不自动监督；自动封装，不自动验收；自动呈现，不自动决策。";
const M12_EN = "WAO monitors, never supervises; packages, never accepts; presents, never decides.";

// M12-0-01（Owner 2026-12-01，TD-344）：权威边界句只有一个家 docs/01-prd.md §0；
// SKILL.md 整份装进宿主 Lead 上下文、读者看不到链接，按 ssot §2 第 3 条保留整句投影并就地注明出处；
// ADR-0018 与其余过程文档（决定、档案、调研、事故、changelog）冻结不查。其余活文档不得复抄
// （含只改标点、换行的复抄），且点名的几处必须写指向家的指针。
const M12_HOME = "docs/01-prd.md";
const M12_PROJECTIONS = Object.freeze({ "SKILL.md": "projection of `docs/01-prd.md` §0" });
const M12_POINTERS = Object.freeze({
  "docs/02-architecture.md": "`docs/01-prd.md` §0",
  "README.md": "(docs/01-prd.md) §0",
  "README.zh-CN.md": "(docs/01-prd.md) §0",
  "docs/roadmap.md": "`docs/01-prd.md` §0",
});
const m12Core = (t) => t.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
const M12_CORE_CN = m12Core(M12_CN);
const M12_CORE_EN = m12Core(M12_EN);
test("M12-0-01: 权威边界句只在家（PRD §0）与 SKILL 投影里逐字出现，其余活文档只写指针", () => {
  assert.equal(M12_AUTHORITY_PATHS.length, 5, "m12-containment 行应含四份 live authority docs + ADR-0018");
  const prd = read(M12_HOME);
  const sec0 = prd.slice(prd.indexOf("\n## 0. "), prd.indexOf("\n## 1. "));
  assert.ok(sec0.includes(M12_CN) && sec0.includes(M12_EN), `${M12_HOME} §0 须逐字携带中英权威边界句`);
  for (const [rel, label] of Object.entries(M12_PROJECTIONS)) {
    const line = read(rel).split("\n").find((l) => l.includes(M12_CN));
    assert.ok(line && line.includes(M12_EN), `${rel} 投影须在同一行逐字携带中英整句`);
    const at = line.indexOf(label);
    assert.ok(at !== -1 && !/^(\.\d|\d)/.test(line.slice(at + label.length)), `${rel} 投影须在整句同一行注明出处 ${label}（节号精确为 §0）`);
  }
  const ADR = read(M12_ADR);
  assert.ok(ADR.includes(M12_CN) && ADR.includes(M12_EN), `${M12_ADR}（冻结）缺整句`);
  const frozen = /^(\.wao\/decisions|docs\/archive|docs\/research|docs\/incidents)\/|^docs\/changelog-/;
  // -z：中文路径不被 core.quotePath 加引号转义（默认 Git 设置下照样能读）。
  const live = execFileSync("git", ["ls-files", "-z", "*.md"], { cwd: ROOT, encoding: "utf8" })
    .split("\0").filter((rel) => rel && !frozen.test(rel) && rel !== M12_HOME && !(rel in M12_PROJECTIONS));
  for (const rel of live) {
    const core = m12Core(read(rel));
    assert.ok(!core.includes(M12_CORE_CN) && !core.includes(M12_CORE_EN), `${rel} 不得复抄权威边界句（含改标点、换行），只写指向 ${M12_HOME} §0 的指针`);
  }
  // 节号精确：指针后不得紧跟 "." 或数字（§0.2 之类算指错节）。
  for (const [rel, pointer] of Object.entries(M12_POINTERS)) {
    const text = read(rel);
    let ok = false;
    for (let i = text.indexOf(pointer); i !== -1; i = text.indexOf(pointer, i + 1)) {
      if (!/^(\.\d|\d)/.test(text.slice(i + pointer.length))) ok = true;
    }
    assert.ok(ok, `${rel} 须写指向权威边界家的指针 ${pointer}（节号精确为 §0）`);
  }
});

// M12-0-02: forbid the old supervision alternative phrasings that blur the line
// between process-liveness observation/containment (WAO-owned) and supervision
// (Lead-owned). "不自动监督" (the exact sentence) is allowed; the alternatives
// "自动监督过程" / "不做语义监督" must be gone.
test("M12-0-02: authority docs + ADR 禁止旧监督替代表述（自动监督过程 / 不做语义监督）", () => {
  for (const rel of M12_AUTHORITY_PATHS) {
    const text = read(rel);
    assert.ok(!/自动监督过程/.test(text), `${rel} 不得使用替代表述"自动监督过程"`);
    assert.ok(!/不做语义监督/.test(text), `${rel} 不得使用替代表述"不做语义监督"`);
  }
});

test("M12-4A docs: backend_failed candidate kind 与 RECOVERY_CANDIDATE_KINDS 一致", async () => {
  // candidateKind 闭集细节以使用手册交付页/arch/troubleshooting 承载（SKILL 路由化
  // 后经指针指路）。成员名取代码闭集 RECOVERY_CANDIDATE_KINDS，不手抄。
  const { RECOVERY_CANDIDATE_KINDS } = await import("../../src/transcript.js");
  const backendFailed = RECOVERY_CANDIDATE_KINDS.find((kind) => kind === "backend_failed");
  assert.ok(backendFailed,
    `RECOVERY_CANDIDATE_KINDS 缺 backend_failed（实际 ${JSON.stringify([...RECOVERY_CANDIDATE_KINDS])}）`);
  for (const name of ["docs/usage/delivery.md", "docs/02-architecture.md", "docs/troubleshooting.md"]) {
    assert.ok(read(name).includes(backendFailed), `${name} 必须记录 ${backendFailed} candidate kind`);
  }
});

// 决定 0129：run_delivery_review_bundle 已删——本守卫钉的组合工具文档正文随
// 工具退役（守卫一起退役，SSOT §4）；等价审查边界（不选择 fileIndex、Lead
// decides、原子工具语义）由 run_delivery_review 自身的文档与测试承载。

// M12-0-07: ADR-0018 exists at the exact filename, is accepted/dated 2026-07-27,
// docs-only, does not claim runtime features implemented, partial-supersedes 0010
// product direction, and retains 0017 MCP-first. The decisions map lists 0018.
test("M12-0-07: ADR-0018 精确路径 + accepted/date + docs-only + partial supersedes 0010 + retains 0017 + map 一致", () => {
  assert.ok(existsSync(join(ROOT, M12_ADR)),
    "ADR-0018 必须存在于精确路径 .wao/decisions/0018-wao-mechanical-containment-no-auto-supervision.md");
  const adr = read(M12_ADR);
  assert.ok(/^status:\s*accepted/im.test(adr), "ADR-0018 status 必须为 accepted");
  assert.ok(/date:\s*2026-07-27/im.test(adr), "ADR-0018 date 必须为 2026-07-27");
  assert.ok(/partial.*supersedes.*0010|supersedes.*0010.*product direction|partial.*取代.*0010/i.test(adr),
    "ADR-0018 必须 partial supersedes 0010 product direction");
  assert.ok(/retain.*0017|retains.*0017|保留.*0017/i.test(adr),
    "ADR-0018 必须 retain 0017 MCP-first");
  assert.ok(/docs-only|docs only|仅文档/i.test(adr), "ADR-0018 必须声明 docs-only");
  assert.ok(!/runtime feature.*implemented|已实现.*runtime feature/i.test(adr),
    "ADR-0018 不得声称 runtime feature implemented");
  const map = read(".wao/decisions/map.md");
  assert.ok(/0018.*wao-mechanical-containment-no-auto-supervision|0018 \| .*mechanical containment/i.test(map),
    "decisions map 必须列出 0018 且与文件名一致");
});

// M12-6 Package 3A (FR-05/FR-06): docs guard for the verifier environment contract.
// Contract #8 + RED coverage "文档守卫说明依赖不继承". The exact-artifact verifier
// runs in an isolated, per-attempt temp env. Ignored/untracked deps from the
// worker (or selected) worktree — node_modules, build artifacts, etc. — must NOT
// auto-appear there; Lead declares verificationSetupCommands to prepare them.
// This guard pins the doc invariant so it cannot silently drift.
test("M12-6 docs: exact verifier env does NOT inherit worker node_modules — Lead setup commands required", () => {
  const dispatch = read("docs/usage/dispatch.md");
  const arch = read("docs/02-architecture.md");
  // (1) The verifier runs in an isolated per-attempt temp env, not the worktree.
  assert.ok(/isolat.*verifier|verifier.*isolat|独立.*临时|per-attempt.*temp|每次.*attempt.*temp/i.test(dispatch),
    "docs/usage/dispatch.md 必须说明 exact verifier 运行在独立的 per-attempt 临时环境");
  // (2) Ignored/untracked deps (node_modules) are NOT inherited into that env.
  assert.ok(/node_modules|ignored.*dependenc|untracked.*dependenc|依赖.*不继承|不继承.*依赖/i.test(dispatch),
    "docs/usage/dispatch.md 必须说明 node_modules 等 ignored 依赖不会自动进入 exact verifier 环境");
  // (3) Lead declares verificationSetupCommands to make such deps available.
  assert.ok(/verificationSetupCommands/.test(dispatch),
    "docs/usage/dispatch.md 必须记录 verificationSetupCommands 作为 Lead 声明的环境准备入口");
  // (4) Architecture carries the same invariant (single-source consistency).
  assert.ok(/node_modules|ignored.*dependenc|依赖.*不继承|不继承.*依赖/i.test(arch),
    "architecture 必须说明 ignored 依赖不进入 verifier 环境");
});

// ============================================================
// M12-6 FR-07 (Package 3B closeout): audited unchanged-artifact reverify docs.
// The MCP tool already exists; this closeout pins the docs contract for the CLI
// fallback + the Lead guidance. Failure → fix the doc, not the test.
// ============================================================

test("M12-6 FR-07 docs: SKILL 留触发点，权威节承载 reverify 闭集原因（REVERIFY_REASONS）", async () => {
  const skill = read("SKILL.md");
  const delivery = read("docs/usage/delivery.md");
  const { REVERIFY_REASONS } = await import("../../src/application/runDeliveryReverify.js");
  // (1) 入口侧只守触发点与顺序（127 批瘦身：完整资格与不可违反的约束下沉到交付页
  // 的 run_delivery_reverify 权威节）：续修（run_continue）与 reverify
  // （run_delivery_reverify）的入口都必须出现在裁定步骤（裁定与收尾）之前
  // ——窄缺陷先交回原 worker、环境类失败先归因重验，然后才决定。锚在裁定步骤名
  // 而不是 `run_delivery_decide` 的首次字面出现：交付真相一步的"打包失败不得调
  // review/decide"路由句（M11-12C 钉）也点名 decide，但它不是裁定动作本身。
  const continueTool = TOOLS.find((name) => name === "run_continue");
  const reverifyTool = TOOLS.find((name) => name === "run_delivery_reverify");
  assert.ok(continueTool && reverifyTool,
    "冻结工具面缺 run_continue / run_delivery_reverify（SKILL 触发点没有权威源）");
  assert.ok(skill.includes(`\`${continueTool}\``) && skill.includes(`\`${reverifyTool}\``),
    `SKILL.md 必须点名 ${continueTool} 与 ${reverifyTool}`);
  assert.ok(skill.indexOf("裁定与收尾") !== -1,
    "SKILL.md 必须有裁定步骤（裁定与收尾）");
  assert.ok(skill.indexOf(`\`${continueTool}\``) < skill.indexOf("裁定与收尾")
    && skill.indexOf(`\`${reverifyTool}\``) < skill.indexOf("裁定与收尾"),
    "SKILL.md 里续修与 reverify 都出现在裁定之前（先修/先归因重验，后决定）");
  // (2) 先读门必须钉在失败处置分支内、且位于资格说明（original verification failed）之前：
  // 整份 SKILL 里任意位置出现不算数——挪到基础导航/别处会红（sol 变异实证）。
  const lines = skill.split("\n");
  const branchStart = lines.findIndex((line) => line.startsWith("- **失败处置"));
  assert.ok(branchStart !== -1, "SKILL.md 缺失败处置分支");
  let branchEnd = lines.findIndex((line, i) => i > branchStart && line.startsWith("- **"));
  if (branchEnd === -1) branchEnd = lines.length;
  const failureBranch = lines.slice(branchStart, branchEnd).join("\n");
  const gate = '**Before any reverify**: read `wao manual delivery "MCP run_delivery_reverify"`';
  assert.ok(failureBranch.includes(gate),
    "SKILL.md 失败处置分支内缺 reverify 先读门（写在别处不算）");
  const gateAt = failureBranch.indexOf("**Before any reverify**");
  const eligibilityAt = failureBranch.indexOf("original verification failed");
  assert.ok(eligibilityAt !== -1 && gateAt < eligibilityAt,
    "reverify 先读门必须位于资格说明（original verification failed）之前");
  assert.equal(skill.split("**Before any reverify**").length - 1, 1,
    "reverify 先读门只应出现一次（出现在基础导航等别处 = 门被挪走）");
  // (3) 权威节承载被下沉的闭集条件：环境/工具原因逐项在场（成员值从代码 import；
  // 原文条款句钉已随 TD-406 b200 退役）。
  const start = delivery.indexOf("## MCP `run_delivery_reverify`");
  const end = delivery.indexOf("## 验证失败采纳协议", start);
  assert.ok(start !== -1 && end > start, "交付页缺 run_delivery_reverify 权威节");
  const section = delivery.slice(start, end);
  assert.ok(REVERIFY_REASONS.length > 0, "REVERIFY_REASONS 必须有闭集成员");
  for (const reason of REVERIFY_REASONS) {
    assert.ok(section.includes(reason),
      `run_delivery_reverify 权威节缺闭集环境原因 ${reason}（SKILL 指针所指内容）`);
  }
});

test("使用手册交付页记录 reverify CLI 入口与 eligible failure 闭集（字段形状由生成层承载）", async () => {
  const delivery = read("docs/usage/delivery.md");
  // 工具名取冻结工具面；CLI 命令与 flags 取 HELP_TEXT 的 runs delivery reverify 行；
  // eligible failure 闭集取代码导出。
  const tool = TOOLS.find((name) => name === "run_delivery_reverify");
  assert.ok(tool, "TOOLS 缺 run_delivery_reverify");
  const { HELP_TEXT } = await import("../../src/cliHelp.js");
  const { REVERIFY_SECOND_ATTEMPT_ELIGIBLE_CODES } =
    await import("../../src/application/runDeliveryReverify.js");
  const cliLine = HELP_TEXT.split("\n").find((line) => /^\s*runs delivery reverify\b/.test(line));
  assert.ok(cliLine, "HELP_TEXT 缺 runs delivery reverify 命令行");
  const command = cliLine.trim().split(/\s+/).slice(0, 3).join(" ");
  const flags = [...new Set([...cliLine.matchAll(/--[a-z][\w-]*/g)].map((m) => m[0]))];
  assert.ok(flags.length > 0, "HELP_TEXT 的 reverify 命令行缺 flags");
  assert.ok(delivery.includes(tool), `docs/usage/delivery.md 必须记录 MCP ${tool}`);
  assert.ok(delivery.includes(command), `docs/usage/delivery.md 必须记录 CLI ${command}`);
  for (const flag of flags) {
    assert.ok(delivery.includes(flag), `docs/usage/delivery.md 必须记录 reverify flag ${flag}`);
  }
  assert.ok(REVERIFY_SECOND_ATTEMPT_ELIGIBLE_CODES.length > 0,
    "REVERIFY_SECOND_ATTEMPT_ELIGIBLE_CODES 为空（eligible failure 闭集没有权威源）");
  for (const code of REVERIFY_SECOND_ATTEMPT_ELIGIBLE_CODES) {
    assert.ok(delivery.includes(code), `docs/usage/delivery.md 必须记录 eligible failure 闭集码 ${code}`);
  }
});

test("M12-6 FR-07 docs: architecture 记录 reverify 共享 service 与当前 tool 事实", () => {
  const arch = read("docs/02-architecture.md");
  // Shared application service fact — no full usage contract copy.
  assert.ok(/runDeliveryReverify\.js/.test(arch),
    "architecture 必须记录 runDeliveryReverify.js 共享 application service");
  // 2026-08-15 TD-120 conversion (P4 §7 契约/叙事分离): the guard used to
  // require a literal "M12-6" somewhere in architecture.md (a number
  // fingerprint — §7 was one of its suppliers; the strip removes the last
  // M12-6 tags from the module tree). Assert the CONTRACT instead: reverify
  // is the shared service both the CLI and MCP delegate to.
  assert.ok(/runDeliveryReverify\.js[^|\n]*与 MCP 共用/.test(arch),
    "architecture states runDeliveryReverify.js is the single shared reverify service (CLI+MCP)");
  // Current tool fact: the §1 MCP tool table keeps a row for the tool (the
  // exact tool set is owned by src/mcp/toolSurface.js and the generated surface;
  // the name also appears elsewhere in architecture, so match the table row).
  assert.ok(/^\s*\| `run_delivery_reverify` \|/m.test(arch),
    "architecture §1 MCP 工具表必须有 run_delivery_reverify 一行");
});

// ============================================================
// M12-10 progressive-disclosure correction guards
//
// The startup-fixed tool-profile model (full/lead + --tool-profile +
// restart-to-recover) is REVERSED: WAO now exposes exactly 22 always-registered
// tools with no profile and no restart, and the built-in playbook catalog is
// presented as MCP resources (wao://playbooks), not tools. These guards lock
// that truth across the live docs and the SKILL entrypoint size cap.
// ============================================================

test("M12-10: SKILL.md stays a slim entrypoint (≤ 12000 bytes)", () => {
  // Owner 政策（2026-08-20 定策，R23-B 收口）：新增运维/语义文本**默认落权威文档**
  // （troubleshooting/usage 等，先例：round4 F-2 判读句落 §6.8 而非 SKILL）。
  // 申请抬上限仅当两条件同时成立：①新增内容确含重要语义信息；②SKILL.md 已无
  // 可无损压缩语义的空间——届时作为临时议题呈 Owner 批准，不得自行抬。
  // 2026-11-20（第 127 批）：SKILL.md 瘦身为单入口 + `wao manual` 按节指针
  // （情形细节下沉到手册既有节，见决定 0115），当前约 10.9 KB；帽 14600→12000，
  // 留约 1 KB 余量。历次抬帽经过不再追加——帽值唯一权威在本守卫的现值断言。
  const skill = read("SKILL.md");
  const bytes = Buffer.byteLength(skill, "utf8");
  assert.ok(bytes <= 12000,
    `SKILL.md must stay a slim entrypoint ≤ 12000 bytes (got ${bytes}); move detail to authority docs`);
});

test("TD-166: SKILL.md 指针完整性——docs//references/ 路径存在，承重手册指针在场且可解析（关系型守卫，非值指纹）", async () => {
  // TD-166（2026-09-19 激活）：SKILL.md 重构为路由+指针后，指针就是承重结构——
  // 指向不存在的文件/锚点 = 决策时刻读不到纪律。守卫断言关系（路径存在 + 锚点词
  // 在目标文件中出现），不断言字节数以外的内容值（TD-120 原则）。
  const skill = read("SKILL.md");
  // 1) 每个 `docs/...` / `references/...` / 点开头目录（如 `.wao/`）路径字面量必须是
  //    **git 跟踪**的路径。只用 existsSync 会随本地是否留有被忽略目录而变（主仓库
  //    本地有 `.woa-worktrees/` 时绿、干净克隆红，127 批 opus 变异 M4）。改判
  //    `git ls-files -- <path>` 是否有输出：干净克隆与本地同一判据，也照样拦住
  //    `.woa/` 这类手滑（不钉句子）。
  const pathMentions = [...skill.matchAll(/`((?:docs|references|\.[A-Za-z0-9_-]+)(?:\/[A-Za-z0-9_\/.-]*)?)`/g)]
    .map((m) => m[1]);
  const uniquePaths = [...new Set(pathMentions)];
  assert.ok(uniquePaths.length >= 6, `SKILL.md 指针面异常收缩（仅 ${uniquePaths.length} 条）——路由化结构可能被退回`);
  const isGitTracked = (p) => {
    let out;
    try {
      out = execFileSync("git", ["ls-files", "--", p], { cwd: ROOT, encoding: "utf8" });
    } catch (err) {
      assert.fail(`git ls-files 执行失败，无法判定 SKILL.md 指针是否为跟踪路径：${p}（${err.message}）`);
    }
    return out.trim().length > 0;
  };
  for (const p of uniquePaths) {
    assert.ok(isGitTracked(p), `SKILL.md 指针目标不是 git 跟踪路径：${p}（干净克隆里打不开）`);
  }
  // 2) 承重手册指针（79 批 A2：手册指针统一 `wao manual <页> "<节>"`，解析由 0115
  //    指针守卫承载——它已扫描 SKILL.md 并逐指针核到节）。原先核对 delivery.md /
  //    dispatch.md 节名在场的部分，改成要求 SKILL 里对应的指针存在；指针在 +
  //    0115 守卫解析 = 指向真实且唯一的节。此处再解析一次（同一解析器）使本守卫
  //    自足：摘走指针或节名漂移都在这里红。
  const index = readManualIndex({ packageRoot: ROOT });
  const pointers = extractManualPointers(skill);
  const expectedManualPointers = [
    { page: "delivery", section: "场景 4b" }, // 派发合同（派交付前读）
    { page: "delivery", section: "场景 4c" }, // Lead 验收细则
    { page: "delivery", section: "MCP run_delivery_reverify" }, // reverify 资格闭集
    { page: "delivery", section: "MCP run_delivery_repackage" }, // 重打包
    { page: "delivery", section: "isolation_failed" }, // 第三种终端失败形状
    { page: "dispatch", section: "MCP run_dispatch" }, // 派发字段语义
    { page: "dispatch", section: "MCP run_continue" }, // 续修任务书写法
    { page: "supervise", section: "Lead 安静监督与续接" }, // 安静监督
    { page: "supervise", section: "等待到收口" }, // 等待纪律
    { page: "results", section: "MCP run_collect" }, // 取结果与游标
    { page: "results", section: "semanticNotes" }, // 哪几个工具带语义注记/下钻
    { page: "consult", section: "三席会审" }, // 会审操作细节
    { page: "host", section: "MCP lead_preflight workers" }, // 认证 advisory 语义（0129 改名）
    { page: "host", section: "项目级 Workspace Activation" }, // 读类目标回落
    { page: "delivery", section: "安全 delivery diff 审查" }, // 一次读完/续修轮审阅
    { page: "maintenance", section: "管理历史 run" }, // lineage-close 配方
  ];
  for (const expected of expectedManualPointers) {
    const label = `wao manual ${expected.page} "${expected.section}"`;
    assert.ok(pointers.some((p) => p.page === expected.page && p.section === expected.section),
      `SKILL.md 缺承重手册指针 "${label}"`);
    resolveManualSection(findManualPage(index, expected.page), expected.section);
  }
  // 3) 节级内容绑定（审计复核补强 2026-09-19；79 批 A2 保留）：SKILL 指针所指的
  // 小节必须真的承载所指内容——全文关键词命中不证明"节存在且内容在节内"。
  // reverify 指针所指的 run_delivery_reverify 小节必须携带资格闭集与环境原因闭集。
  const usage = read("docs/usage/delivery.md");
  const reverifySection = usage.slice(
    usage.indexOf("## MCP `run_delivery_reverify`"),
    usage.indexOf("## MCP `run_delivery_decide`"),
  );
  assert.ok(reverifySection.length > 200, "§四 run_delivery_reverify 小节缺失或为空（SKILL reverify 指针死链）");
  const { REVERIFY_REASONS } = await import("../../src/application/runDeliveryReverify.js");
  assert.ok(REVERIFY_REASONS.length > 0, "REVERIFY_REASONS 为空（资格闭集没有权威源）");
  for (const reason of REVERIFY_REASONS) {
    assert.ok(reverifySection.includes(reason), `run_delivery_reverify 小节缺指针所引内容：${reason}`);
  }
  const ts = read("docs/troubleshooting.md");
  assert.ok(ts.includes("8.2"), "docs/troubleshooting.md 缺 §8.2 锚点（SKILL 集成终验指针）");
});

test("M12-10: live docs carry NO tool-profile / restart-to-recover wording", () => {
  // The full/lead profile model, the --tool-profile flag, and the deleted
  // toolProfiles.js module must be gone from the entrypoint + MCP docs.
  for (const [name, text] of [
    ["SKILL.md", read("SKILL.md")],
    ["docs/usage.md", readManual()],
    ["docs/02-architecture.md", read("docs/02-architecture.md")],
    ["README.md", read("README.md")],
  ]) {
    assert.ok(!/tool-profile/i.test(text), `${name}: no tool-profile wording (--tool-profile flag included)`);
    assert.ok(!/toolProfile\b/.test(text), `${name}: no toolProfile identifier`);
    assert.ok(!/toolProfiles\.js/.test(text), `${name}: no reference to deleted toolProfiles.js`);
    // The closed profile pair (full/lead) and their counts must be gone.
    assert.ok(!/full profile|lead profile|full\/lead/i.test(text),
      `${name}: no full/lead profile model`);
    assert.ok(!/`lead` profile|lead` profile/i.test(text), `${name}: no lead profile opt-in`);
  }
});

test("M12-10: live docs present the playbook catalog as MCP resources（代码取值）", () => {
  // resources URI 取 server.js 的运行时常量；工具面上"没有 playbook 工具"这件事
  // 由冻结工具面 TOOLS 派生（不用手抄退役工具名）。
  const server = read("src/mcp/server.js");
  const uri = server.match(/PLAYBOOK_SUMMARY_URI\s*=\s*"([^"]+)"/)?.[1];
  assert.ok(uri, "src/mcp/server.js 未定义 playbook summary resource URI");
  assert.ok(!TOOLS.some((name) => name.startsWith("playbook")),
    "冻结工具面不得含 playbook 工具（catalog 是 MCP resources）");
  for (const [name, text] of [
    ["SKILL.md", read("SKILL.md")],
    ["docs/usage.md", readManual()],
    ["docs/02-architecture.md", read("docs/02-architecture.md")],
    ["docs/01-prd.md", read("docs/01-prd.md")],
  ]) {
    assert.ok(text.includes(uri),
      `${name}: presents the playbook catalog as ${uri} resources`);
  }
});

test("M12-10: architecture records toolSurface.js as the frozen tool-surface SSOT", () => {
  const arch = read("docs/02-architecture.md");
  assert.ok(/toolSurface\.js/.test(arch),
    "architecture records src/mcp/toolSurface.js as the 21-tool SSOT");
  // （TD-168 清扫：toolProfiles.js 禁令由上方 M12-10 四文件循环守卫承载——
  //   覆盖面含本文件且更宽，此处不再重复查 architecture 一遍。）
});

// （M12-10 "the 22 always-registered tools are listed in architecture" 整测随
// §7 目录树的 server.js 注释行退役——不含 playbook 工具、含 workspace_select 等
// 在场断言都锚定那一行。always-registered 工具清单的权威是 src/mcp/toolSurface.js
// 与生成层 docs/surface/mcp-tools.md（docsSurface-3 钉 headings == TOOLS 同名同序）。）

test("M12-10: SKILL documents response-driven progressive disclosure (availableDrilldowns)", () => {
  // 字段名取生成层（工具输出 schema 的投影），不手抄。
  const drilldownFields = new Set();
  for (const tool of TOOLS) {
    for (const field of generatedFieldNames(tool, "Output")) {
      if (/[Dd]rilldown/.test(field)) drilldownFields.add(field);
    }
  }
  assert.ok(drilldownFields.size > 0, "工具输出 schema 没有 availableDrilldowns 字段（守卫空转）");
  const skill = read("SKILL.md");
  for (const field of drilldownFields) {
    assert.ok(skill.includes(field), `SKILL documents ${field} as response-driven progressive disclosure`);
  }
});

// ============================================================
// M12 closeout: documentation-truth + third-party onboarding closeout
// (README → AGENT_ONBOARDING one-worker path → registry validate/list →
// MCP host → read-only canary). Failure → fix the doc, not the test.
// ============================================================

test("README 是新读者入口：当前工具计数 / 快速开始节地图指针 / 链接 AGENT_ONBOARDING.md", () => {
  const readme = read("README.md");
  // 工具计数的期望值是 TOOLS.length（冻结工具面 SSOT），不是手抄数字：README
  // 若写计数就必须等于它。
  const n = TOOLS.length;
  const counts = [...readme.matchAll(/(?<!\d)(\d+)\s+(?:MCP\s+)?tools\b/gi)].map((m) => Number(m[1]));
  assert.ok(counts.length > 0, "README 必须声明当前 MCP 工具计数");
  assert.deepEqual(counts.filter((count) => count !== n), [],
    `README 每一处工具计数都必须等于 TOOLS.length=${n}（实际 ${counts.join("/")}）`);
  // Newcomer entrypoint: prominent AGENT_ONBOARDING.md link + section map.
  assert.ok(/AGENT_ONBOARDING\.md/.test(readme),
    "README 必须链接 AGENT_ONBOARDING.md（新读者入口）");
  // README 快速开始只是 AGENT_ONBOARDING 的节地图，安装与接入的事实由下方
  // onboarding closeout 系列守卫在家里查。这里只查指针：中英两份的每个 § 都要
  // 落到 AGENT_ONBOARDING 真实存在的节。
  const ob = read("AGENT_ONBOARDING.md");
  for (const [file, start, end] of [["README.md", "## Quick start", "## Documentation map"],
    ["README.zh-CN.md", "## 快速开始", "## 文档地图"]]) {
    const text = read(file);
    const quick = text.slice(text.indexOf(start), text.indexOf(end));
    const refs = [...quick.matchAll(/§(\d+[a-z]?)/g)].map((m) => m[1]);
    assert.ok(refs.length > 0, `${file} 快速开始必须给出 AGENT_ONBOARDING 的节地图`);
    for (const ref of refs) {
      assert.ok(new RegExp(`^#{2,3} ${ref}\\. `, "m").test(ob),
        `${file} 快速开始指向 §${ref}，AGENT_ONBOARDING.md 里没有这一节`);
    }
  }
});

test("onboarding closeout: AGENT_ONBOARDING.md 自包含单 worker 安装路径（复制模板/一个 runtime 就够/选择表/registry validate/list）", async () => {
  const ob = read("AGENT_ONBOARDING.md");
  // 命令与 flag 取 HELP_TEXT；注册表新格式块名取 registry.js；凭据 env 名取
  // 车道表 wiring——都不在测试里手抄。
  const { HELP_TEXT } = await import("../../src/cliHelp.js");
  const onboardingLine = HELP_TEXT.split("\n").find((line) => /^\s*wao onboarding\b/.test(line));
  assert.ok(onboardingLine, "HELP_TEXT 缺 wao onboarding 命令行");
  const onboardingFlags = [...new Set([...onboardingLine.matchAll(/--[a-z][\w-]*/g)].map((m) => m[0]))];
  assert.ok(onboardingFlags.includes("--agent"), "HELP_TEXT 的 wao onboarding 缺 --agent");
  const onboardingCommand = "wao onboarding";
  assert.ok(ob.includes(onboardingCommand), `onboarding 必须给出 ${onboardingCommand} 用法`);
  assert.ok(ob.includes("--agent"), "onboarding 必须说明 --agent 选择车道");
  const blockKey = read("src/registry.js").match(/hasOwnProperty\.call\(root, "(\w+)"\)/)?.[1];
  assert.ok(blockKey, "registry.js 未声明新格式的顶层块名（onboarding 格式没有权威源）");
  assert.ok(ob.includes(blockKey), `onboarding 必须说明注册表新格式块 ${blockKey}`);
  assert.ok(!existsSync(join(ROOT, "config", "agents.example.json")),
    "模板文件已删除（config/agents.example.json 不存在）");
  // 凭据 env 名的闭集来自车道表 wiring：每个都必须在选择表里可发现。
  const lanes = JSON.parse(read("config/lanes.json")).lanes ?? [];
  const credentialEnvs = [...new Set(lanes
    .flatMap((lane) => [lane?.wiring?.credentialEnv, lane?.wiring?.tokenEnv])
    .filter((name) => typeof name === "string" && name.length > 0))];
  assert.ok(credentialEnvs.length > 0, "车道表未声明任何凭据 env（守卫空转）");
  for (const envName of credentialEnvs) {
    assert.ok(ob.includes(envName),
      `onboarding 选择表必须覆盖车道表声明的凭据 env：${envName}`);
  }
  // Registry validate/list 子命令名取 HELP_TEXT，展示位置在 §4d 自检步骤。
  const registryCommands = HELP_TEXT.split("\n")
    .map((line) => line.trim())
    .filter((line) => /^registry (?:validate|list)\b/.test(line))
    .map((line) => line.split(/\s+/).slice(0, 2).join(" "));
  assert.ok(registryCommands.length > 0, "HELP_TEXT 缺 registry validate/list");
  const ob4d = ob.slice(ob.indexOf("### 4d."), ob.indexOf("### 4e."));
  for (const command of registryCommands) {
    assert.ok(ob4d.includes(command), `onboarding §4d 必须展示 ${command}`);
  }
});

test("使用手册车道页的 claude-code registry 示例为原生形状（无 provider wrapper）", async () => {
  const lanes = read("docs/usage/lanes.md");
  const start = lanes.indexOf("// ── claude-code");
  const end = lanes.indexOf("// ── zcode");
  assert.ok(start !== -1 && end > start, "docs/usage/lanes.md 必须保留 claude-code 配置示例块");
  // 示例的字段名落在 registry 条目的键闭集里（entryKeysOfBackend 是代码权威）：
  // 解析示例块，键闭集外的键就是文档写了代码不读的字段。
  const block = lanes.slice(start, end).split("\n")
    .filter((line) => !line.trim().startsWith("//")).join("\n");
  const example = JSON.parse(`{${block.trim().replace(/,$/, "")}}`);
  const entries = Object.entries(example);
  assert.equal(entries.length, 1, "claude-code 示例块应恰含一条注册表条目");
  const [agentId, entry] = entries[0];
  const { KNOWN_BACKENDS, entryKeysOfBackend } = await import("../../src/registry.js");
  assert.ok(KNOWN_BACKENDS.includes(entry.backend),
    `claude-code 示例的 backend ${entry.backend} 不在 KNOWN_BACKENDS 闭集`);
  const allowed = new Set(entryKeysOfBackend(entry.backend) ?? []);
  assert.ok(allowed.size > 0, `registry 没有 ${entry.backend} 的条目键闭集`);
  const outside = Object.keys(entry).filter((key) => !allowed.has(key));
  assert.deepEqual(outside, [],
    `${agentId} 示例字段 ${outside.join("/")} 在 ${entry.backend} 的 registry 键闭集外（provider wrapper / seatRole 等都不读）`);
});


test("team-roles.md 的 worker 角色表与角色库一一对应，职责只指向合同文件（决定 0090）", () => {
  const roles = read("docs/team-roles.md");
  const stems = readdirSync(join(ROOT, "config", "roles"))
    .filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort();
  assert.ok(stems.length > 0, "角色库为空");
  const rowIds = [...roles.matchAll(/^\| `([a-z-]+)` \|/gm)].map((m) => m[1]).sort();
  assert.deepEqual(rowIds, stems, "worker 角色表的行必须与 config/roles/*.md 一一对应");
  for (const stem of stems) {
    assert.ok(roles.includes(`\`config/roles/${stem}.md\``), `team-roles.md 的 ${stem} 行缺合同指针`);
  }
});

test("SKILL.md 与 team-roles.md 不写车道名：车道怎么用只写在车道画像（决定 0090）", () => {
  const laneIds = JSON.parse(read("config/lanes.json")).lanes.map((l) => l.id);
  assert.ok(laneIds.length > 0, "车道表为空");
  for (const file of ["SKILL.md", "docs/team-roles.md"]) {
    const text = read(file);
    for (const id of laneIds) {
      const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      assert.ok(!new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`).test(text),
        `${file} 出现车道名 ${id}：车道的用途与限制写在 config/lane-traits.json（lead_preflight / wao lanes），这里只写角色与原则`);
    }
  }
});

// ============================================================
// Third-party onboarding helper docs.
// The approved contract forbids a new durable onboarding document, so the
// authority lives in the EXISTING AGENT_ONBOARDING.md (§9). These guards bind
// that section to the implemented contract: the MCP-native acceptance chain,
// PASS criterion, dispatch≠PASS, CLI canary as diagnostic-only, the four
// diagnosis branches, and the transport/window-expiry ≠ worker-stopped
// distinction. They also anti-regress: docs/onboarding.md must NOT exist, and
// no live doc may dangle a pointer at it. Failure → fix the doc, not the test.
// ============================================================

test("onboarding docs: no durable docs/onboarding.md (contract forbids it) and no dangling pointers", () => {
  // Anti-regression: the contract forbids a new durable onboarding document.
  assert.ok(!existsSync(join(ROOT, "docs", "onboarding.md")),
    "docs/onboarding.md must not exist (authority lives in AGENT_ONBOARDING.md §9)");
  // No live doc may dangle a pointer at the removed file.
  for (const [f, text] of [["AGENT_ONBOARDING.md", read("AGENT_ONBOARDING.md")], ["docs/usage.md", readManual()]]) {
    assert.ok(!text.includes("docs/onboarding.md"),
      `${f} must not reference the removed docs/onboarding.md (dangling pointer)`);
  }
});

test("onboarding docs: AGENT_ONBOARDING.md documents the wao onboarding command + host-neutral snippet summary", async () => {
  const ob = read("AGENT_ONBOARDING.md");
  // 命令与 flag 取 HELP_TEXT；片段键取 hostDescriptors 的 configShape；Node shim
  // 路径取 package.json 的 cli script。
  const { HELP_TEXT } = await import("../../src/cliHelp.js");
  const onboardingLine = HELP_TEXT.split("\n").find((line) => /^\s*wao onboarding\b/.test(line));
  assert.ok(onboardingLine, "HELP_TEXT 缺 wao onboarding 命令行");
  const onboardingCommand = onboardingLine.trim().split(/\s+/).slice(0, 2).join(" ");
  assert.ok(ob.includes(onboardingCommand),
    `AGENT_ONBOARDING.md must document the \`${onboardingCommand}\` command`);
  const declaredFlags = new Set([...onboardingLine.matchAll(/--[a-z][\w-]*/g)].map((m) => m[0]));
  for (const line of ob.split("\n").filter((text) => text.includes(onboardingCommand))) {
    for (const flag of line.matchAll(/--[a-z][\w-]*/g)) {
      assert.ok(declaredFlags.has(flag[0]),
        `onboarding 文档写了 HELP_TEXT 未声明的 flag：${flag[0]}`);
    }
  }
  const snippetKey = read("src/hostAdapters/hostDescriptors.js")
    .match(/configShape: "(mcpServers)"/)?.[1];
  assert.ok(snippetKey, "hostDescriptors 未声明 mcpServers 形态键");
  const pkg = JSON.parse(read("package.json"));
  const nodeShim = (pkg.scripts?.cli ?? "").split(/\s+/).find((token) => /wao-node\.cjs$/.test(token));
  assert.ok(nodeShim, "package.json 的 cli script 未给出 Node v22 shim 路径");
  const normalizedShim = nodeShim.replace(/\\/g, "/");
  assert.ok(ob.includes(snippetKey) && ob.includes(normalizedShim),
    `AGENT_ONBOARDING.md must reference the host-neutral MCP stdio snippet (${snippetKey}.wao via ${normalizedShim})`);
});

test("onboarding docs: formal acceptance chain 的三步与 buildAcceptance、工具面一致", async () => {
  // 链路步骤名取代码投影 buildAcceptance().chain，并核它在冻结工具面上。
  const { buildAcceptance } = await import("../../src/application/onboarding.js");
  const chain = buildAcceptance().chain.map((link) => link.step);
  assert.ok(chain.length > 0, "buildAcceptance 的 acceptance chain 为空（守卫空转）");
  const ob = read("AGENT_ONBOARDING.md");
  for (const step of chain) {
    assert.ok(TOOLS.includes(step), `acceptance chain 步骤 ${step} 不在冻结工具面`);
    assert.ok(ob.includes(step), `AGENT_ONBOARDING.md must name the acceptance chain step ${step}`);
  }
});

// Fresh Host acceptance contract: the wao onboarding result emits a bounded,
// host-neutral, advisory `acceptance` projection (shared by JSON and human
// output) naming the three MCP steps, the PASS facts, and the four closed
// recovery branches. This guard CAUSALLY LOCKS the doc to the implementation
// SSOT (buildAcceptance) — not generic keywords — so the doc and code cannot
// drift apart: it derives the four branch keys from buildAcceptance, pins them
// as a closed set, asserts the doc names each, and locks the critical linked
// semantics (host-not-invoked ⇒ not a WAO run; transport-unknown ⇒ unknown +
// runs_list/point-in-time inspection + NO blind redispatch; provider/runtime ⇒
// post-run only). Failure → fix the doc, not the test.
test("onboarding docs: AGENT_ONBOARDING.md causally locks the four host-neutral acceptance branches + transport-unknown no-blind-redispatch to buildAcceptance", async () => {
  const { buildAcceptance } = await import("../../src/application/onboarding.js");
  const a = buildAcceptance();
  const ob = read("AGENT_ONBOARDING.md");

  // The projection is documented as advisory + host-neutral.
  assert.ok(/acceptance/i.test(ob), "AGENT_ONBOARDING.md must mention the bounded acceptance projection");
  assert.ok(/advisory|建议性/i.test(ob), "the acceptance projection must be stated advisory");
  assert.ok(/host-neutral|host neutral|Host-neutral|Host 中立/i.test(ob),
    "the acceptance projection must be stated host-neutral");

  // Causal lock #1 — the four branch keys are a CLOSED SET sourced from
  // buildAcceptance (the SSOT). If the implementation changes the set, this
  // deepEqual fails; the closed set is part of the contract, not free prose.
  const branchKeys = a.branches.map((b) => b.key);
  assert.deepEqual(branchKeys,
    ["host-not-invoked", "transport-unknown", "workspace/preflight", "provider/runtime"],
    "buildAcceptance must expose exactly the four closed recovery branches");

  // Causal lock #2 — the doc must name every branch the implementation exposes.
  for (const key of branchKeys) {
    assert.ok(ob.includes(key),
      `AGENT_ONBOARDING.md must name the acceptance recovery branch ${key} (bound to buildAcceptance)`);
  }

  // Causal lock #3 — critical SEMANTICS (not keywords). Each branch's meaning
  // is locked so the doc cannot silently drop the safety-critical facts.

  // host-not-invoked: a Host cancellation proven before invocation is NOT a
  // WAO run (WAO never received the dispatch).
  assert.ok(/不是一次 WAO run|not a WAO run|did not receive/i.test(ob),
    "host-not-invoked must state a proven-before-invocation cancellation is not a WAO run");

  // transport-unknown: the outcome is UNKNOWN (not proof a worker did not
  // start), redispatch is gated on prior runs_list/point-in-time inspection,
  // and there is NO blind/automatic redispatch. All three linked facts required.
  assert.ok(/unknown/i.test(ob),
    "transport-unknown outcome must be stated as unknown, not proof");
  assert.ok(/runs_list|point-in-time/i.test(ob),
    "transport-unknown recovery must direct to runs_list / point-in-time inspection before any retry");
  assert.ok(/无自动重试|不盲目重新派发|no blind redispatch|no automatic retry/i.test(ob),
    "transport-unknown must forbid blind/automatic redispatch (unknown ⇒ no blind redispatch)");

  // provider/runtime: a POST-RUN branch only — diagnosed after a runId-bound
  // WAO run exists (never before dispatch).
  assert.ok(/post-run|runId 绑定|only after/i.test(ob),
    "provider/runtime must be a post-run branch (only after a runId-bound run exists)");
});

test("onboarding docs: two readiness paths (strict reliability OR manual endorsement), no fabrication, bounded write set", () => {
  const ob = read("AGENT_ONBOARDING.md");
  const pkg = JSON.parse(read("package.json"));
  const defaults = JSON.parse(read("config/default.json"));
  const onboardingSource = read("src/application/onboarding.js");
  // Path A：strict reliability 的 npm script 名取 package.json 里跑那个脚本的条目。
  const reliabilityScript = Object.entries(pkg.scripts ?? {})
    .find(([, command]) => command.includes("scripts/run-reliability.mjs"))?.[0];
  assert.ok(reliabilityScript, "package.json 没有跑 scripts/run-reliability.mjs 的 script");
  assert.ok(ob.includes(`npm run ${reliabilityScript}`),
    `AGENT_ONBOARDING.md must point at the strict reliability path (npm run ${reliabilityScript})`);
  // Path B：manual endorsement 的字段名取 onboarding 代码。
  const endorsementField = onboardingSource.match(/(manualOverride)\s*:/)?.[1];
  assert.ok(endorsementField, "onboarding 代码未写 manualOverride 信号");
  assert.ok(ob.includes(endorsementField),
    `AGENT_ONBOARDING.md must document the manual endorsement path (${endorsementField})`);
  // 读写面：默认 registry / runDir 取 config/default.json，台账文件名取代码。
  const summaryFile = onboardingSource.match(/(reliability-summary\.json)/)?.[1];
  assert.ok(summaryFile, "onboarding 代码未写 reliability-summary 文件名");
  const summaryPath = `${defaults.runDir}/${summaryFile}`;
  assert.ok(ob.includes(defaults.registry),
    `AGENT_ONBOARDING.md must name the default registry ${defaults.registry}`);
  assert.ok(ob.includes(summaryPath),
    `AGENT_ONBOARDING.md must name the readiness ledger ${summaryPath}`);
  assert.ok(existsSync(join(ROOT, "config", "lanes.json")), "车道表 config/lanes.json 不存在");
  assert.ok(ob.includes("config/lanes.json"),
    "AGENT_ONBOARDING.md must name the tracked lane table config/lanes.json");
});

test("使用手册安装页指向既有 onboarding 权威 AGENT_ONBOARDING.md", () => {
  // SSOT: 使用手册只携带指向既有 onboarding 权威的指针。
  const install = read("docs/usage/install.md");
  assert.ok(/wao onboarding/.test(install), "docs/usage/install.md must mention the wao onboarding command");
  assert.ok(/AGENT_ONBOARDING\.md/.test(install),
    "docs/usage/install.md must point at AGENT_ONBOARDING.md (the existing onboarding authority), not a new doc");
});

// ============================================================
// ADR 0021 (2026-08-16): MCP 工具面字节稳定性分层。
// 关系型守卫（TD-120 模式，句子钉守卫已随 TD-406 b200 退役）：
// troubleshooting 的 delivery 失败模式 runbook 表与代码闭集 SSOT 双向对账——
// 成员值一律 import，不硬编码（除显式注释的冻结 allowlist）。
// ============================================================

// 冻结 allowlist：runbook 切片内反引号包裹且含下划线、但不属于五个 import 闭集的
// token。按 A-5 规格"以实际用到的为准增删"，逐成员理由如下：
//   - run_delivery / run_delivery_review / run_delivery_decide /
//     run_delivery_repackage / run_delivery_reverify / run_diagnose：
//     MCP 工具名（toolSurface.js TOOLS SSOT 成员，非枚举闭集值）。
//   - run.delivery_failed：transcript 事件名（TRANSCRIPT_EVENT_REGISTRY 成员，
//     非枚举闭集值）——errorClass 说明句引用其载荷来源事件。
//   - disallowed_path：PACKAGING_FAILURE_CODES 成员（deliveryFailureCodes.js）。
//   - command_failed / command_timeout / execution_error / setup_failed /
//     setup_timeout / setup_environment_error：ELIGIBLE_REVERIFY_FAILURE_CODES
//     （runDeliveryReverify.js）——reverify 资格闭集，与 REVERIFY_REASONS 分属
//     两个 SSOT，本守卫只 import 后者，故前者成员落在 allowlist。
//   - artifact_mutated / artifact_mismatch：内容完整性失败码，表中以"不具资格"
//     否定式出现（REVERIFY_FAILURE_CODES / deliveryFailureCodes.js）。
// 规格草稿列过但按实际切片删去的（含注释）：deliveryAvailable /
// deliveryRequested / deliveryFailure / candidateInventory / candidateKind /
// waitMs / fileIndex / nextCursor / `runs delivery --wait-ms` 与 `run.error`
// 均不含下划线，反向过滤器永不命中。
export const TS_RUNBOOK_ALLOWLIST = Object.freeze([
  "run_delivery",
  "run_delivery_review",
  "run_delivery_decide",
  "run_delivery_repackage",
  "run_delivery_reverify",
  "run_diagnose",
  "run.delivery_failed",
  "disallowed_path",
  "command_failed",
  "command_timeout",
  "execution_error",
  "setup_failed",
  "setup_timeout",
  "setup_environment_error",
  "artifact_mutated",
  "artifact_mismatch",
]);

test("ADR 0021 关系型守卫: troubleshooting delivery runbook 闭集值与代码 SSOT 一致（前向覆盖 + 反向对账）", async () => {
  const { DELIVERY_READINESS_STATES, SAFE_ISOLATION_VIOLATION_CODES } =
    await import("../../src/application/runDelivery.js");
  const { RECOVERY_CANDIDATE_KINDS, REVERIFY_REASONS } =
    await import("../../src/transcript.js");
  const { DELIVERY_ERROR_CLASSES } = await import("../../src/deliveryErrorClass.js");
  const ts = read("docs/troubleshooting.md");
  const heading = "## delivery 失败模式 → 正确工具（闭集查表）";
  const start = ts.indexOf(heading);
  assert.ok(start !== -1, "docs/troubleshooting.md 缺 delivery 失败模式 runbook 节");
  // 切片 = 标题行至下一个 ## 标题行之前。
  const rest = ts.slice(start + heading.length);
  const next = rest.indexOf("\n## ");
  const slice = next === -1 ? rest : rest.slice(0, next);

  const closedSets = [
    ...DELIVERY_READINESS_STATES,
    ...SAFE_ISOLATION_VIOLATION_CODES,
    ...RECOVERY_CANDIDATE_KINDS,
    ...REVERIFY_REASONS,
    ...DELIVERY_ERROR_CLASSES,
  ];
  // 前向：五个闭集的每个成员都在切片中出现（doc 覆盖 SSOT 全集）。
  for (const member of closedSets) {
    assert.ok(slice.includes(member),
      `troubleshooting runbook 缺闭集成员 ${member}（应覆盖代码 SSOT 全集）`);
  }
  // 反向：切片内所有反引号包裹且含下划线的 token ∈ 五闭集并集 ∪ 冻结 allowlist。
  const allowed = new Set([...closedSets, ...TS_RUNBOOK_ALLOWLIST]);
  const tokens = [...slice.matchAll(/`([^`\n]+)`/g)]
    .map((m) => m[1])
    .filter((t) => t.includes("_"));
  assert.ok(tokens.length > 0, "runbook 切片反引号 token 提取异常（空集）");
  for (const token of tokens) {
    assert.ok(allowed.has(token),
      `troubleshooting runbook 出现未对账 token \`${token}\`（不在四闭集 ∪ 冻结 allowlist）`);
  }
});

test("R5 onboarding surface anchors: install.ps1 path + hostExamples authority + mcp bind entry", async () => {
  const ob = read("AGENT_ONBOARDING.md");
  // install.ps1 一条命令路径：文件必须真实存在（指针），文档点名它。
  assert.ok(existsSync(join(ROOT, "install.ps1")), "install.ps1 不存在（onboarding 的一条命令路径失效）");
  assert.ok(ob.includes("install.ps1"), "onboarding 必须登记 install.ps1 一条命令路径");
  // host 一行注册示例的权威是 hostDescriptors：从描述器的 example(argv) 构造结果
  // 取一行命令的前缀，逐条核文档记载的是同一形状（不手抄示例文本）。
  const { HOST_DESCRIPTORS } = await import("../../src/hostAdapters/hostDescriptors.js");
  const sentinel = "<<ARGV>>";
  const oneLinePrefixes = HOST_DESCRIPTORS
    .filter((descriptor) => typeof descriptor.example === "function")
    .map((descriptor) => descriptor.example(sentinel))
    .filter((text) => typeof text === "string" && text.includes(sentinel))
    .map((text) => text.slice(0, text.indexOf(sentinel)).trimEnd());
  assert.ok(oneLinePrefixes.length > 0,
    "hostDescriptors 没有可构造的 `<宿主> mcp add wao` 一行注册示例");
  const hostPage = read("docs/usage/host.md");
  for (const prefix of oneLinePrefixes) {
    assert.ok(hostPage.includes(prefix),
      `docs/usage/host.md 的一行注册示例必须与 hostDescriptors 一致（缺 ${prefix}）`);
  }
  // 正式注册命令取 HELP_TEXT 的 mcp bind 行（onboarding §4e 只留正确入口）。
  const { HELP_TEXT } = await import("../../src/cliHelp.js");
  const bindLine = HELP_TEXT.split("\n").find((line) => /^\s*mcp bind\b/.test(line));
  assert.ok(bindLine, "HELP_TEXT 缺 mcp bind 命令行");
  const bindCommand = bindLine.trim().split(/\s+/).slice(0, 3).join(" ");
  const ob4e = ob.slice(ob.indexOf("### 4e."), ob.indexOf("### 4f."));
  assert.ok(ob4e.length > 0, "onboarding 缺 §4e 节");
  assert.ok(ob4e.includes(bindCommand),
    `onboarding §4e 的注册命令块必须用 ${bindCommand}`);
});

// ============================================================
// R9 / ADR 0023（2026-08-17）：三席会审产品化的关系型守卫。
// 纪律（TD-120）：skip 码一律 import waoStage SSOT 做前向+反向对账，禁值指纹；
// SKILL/team-roles/AGENT_ONBOARDING 的新表述锚 + 决策 0023 的 supersedes 与
// 四码对账。失败 → 修文档（不是修测试）。
// ============================================================

// usage.md panel 节反问对账的冻结 allowlist：反引号包裹且含下划线、但不属于
// PANEL_SKIP_REASONS 闭集的 token。逐成员理由：
//   - PANEL_SKIP_REASONS：SSOT 数组名（usage 指向它，不复制成员语义）。
//   - run_delivery_decide：MCP 工具名（红线句复述，toolSurface SSOT 成员）。
//   - panelAdvisory：wao stage 成功输出的加性 JSON 字段名。
//   - panel_readiness：doctor 条件 INFO 检查名。
//   - login_based：readyState 六态闭集成员（application/onboarding.js 引擎域）。
//   - key_only_*：readyState TD-258 两态族的通配写法（0065 分级句如实展示面）。
export const USAGE_PANEL_ALLOWLIST = Object.freeze([
  "PANEL_SKIP_REASONS",
  "run_delivery_decide",
  "panelAdvisory",
  "panel_readiness",
  "login_based",
  "key_only_*",
]);

test("ADR 0023 关系型守卫: 使用手册 consult 页 panel 节 skip 码与 waoStage SSOT 一致（前向覆盖 + 反向对账）", async () => {
  const { PANEL_SKIP_REASONS } = await import("../../src/waoStage.js");
  const consult = read("docs/usage/consult.md");
  const heading = "## 三席会审记录：`wao stage` panel 字段（决策 0023，advisory 非门禁）";
  const start = consult.indexOf(heading);
  assert.ok(start !== -1, "docs/usage/consult.md 缺 wao stage panel 节（ADR 0023）");
  const rest = consult.slice(start + heading.length);
  const next = rest.indexOf("\n## ");
  const slice = next === -1 ? rest : rest.slice(0, next);
  // 前向：闭集每个成员都在节内（doc 覆盖 SSOT 全集）。
  for (const code of PANEL_SKIP_REASONS) {
    assert.ok(slice.includes(code),
      `docs/usage/consult.md panel 节缺闭集成员 ${code}（应覆盖 waoStage SSOT 全集）`);
  }
  // 反向：节内所有反引号包裹且含下划线的 token ∈ 闭集 ∪ 冻结 allowlist。
  const allowed = new Set([...PANEL_SKIP_REASONS, ...USAGE_PANEL_ALLOWLIST]);
  const tokens = [...slice.matchAll(/`([^`\n]+)`/g)]
    .map((m) => m[1])
    .filter((t) => t.includes("_"));
  assert.ok(tokens.length > 0, "panel 节反引号 token 提取异常（空集）");
  for (const token of tokens) {
    assert.ok(allowed.has(token),
      `docs/usage/consult.md panel 节出现未对账 token \`${token}\`（不在 PANEL_SKIP_REASONS ∪ 冻结 allowlist）`);
  }
});

test("ADR 0023: 决策 0023 在场 + 四码/两阶段/supersedes 与代码 SSOT 对账", async () => {
  const { PANEL_SKIP_REASONS, PANEL_STAGES } = await import("../../src/waoStage.js");
  // map.md 索引行是决策档的投影：编号与标题从决策档文件名派生（指针核对）。
  const decisionFiles = readdirSync(join(ROOT, ".wao/decisions")).filter((name) => /^0023-.*\.md$/.test(name));
  assert.equal(decisionFiles.length, 1, `决策 0023 档应恰有一个（实际 ${JSON.stringify(decisionFiles)}）`);
  const decisionFile = decisionFiles[0];
  const decisionId = decisionFile.slice(0, 4);
  const decisionTitle = decisionFile.slice(5, -3);
  assert.ok(read(".wao/decisions/map.md").includes(`${decisionId} | ${decisionTitle}`),
    `decisions/map.md 缺 ${decisionId} 索引行（须与决策档文件名一致）`);
  const decision = read(`.wao/decisions/${decisionFile}`);
  // 头部显式 supersede 0019（导航事实；被取代条款的原文句钉已退役）。
  assert.ok(/supersedes 0019/.test(decision), "0023 必须显式声明 supersedes 0019");
  // 关系型（TD-120）：四码从 waoStage SSOT import 对账，不硬编码。
  for (const code of PANEL_SKIP_REASONS) {
    assert.ok(decision.includes(code), `0023 缺 skip 闭集成员 ${code}（与 SSOT 对账）`);
  }
  for (const n of PANEL_STAGES) {
    assert.ok(decision.includes(`stage ${n}`), `0023 必须点名 stage ${n}（两节点限定）`);
  }
  // R9-C C-4：双向对账——0023 声明 supersedes 0019 ⟺ 0019 头部声明 superseded-by
  // 0023（反向指针是导航事实；历史决策正文不改写，status: accepted 保留）。
  const d0019 = read(".wao/decisions/0019-advisory-panel-review-convention.md");
  assert.ok(new RegExp(`^superseded-by: ${decisionId}`, "m").test(d0019),
    "0019 头部必须有 superseded-by: 0023 反向指针（与 0023 的 supersedes 声明双向对账）");
  assert.ok(/^status: accepted$/m.test(d0019),
    "0019 的 status: accepted 保留（supersede 指针不改写历史决策状态）");
});

// ---------------------------------------------------------------------------
// R10-A（Owner 2026-08-17）：per-dispatch 模型覆盖（--model / run_dispatch
// `model`）的文档权威锚。usage.md 是人读权威、docs/surface/mcp-tools.md 是
// 生成层、src/cliHelp.js RUN_USAGE_TEXT 是 CLI 用法页——三处必须同步携带
// （缺一处即"代码有、文档漂"，正是本文件存在的意义）。
// ---------------------------------------------------------------------------

/** 派发页按行切节：只认围栏外、行首的 `## ` 标题；围栏判定用手册解析器同一对函数。 */
function dispatchRows() {
  let fence = null;
  return read("docs/usage/dispatch.md").split("\n").map((line) => {
    const marker = fenceMarkerOf(line);
    const inFence = fence !== null;
    if (fence === null) {
      if (marker) fence = marker.chars;
    } else if (isPureFenceCloser(marker, fence)) {
      fence = null;
    }
    return { line, prose: !inFence && !marker };
  });
}

function sectionRows(headingPrefix) {
  const rows = dispatchRows();
  const starts = rows.map((r, i) => (r.prose && r.line.startsWith(`## ${headingPrefix}`) ? i : -1)).filter((i) => i !== -1);
  assert.equal(starts.length, 1, `docs/usage/dispatch.md 须有唯一的「${headingPrefix}」节`);
  let end = starts[0] + 1;
  while (end < rows.length && !(rows[end].prose && rows[end].line.startsWith("## "))) end++;
  return rows.slice(starts[0], end);
}

/** 派发页某个 `## ` 节（按标题前缀，唯一）到下一个围栏外 `## ` 之前的正文。 */
function dispatchSection(headingPrefix) {
  return sectionRows(headingPrefix).map((r) => r.line).join("\n");
}

/** 场景 5 里的 retry 继承段：围栏外行首 "**retry 继承什么**" 到围栏外行首 "resume 的两种姿态"。 */
function retryInheritBlock() {
  const rows = sectionRows("场景 5：重试 / 恢复");
  const a = rows.findIndex((r) => r.prose && r.line.startsWith("**retry 继承什么**"));
  const b = rows.findIndex((r) => r.prose && r.line.startsWith("resume 的两种姿态"));
  assert.ok(a !== -1 && b > a, "派发页场景 5 须有「retry 继承什么」段，且在 resume 姿态之前");
  return rows.slice(a, b).map((r) => r.line).join("\n");
}

/** 一段文字是否指回派发页：路径整词、同目录相对链接（手册页内），或 `wao manual dispatch`。 */
function pointsToDispatchPage(rel, para) {
  return /(?<![\w./-])(?:\.\.\/)?(?:docs\/)?usage\/dispatch\.md(?![\w.])/.test(para)
    || (rel.startsWith("docs/usage/") && /\]\((?:\.\/)?dispatch\.md(?:#[^)]*)?\)/.test(para))
    || /wao manual dispatch(?![\w.-])/.test(para);
}

/** 闭集码在文本里按整词出现（不要求反引号）。 */
function mentionsCode(text, code) {
  return new RegExp(`(?<![A-Za-z0-9_])${code}(?![A-Za-z0-9_])`).test(text);
}

test("R10-A: 派发页场景 1b 记录 --model 用法、合成语义、两道硬互斥与 MCP 面", async () => {
  const s = dispatchSection("场景 1b：单次派发换模型");
  const { RUN_USAGE_TEXT } = await import("../../src/cliHelp.js");
  // --model flag 取 CLI 用法页；MCP 参数名取生成层（run_dispatch 输入 schema）。
  assert.match(RUN_USAGE_TEXT, /--model\b/, "RUN_USAGE_TEXT 缺 --model flag");
  assert.ok(s.includes("--model"), "场景 1b 须记录 --model");
  const dispatchInput = generatedFieldNames("run_dispatch", "Input");
  const modelField = dispatchInput.find((name) => name === "model");
  assert.ok(modelField, "run_dispatch 输入 schema 缺 model");
  assert.ok(s.includes(`"${modelField}"`), `须记录 MCP run_dispatch 的 ${modelField} 参数`);
  // 互斥闭集码从代码取（认证互斥在 runManager，复用互斥在 runDispatch）。
  const source = `${read("src/application/runDispatch.js")}\n${read("src/runManager.js")}`;
  const conflictCodes = [...new Set(
    [...source.matchAll(/[a-z]+_override_(?:certified|reuse)_conflict/g)].map((m) => m[0]))];
  assert.ok(conflictCodes.length > 0, "代码里找不到 model/reasoning 覆盖互斥码");
  for (const code of conflictCodes) {
    assert.ok(s.includes(code), `场景 1b 须记录互斥闭集码 ${code}`);
  }
  // 决定 0133：带交付的派发不撞复用互斥，覆盖只让自动续谱根不开。原因码取代码闭集。
  const { CONTINUABLE_OFF_REASONS: off } = await import("../../src/application/runDispatch.js");
  assert.ok(off.includes("override"), "CONTINUABLE_OFF_REASONS 缺 override 成员");
  assert.ok(s.includes("continuableOff"), "场景 1b 须记录 continuableOff 回显字段");
});
test("R10-A: 生成层事件清单的 run.started 行携带 modelOverride 字段", async () => {
  // 事件说明的真值源是 src/transcriptEvents.js 登记表；生成层清单
  // docs/surface/transcript-events.md 是它的人读投影（字节新鲜度由
  // docsSurface-1 守卫）。字段名从登记表的 run.started 描述取。
  const { TRANSCRIPT_EVENT_REGISTRY } = await import("../../src/transcriptEvents.js");
  const entry = TRANSCRIPT_EVENT_REGISTRY.find((item) => item.type === "run.started");
  assert.ok(entry, "登记表缺 run.started");
  const overrideFields = [...new Set([...entry.description.matchAll(/`(\w+Override)`/g)].map((m) => m[1]))];
  assert.ok(overrideFields.length > 0, "run.started 的登记描述缺覆盖字段");
  const events = readFileSync(join(ROOT, "docs", "surface", "transcript-events.md"), "utf8");
  const row = events.split(/\r?\n/).find((l) => l.startsWith("| `run.started`"));
  assert.ok(row, "transcript-events.md 的 run.started 行存在");
  for (const field of overrideFields) {
    assert.ok(row.includes(field),
      `run.started 行必须提到登记表字段 ${field}（一次性覆盖 vs 改注册表可审计区分）`);
  }
});

test("R10-A: RUN_USAGE_TEXT 用法页携带 --model（CLI 面；生成层字节由 docsSurface-1 守卫）", async () => {
  const { RUN_USAGE_TEXT } = await import("../../src/cliHelp.js");
  assert.match(RUN_USAGE_TEXT, /--model ID/, "用法页 flag 行");
  assert.match(RUN_USAGE_TEXT, /mutually exclusive with --require-certified/, "认证互斥");
  assert.match(RUN_USAGE_TEXT, /provider-session reuse/, "复用互斥");
  assert.match(RUN_USAGE_TEXT, /effective model/, "回显失败模式说明");
  // 生成层 run_dispatch input 表的 "| model | string | no |" 行内容钉与
  // docsSurface-1 字节钉重复，已删（TD-168 清扫）。
});

// ── R11-2（决策 0024）：onboarding 矩阵双源展示契约——决策链 + 文档锚 ─────────
// 0024 部分取代 0022(6)（模板行生 → 输入行生 + 来源标记）；0022 头部反向指针
// （superseded-by，0019:4 先例——导航事实：历史正文不改写、status 保留）。
// 关系型锚（TD-120）：帽值从代码 SSOT（onboarding.js MAX_CANDIDATES）import
// 对账，不硬编码漂移数字；契约成员（尾标/drift/尾句扩词）是展示层既有字面量。

test("R11-2 0024: 决策 0024 在场（status accepted）+ map.md 索引行 + 显式 supersedes 0022 条款 (6)", () => {
  assert.ok(read(".wao/decisions/map.md").includes("0024 | onboarding 矩阵双源展示契约"),
    "decisions/map.md 缺 0024 索引行");
  const decision = read(".wao/decisions/0024-onboarding-矩阵双源展示契约.md");
  assert.ok(/^status: accepted$/m.test(decision), "0024 状态必须是 accepted");
  assert.ok(decision.includes("supersedes 0022 的条款 (6)"), "0024 必须显式声明 supersedes 0022 条款 (6)");
  assert.ok(decision.includes("标签从输入行生"), "0024 必须点名被取代条款的新语义");
  assert.ok(decision.includes("禁止硬编码角色名的精神不变"), "0024 必须保留 0022(6) 精神");
  for (const member of ["·模板候选", "·drift", "--apply 仅适用模板候选行", "config/agents.example.json"]) {
    assert.ok(decision.includes(member), `0024 缺契约成员 ${member}`);
  }
});

test("R11-2 0024: 0022 头部 superseded-by 反向指针 + status 保留 + 正文条款 (6) 原文不动（0019:4 先例）", () => {
  const d0022 = read(".wao/decisions/0022-onboarding-角色矩阵展示契约-owner-两轮反馈定稿.md");
  assert.ok(/^superseded-by: 0024（条款 6）$/m.test(d0022),
    "0022 头部必须有 superseded-by: 0024（条款 6）反向指针");
  assert.ok(/^status: accepted$/m.test(d0022),
    "0022 的 status: accepted 保留（supersede 指针不改写历史决策状态）");
  assert.ok(d0022.includes("(6) 所有标签从入库模板行生"),
    "0022 正文条款 (6) 原文保留（历史正文不改写，导航事实只在头部）");
});

test("R11-2 0024: 矩阵帽与代码 SSOT 对账（TD-120 关系型，不硬编码漂移数字）", async () => {
  const { MAX_CANDIDATES: cap } = await import("../../src/application/onboarding.js");
  const decision = read(".wao/decisions/0024-onboarding-矩阵双源展示契约.md");
  assert.ok(decision.includes(`MAX_CANDIDATES（${cap}）`),
    `0024 的帽值必须与代码 SSOT MAX_CANDIDATES（${cap}）对账`);
  for (const field of ["configuredCount", "templateCandidateCount", "templateOmitted", "privateOmitted"]) {
    assert.ok(decision.includes(field), `0024 缺有界事实字段 ${field}`);
  }
});



// =====================================================================
// R11-1（Owner 2026-08-17）：per-dispatch reasoning effort 覆盖（--reasoning /
// run_dispatch `reasoning`）。docs 锚：闭集值域（与 registry.js 运行时常量绑定，
// 零漂移）、双互斥闭集码、contract_check 忽略注记、MCP 参数、CLI 用法页、
// 生成层表面。
// =====================================================================

test("R11-1: 派发页场景 1c 记录 --reasoning 闭集值域，与 runtime SSOT 同源（零漂移）", async () => {
  const s = dispatchSection("场景 1c：单次派发换推理力度");
  const { REASONING_EFFORTS } = await import("../../src/registry.js");
  const setLine = s.match(/`(minimal(?:\s*\/\s*[a-z]+)+)`/);
  assert.ok(setLine, "场景 1c 须以斜杠分隔形式记录六值闭集");
  assert.deepEqual(setLine[1].split("/").map((v) => v.trim()), [...REASONING_EFFORTS],
    "场景 1c 的力度闭集须与 registry.js 的 REASONING_EFFORTS 逐项一致（多列、漏列都红）");
  assert.match(s, /只替换 `\.effort`/, "须说明只替换 reasoning.effort");
  assert.match(s, /REASONING_EFFORTS/, "须指出闭集 SSOT 的家（registry.js）");
});
test("R11-1: RUN_USAGE_TEXT 用法页携带 --reasoning（CLI 面；生成层字节由 docsSurface-1 守卫）", async () => {
  const { RUN_USAGE_TEXT } = await import("../../src/cliHelp.js");
  assert.match(RUN_USAGE_TEXT, /--reasoning EFFORT/, "用法页 flag 行");
  assert.match(RUN_USAGE_TEXT, /minimal\/low\/medium\/high\/xhigh\/max/, "闭集值域说明");
  assert.match(RUN_USAGE_TEXT, /mutually exclusive with\s+--require-certified/, "认证互斥");
  assert.match(RUN_USAGE_TEXT, /provider-session reuse agents/, "复用互斥");
  assert.match(RUN_USAGE_TEXT, /only on run and retry;/, "仅 run 与 retry 面（retry 自 R12 起接受两 flag）");
  assert.doesNotMatch(RUN_USAGE_TEXT, /daemon/, "退役入口不得留在旗标边界说明");
  assert.match(RUN_USAGE_TEXT, /effective reasoning/, "回显失败模式说明（advisory）");
  // 生成层 run_dispatch input 表的 "| reasoning | string | no | enum: minimal"
  // 行内容钉与 docsSurface-1 字节钉重复，已删（TD-168 清扫）。
});

// ---------------------------------------------------------------------------
// R12（Owner 2026-08-18）：retry 继承 per-dispatch 覆盖。文档锚：usage.md 场景 5
// retry 节（继承语义 + 替换 flag + 坏值拒绝 + 无覆盖重试指 run）与 HELP_TEXT
// retry 命令行（[--model ID] [--reasoning EFFORT]，生成层 docs/surface/cli.md
// 同步）——代码有、文档漂正是本文件存在的意义。
// ---------------------------------------------------------------------------

test("R12: 派发页 retry 继承段的覆盖字段与坏值闭集码来自代码", async () => {
  const section = retryInheritBlock();
  // 继承来源字段名取登记表 run.started 描述；坏值闭集码从代码取。
  const { TRANSCRIPT_EVENT_REGISTRY } = await import("../../src/transcriptEvents.js");
  const entry = TRANSCRIPT_EVENT_REGISTRY.find((item) => item.type === "run.started");
  assert.ok(entry, "登记表缺 run.started");
  const overrideFields = [...new Set([...entry.description.matchAll(/`(\w+Override)`/g)].map((m) => m[1]))];
  assert.ok(overrideFields.length > 0, "run.started 的登记描述缺覆盖字段");
  for (const field of overrideFields) {
    assert.ok(section.includes(field), `须点名继承来源 ${field}（run.started 双覆盖事实）`);
  }
  const retryCodes = [...new Set(
    [...read("src/commands/lifecycle.js").matchAll(/retry_inherit_[a-z_]+/g)].map((m) => m[0]))];
  assert.ok(retryCodes.length > 0, "代码里找不到 retry 继承坏值闭集码");
  for (const code of retryCodes) {
    assert.ok(section.includes(code), `须记录坏值闭集码 ${code}`);
  }
});
test("R12: HELP_TEXT retry 命令行携带替换 flag（CLI 面；cli.md 字节由 docsSurface-1 守卫）", async () => {
  const { HELP_TEXT } = await import("../../src/cliHelp.js");
  // 只钉意图：替换 flag [--model ID] [--reasoning EFFORT] 在 retry 行内、顺序如旧
  // （行内其余旗标由 cliHelpCoverage 守卫"已实现 ⊆ 帮助"）。
  assert.match(HELP_TEXT, /^  retry <runId> .*\[--model ID\] \[--reasoning EFFORT\]/m,
    "HELP_TEXT retry 行必须携带 [--model ID] [--reasoning EFFORT]");
  // docs/surface/cli.md 的 retry 行同步钉与 docsSurface-1/4 字节钉（disk ==
  // generate()，HELP_TEXT 逐字嵌入）重复，已删（TD-168 清扫）。
});

test("单次覆盖与 retry 继承的闭集码只有一个家（派发页；生成层与冻结历史除外）", () => {
  // 码清单从代码取：认证/复用互斥码在 runDispatch + runManager，retry 继承码与
  // inheritedOverrides 回显在 commands/lifecycle。
  const dispatchSource = `${read("src/application/runDispatch.js")}\n${read("src/runManager.js")}`;
  const lifecycleSource = read("src/commands/lifecycle.js");
  const codes = [...new Set([
    ...[...dispatchSource.matchAll(/[a-z]+_override_(?:certified|reuse)_conflict/g)].map((m) => m[0]),
    ...[...lifecycleSource.matchAll(/retry_inherit_[a-z_]+/g)].map((m) => m[0]),
  ])];
  const inheritedEcho = lifecycleSource.match(/(inheritedOverrides)\s*:/)?.[1];
  assert.ok(inheritedEcho, "lifecycle 缺 inheritedOverrides 回显字段");
  codes.push(inheritedEcho);
  const home = "docs/usage/dispatch.md";
  const skip = /^(\.wao\/decisions|docs\/archive|docs\/research|docs\/incidents|docs\/surface)\/|^docs\/changelog-/;
  const live = execFileSync("git", ["ls-files", "-z", "*.md"], { cwd: ROOT, encoding: "utf8" })
    .split("\0").filter((rel) => rel && !skip.test(rel) && rel !== home);
  const homeText = read(home);
  for (const code of codes) {
    assert.ok(mentionsCode(homeText, code), `${home} 须携带 ${code}`);
    for (const rel of live) {
      // 别处可以为诊断提到某个码，但那一段须指回家（派发页路径整词，或 `wao manual dispatch`）。
      const copied = read(rel).split(/\n\s*\n/).filter((para) => mentionsCode(para, code)
        && !pointsToDispatchPage(rel, para));
      assert.deepEqual(copied, [], `${rel} 提到 ${code} 却没指回 ${home}；单次覆盖与 retry 继承只写在 ${home}`);
    }
  }
});
// ---------------------------------------------------------------------------
// 技术债台账与决定索引的形状。这两张表历史上都被写成流水（文字规范无人守），
// 所以守形状：一条一行、列数固定、行长有上限。内容不在这里钉。
// ---------------------------------------------------------------------------

const LEDGER_DOC = "docs/tech-debt.md";
const LEDGER_CLOSED_DOC = "docs/archive/tech-debt-closed.md";
const LEDGER_REPAID_DOC = "docs/archive/tech-debt-repaid.md";
const LEDGER_FROZEN_DOC = "docs/archive/tech-debt-2026-10-13.md";
const LEDGER_STATES = ["开放", "等待裁定", "设计性约束"];
const LEDGER_ROW_MAX_BYTES = 700;
const LEDGER_CLOSED_ROW_MAX_BYTES = 500;
const DECISION_MAX_BYTES_FROM = 76;
const DECISION_MAX_BYTES = 8192;
const DECISION_MAP_ROW_MAX_BYTES = 240;
const LEDGER_PREAMBLE_MAX_BYTES = 1600;

/**
 * 台账类文件只有一段说明和一张表：表头之前的说明有体量上限，表头之后只能是分隔行
 * 与 TD 行（不换行续写，表后不追加正文）。
 */
function assertSingleTableFile(rel, rowCount, preambleMaxBytes) {
  const lines = read(rel).split(/\r?\n/);
  const header = lines.findIndex((line) => /^\|\s*编号\s*\|/.test(line));
  assert.ok(header > 0, `${rel}：找不到表头行`);
  const preambleBytes = Buffer.byteLength(lines.slice(0, header).join("\n"), "utf8");
  assert.ok(preambleBytes <= preambleMaxBytes,
    `${rel}：表格之前的说明 ${preambleBytes} 字节，超过 ${preambleMaxBytes}。这里只放格式说明，不放正文`);
  assert.deepEqual(lines.slice(0, header).filter((line) => line.trimStart().startsWith("|")).map((line) => line.slice(0, 60)), [],
    `${rel}：表头之前不能有表格行（本文件只有一张表）`);
  const after = lines.slice(header + 1).filter((line) => line.trim().length > 0);
  assert.match(after[0] ?? "", /^\|[-\s|]+\|$/, `${rel}：表头下一行必须是分隔行`);
  const stray = after.slice(1).filter((line) => !/^\|\s*TD-\d+\s*\|/.test(line));
  assert.deepEqual(stray.map((line) => line.slice(0, 60)), [],
    `${rel}：表头之后只能是 TD 行（一条一行，不换行续写，表后不追加正文）`);
  assert.equal(after.length - 1, rowCount, `${rel}：TD 行数与解析结果不符`);
}

/** 一份台账类文件里的 TD 定义行：[{ id, cells, line }]（表头与分隔行不算）。 */
function ledgerRows(rel) {
  return read(rel).split(/\r?\n/)
    .filter((line) => /^\|\s*TD-\d+\s*\|/.test(line))
    .map((line) => ({ id: line.match(/TD-\d+/)[0], cells: splitRowCells(line).map((c) => c.trim()), line }));
}

test("技术债台账：一条一行、五列、状态闭集、行长上限、指针可达", () => {
  const rows = ledgerRows(LEDGER_DOC);
  assert.ok(rows.length > 0, "台账解析到 0 行——守卫空转");
  assertSingleTableFile(LEDGER_DOC, rows.length, LEDGER_PREAMBLE_MAX_BYTES);
  const decisionIds = new Set(readdirSync(join(ROOT, ".wao/decisions")).map((name) => name.match(/^(\d{4})-/)?.[1]).filter(Boolean));
  let previous = 0;
  for (const { id, cells, line } of rows) {
    assert.equal(cells.length, 5, `${id}：必须是五列（编号 | 问题 | 状态 | 何时处理 | 指针）`);
    const [, problem, state, when, pointers] = cells;
    assert.ok(problem.length > 0 && when.length > 0, `${id}：「问题」「何时处理」不能为空`);
    assert.ok(LEDGER_STATES.includes(state),
      `${id}：状态只能是 ${LEDGER_STATES.join(" / ")}（实际「${state}」）。已了结的条目移到 ${LEDGER_CLOSED_DOC}`);
    const bytes = Buffer.byteLength(line, "utf8");
    assert.ok(bytes <= LEDGER_ROW_MAX_BYTES,
      `${id}：这一行 ${bytes} 字节，超过 ${LEDGER_ROW_MAX_BYTES}。改写成一句话，细节放进它所属的决定或事故记录并在「指针」列指过去`);
    for (const pointer of pointers.split(/\s+/).filter(Boolean)) {
      const resolves = /^\d{4}$/.test(pointer) ? decisionIds.has(pointer) : existsSync(join(ROOT, pointer));
      assert.ok(resolves, `${id}：指针 ${pointer} 既不是存在的决定编号，也不是仓库里存在的路径`);
    }
    const number = Number(id.slice(3));
    assert.ok(number > previous, `${id}：台账按编号升序排列`);
    previous = number;
  }
});

test("技术债编号只定义一次，文档与代码里引用的编号都有定义", () => {
  const open = ledgerRows(LEDGER_DOC);
  const closed = ledgerRows(LEDGER_CLOSED_DOC);
  const repaid = ledgerRows(LEDGER_REPAID_DOC);
  assertSingleTableFile(LEDGER_CLOSED_DOC, closed.length, LEDGER_PREAMBLE_MAX_BYTES);
  for (const { id, cells, line } of closed) {
    assert.equal(cells.length, 3, `${LEDGER_CLOSED_DOC} ${id}：必须是三列（编号 | 问题 | 了结依据）`);
    assert.ok(cells[1].length > 0 && cells[2].length > 0, `${LEDGER_CLOSED_DOC} ${id}：「问题」「了结依据」不能为空`);
    assert.ok(Buffer.byteLength(line, "utf8") <= LEDGER_CLOSED_ROW_MAX_BYTES,
      `${LEDGER_CLOSED_DOC} ${id}：一行不超过 ${LEDGER_CLOSED_ROW_MAX_BYTES} 字节`);
  }
  const all = [...open, ...closed, ...repaid].map((row) => row.id);
  const duplicated = all.filter((id, index) => all.indexOf(id) !== index);
  assert.deepEqual(duplicated, [],
    "同一个 TD 编号只能定义在一处（台账、已了结清单、已偿还归档三者互斥）");
  const defined = new Set(all);

  // 引用解析：查定义行，不查「文本里出现过」。扫描面 = 文档、决定、源码、配置、
  // 脚本与参考资料；测试目录（含合成编号的夹具）与冻结的 docs/archive 不扫。
  const scanned = [];
  const walk = (rel) => {
    for (const entry of readdirSync(join(ROOT, rel), { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) { if (child !== "docs/archive") walk(child); continue; }
      if (/\.(md|js|mjs|cjs|json|ps1|txt)$/.test(entry.name)) scanned.push(child);
    }
  };
  for (const top of ["docs", ".wao/decisions", "src", "config", "scripts", "references", "playbooks", "tools", "bin"]) {
    if (existsSync(join(ROOT, top))) walk(top);
  }
  for (const name of readdirSync(ROOT)) if (/\.(md|txt)$/.test(name)) scanned.push(name);
  const undefinedRefs = new Map();
  for (const rel of scanned) {
    for (const match of read(rel).matchAll(/TD-(\d+)/g)) {
      const id = `TD-${match[1]}`;
      if (!defined.has(id)) undefinedRefs.set(id, rel);
    }
  }
  assert.deepEqual([...undefinedRefs].map(([id, rel]) => `${id} (${rel})`), [],
    "引用了没有定义行的 TD 编号（笔误，或关闭时把行删了而没有移到已了结清单）");
});

test("旧台账的冻结快照不被改写", () => {
  assert.equal(createHash("sha256").update(readFileSync(join(ROOT, LEDGER_FROZEN_DOC))).digest("hex"),
    "87721dffba83fceb04ffcb13b1e9700bfecffc92b26b4e142a4fbd55fcfc10c0",
    `${LEDGER_FROZEN_DOC} 是冻结的历史，不回写。现状写在 ${LEDGER_DOC}`);
});

test("决定索引一行只放编号和标题；新决定档有体量上限", () => {
  // 索引文件 = 第一行的标题 + 空行 + 单行 HTML 注释 + 索引行。其余任何行（第二个标题、
  // 注释后面跟着正文、跨行注释）都按索引行检查，因而通不过。
  const mapLines = read(".wao/decisions/map.md").split(/\r?\n/);
  assert.equal(mapLines[0], "# Decisions Map", "map.md 第一行是标题 `# Decisions Map`");
  const rows = mapLines.slice(1)
    .filter((line) => line.trim().length > 0 && !/^<!--(?:(?!-->).)*-->$/.test(line));
  assert.ok(rows.length > 0, "决定索引解析到 0 行——守卫空转");
  for (const row of rows) {
    assert.match(row, /^\d{4} \| \S/, `map.md 这一行不是「编号 | 标题」：${row.slice(0, 60)}`);
    const id = row.slice(0, 4);
    assert.equal(row.split("|").length, 2, `map.md ${id}：一行只放「编号 | 标题」，摘要写在决定档里`);
    assert.ok(Buffer.byteLength(row, "utf8") <= DECISION_MAP_ROW_MAX_BYTES,
      `map.md ${id}：一行不超过 ${DECISION_MAP_ROW_MAX_BYTES} 字节`);
  }
  for (const name of readdirSync(join(ROOT, ".wao/decisions"))) {
    const number = Number(name.match(/^(\d{4})/)?.[1] ?? 0);
    if (number < DECISION_MAX_BYTES_FROM) continue;
    const bytes = readFileSync(join(ROOT, ".wao/decisions", name)).length;
    assert.ok(bytes <= DECISION_MAX_BYTES,
      `${name} ${bytes} 字节，超过 ${DECISION_MAX_BYTES}。决定档只写背景、决定、否决的备选、已知边界；` +
      `验证记录、会审往来、测试计数写进提交说明`);
  }
});

test("决定档编号唯一、map.md 行严格升序、map 与档两侧编号集合相等", () => {
  // 第 60 批（2026-10-31）：0019 撞号合并后钉住"一档一号"。按计数查重——先收进
  // Set 会静默去重，撞号就看不见了（这正是 0019 曾经漏掉的原因）。
  const counts = new Map();
  for (const name of readdirSync(join(ROOT, ".wao/decisions"))) {
    const id = name.match(/^(\d{4})-/)?.[1];
    if (!id) continue;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const duplicated = [...counts].filter(([, n]) => n > 1).map(([id, n]) => `${id}×${n}`);
  assert.deepEqual(duplicated, [], "同一编号不得有不止一个决定档（撞号）");
  const rows = read(".wao/decisions/map.md").split(/\r?\n/).filter((l) => /^\d{4} \| /.test(l));
  let previous = 0;
  for (const row of rows) {
    const n = Number(row.slice(0, 4));
    assert.ok(n > previous, `map.md 编号必须严格升序：${row.slice(0, 24)}…`);
    previous = n;
  }
  const mapIds = new Set(rows.map((r) => r.slice(0, 4)));
  assert.deepEqual([...mapIds].sort(), [...counts.keys()].sort(),
    "map.md 的编号集合必须与编号决定档的编号集合相等（多行少行都红）");
});

// ---------------------------------------------------------------------------
// TD-161（2026-09-17 文档批）：接入知识可发现性守卫（ADR-0028 升格批）。
// 钉指针不钉内容：只断言各落点的指针/节标题**存在**，不断言措辞——内容演化不红，
// 指针被删才红（TD-120 关系型守卫原则的最小应用）。
// ---------------------------------------------------------------------------

test("TD-161: ADR-0028 升格批指针存在性（0028 文件 + map 索引 + 四处文档指针）", () => {
  // (1) ADR-0028 文件本体存在于精确路径。
  assert.ok(
    existsSync(join(ROOT, ".wao/decisions/0028-zcode-as-backend-放弃迁移保持claude-code.md")),
    "ADR-0028 必须存在于 .wao/decisions/0028-zcode-as-backend-放弃迁移保持claude-code.md",
  );
  // (2) decisions map 索引行（数字序插在 0027 与 0029 之间）。
  assert.ok(
    /^0028 \| zcode-as-backend/m.test(read(".wao/decisions/map.md")),
    "decisions/map.md 缺 0028 索引行",
  );
  // (3) 02-architecture AgentDef backend enum 行紧邻处含 ADR-0028 指针
  //（闭集成员增补属 Owner 决策；曾评估未纳入的 runtime 先例）。
  const archLines = read("docs/02-architecture.md").split("\n");
  const enumIdx = archLines.findIndex((l) => /backend:\s*"claude-code"/.test(l));
  assert.ok(enumIdx !== -1, "02-architecture.md 缺 AgentDef backend enum 行");
  const enumWindow = archLines.slice(enumIdx, enumIdx + 3).join("\n");
  assert.ok(/ADR-?0028/.test(enumWindow),
    "02-architecture.md backend enum 行（紧邻处）缺 ADR-0028 指针");
  // (4) 认证 runbook 含「接入新模型」节标题（TD-161 接入食谱落点）。
  assert.ok(
    /^##+ .*接入新模型/m.test(read("docs/certification-runbook.md")),
    "docs/certification-runbook.md 缺「接入新模型 / 新运行时」节标题（TD-161 接入食谱落点）",
  );
  // (5) team-roles.md §Lane 节含 ADR-0028 指针（模型面 vs runtime 面分叉定义）。
  const roles = read("docs/team-roles.md");
  const laneStart = roles.indexOf("## Lane");
  const laneEnd = roles.indexOf("## 角色清单");
  assert.ok(laneStart !== -1 && laneEnd > laneStart, "team-roles.md 缺 §Lane 节边界");
  assert.ok(/ADR-?0028/.test(roles.slice(laneStart, laneEnd)),
    "team-roles.md §Lane 节缺 ADR-0028 指针（接新模型=lane 内操作；接新 runtime=Owner 裁定）");
  // (6) AGENT_ONBOARDING.md 含接入节指针（§4c 选择表后）。F4 收紧：两个关键词必须
  // 同行共现——分立 includes 时删掉指针行里的目标路径仍能靠别处出现的同一路径
  // 假通过（auditor 变异验证实证）。
  const ob = read("AGENT_ONBOARDING.md");
  assert.ok(
    /^.*docs\/certification-runbook\.md.*接入新模型.*$/m.test(ob),
    "AGENT_ONBOARDING.md 缺接入节指针行（同一行须同时含 docs/certification-runbook.md 与「接入新模型」）",
  );
});

// TD-184（2026-09-21）：上游 harness 原语对照表的刷新期限守卫。已发生的漂移实例：
// 能力矩阵把 codex / kimi-code 的 sessionReuse 记「不支持」，读者据此合理地读成
// 「headless 上游没有该能力」——实际两者都有 `codex exec resume` / `kimi -r`（当日
// 直跑实测：正向跨 run 携带上下文、错 id fail-closed）。故上游事实单独立表，并加
// 基线日 + 期限，由机器保证「到期必须复核」，不靠人记（Owner 当日两次提出该期限）。
test("TD-184 守卫: 上游 harness 原语表覆盖闭集 + 基线日在刷新期限内", async () => {
  const { KNOWN_BACKENDS } = await import("../../src/registry.js");
  // 2026-09-26 认证正文迁移：原语表随正文迁至 docs/certification-runbook.md
  // （docs/usage.md 原位置留同名标题 + 单向链接，由迁移链接守卫另行钉住）。
  const runbook = read(CERT_RUNBOOK_DOC);
  const heading = "## 上游 harness 原语对照（实测）";
  const start = runbook.indexOf(heading);
  assert.ok(start !== -1, `${CERT_RUNBOOK_DOC} 缺「上游 harness 原语对照（实测）」节`);
  const rest = runbook.slice(start + heading.length);
  const next = rest.indexOf("\n## ");
  let section = next === -1 ? rest : rest.slice(0, next);
  // 决定 0123：节内「未接线通道观察表」不属闭集、不设原语行——表内容（行首也是
  // "|"）不得进入本守卫的行集与锚点扫描，扫描面截到观察表标记为止。
  const obsIdx = section.indexOf("**未接线通道观察表**");
  if (obsIdx !== -1) section = section.slice(0, obsIdx);
  const tableLines = section.split("\n").filter((l) => l.startsWith("|"));
  assert.ok(tableLines.length >= 3, "上游原语表解析异常（表行不足 3 行）");
  const rows = new Map();
  for (const line of tableLines.slice(1)) {
    if (/^\|[-\s|]+\|?$/.test(line.trim())) continue;
    const cells = splitRowCells(line).map((c) => c.trim());
    assert.ok(!rows.has(cells[0]), "上游原语表出现重复行 " + cells[0]);
    rows.set(cells[0], cells);
  }
  assert.deepEqual([...rows.keys()].sort(), [...KNOWN_BACKENDS].sort(),
    "上游原语表行集必须与 registry.js KNOWN_BACKENDS 一致（新增 backend 必须同行补上游事实）");
  for (const anchor of ["codex exec resume"])
    assert.ok(section.includes(anchor), "上游原语表缺已实测的上游原语 " + anchor);
  const asOf = section.match(/基线日（as-of）：(\d{4}-\d{2}-\d{2})/);
  assert.ok(asOf, "上游原语表必须写明基线日（as-of）");
  const window = section.match(/刷新期限：(\d+) 天/);
  assert.ok(window, "上游原语表必须写明刷新期限（天）");
  const deadlineDays = Number(window[1]);
  assert.ok(Number.isFinite(deadlineDays) && deadlineDays > 0, "刷新期限必须是正数天数");
  const ageDays = (Date.now() - Date.parse(asOf[1] + "T00:00:00Z")) / 86400000;
  assert.ok(ageDays >= 0, "上游原语表基线日在未来（写错日期）: " + asOf[1]);
  assert.ok(ageDays <= deadlineDays,
    "上游原语表基线日 " + asOf[1] + " 已超刷新期限 " + deadlineDays + " 天（实际 "
    + Math.floor(ageDays) + " 天）——按节内规程复核各 backend 的上游原语与接线状态，复核完更新基线日");
});

// 2026-10-02 前置盘点双席会审（coder_mm 建议）：「认证结果用于派发选择的边界」
// 节自 2026-10-02 起指针化——只定规则不定名单（席位名单写进 runbook 必随席位
// 切换漂移，round 2 F8 实证：coder_hq/coder_low 已切 zcode 而正文仍写 Claude
// Code worker）。负向钉：本节不得出现车道表的席位 id（词表派生自
// config/lanes.json，非手写清单）；名单解析走 registry list /
// reliability-summary / team-roles 三指针。
test("派发策略指针钉: 认证结果用于派发选择的边界节不得写死席位 id", () => {
  const runbook = read(CERT_RUNBOOK_DOC);
  const heading = "## 认证结果用于派发选择的边界";
  const start = runbook.indexOf(heading);
  assert.ok(start !== -1, `${CERT_RUNBOOK_DOC} 缺「认证结果用于派发选择的边界」节`);
  const rest = runbook.slice(start + heading.length);
  const next = rest.indexOf("\n## ");
  const section = next === -1 ? rest : rest.slice(0, next);
  const laneIds = (JSON.parse(read("config/lanes.json")).lanes ?? []).map((lane) => lane.id);
  const seatIds = laneIds.filter((id) => typeof id === "string");
  assert.ok(seatIds.length > 0, "车道表无车道 id（守卫空转）");
  const hits = seatIds.filter((id) => new RegExp(`\\b${id}\\b`).test(section));
  assert.deepEqual(hits, [],
    `席位 id 不得写死在本节（名单解析走三指针）；命中：${hits.join(", ")}`);
});

// TD-200③（2026-10-02，双席会审；TD-406 b200 改造）：usage.md 的 MCP↔CLI 映射表
// 是手写"值指纹"（TD-120 家族——任一侧加工具/改子命令，无守卫的表会静默腐烂）。
// 逐行冻结配对已退役（句子/清单钉）；守卫改成双向派生核对：表里出现的 MCP 名必须
// ∈ toolSurface TOOLS，CLI 命令必须 ∈ COMMAND_NAMES、`runs <sub>` 必须 ∈
// RUNS_SUBCOMMANDS——两边都来自代码权威，测试不再抄第二份表。
test("TD-200③: usage.md MCP↔CLI 映射表的名字双向来自代码权威（删逐行期望）", async () => {
  const usage = read("docs/usage.md");
  const heading = "## MCP 工具名 ↔ CLI 命令速查";
  const start = usage.indexOf(heading);
  assert.ok(start !== -1, "docs/usage.md 缺 MCP↔CLI 映射表");
  const nextSection = usage.indexOf("\n#", start + 1);
  const section = usage.slice(start, nextSection === -1 ? undefined : nextSection);
  const rows = section.split("\n").filter((l) => l.startsWith("|")).slice(2);
  assert.ok(rows.length > 0, "映射表为空（守卫空转）");
  const { RUNS_SUBCOMMANDS } = await import("../../src/commands/runs.js");
  const { COMMAND_NAMES } = await import("../../src/cliHelp.js");
  const topLevel = new Set(COMMAND_NAMES);
  const runsSubs = new Set(RUNS_SUBCOMMANDS);
  rows.forEach((row, index) => {
    const cells = splitRowCells(row).map((cell) => cell.trim());
    const mcp = cells[1]?.match(/[a-z]+(?:_[a-z]+)+/g) ?? [];
    for (const name of mcp) {
      assert.ok(TOOLS.includes(name), `第 ${index + 1} 行 MCP 名 \`${name}\` 不在 TOOLS 冻结面`);
    }
    for (const span of (cells[2] ?? "").matchAll(/`([^`]+)`/g)) {
      const words = span[1].trim().split(/\s+/);
      const head = words[0] ?? "";
      if (!/^[a-z][\w-]*$/.test(head)) continue; // 占位或破折号开头的格子不是命令
      assert.ok(topLevel.has(head),
        `第 ${index + 1} 行 CLI 命令 \`${head}\` 不在 COMMAND_NAMES`);
      if (head === "runs") {
        assert.ok(runsSubs.has(words[1]),
          `第 ${index + 1} 行 CLI 子命令 \`runs ${words[1]}\` 不在 RUNS_SUBCOMMANDS`);
      }
    }
  });
  // 差异注等**全表**提到的 MCP 名也必须 ∈ TOOLS（改任一格提到不存在的工具即红）。
  for (const name of (section.match(/[a-z]+(?:_[a-z]+)+/g) ?? [])) {
    assert.ok(TOOLS.includes(name), `映射表任意格提到的 MCP 名 \`${name}\` 不在 TOOLS 冻结面`);
  }
});

// TD-162 顺带（任务第 3 项评估结论的落地）：onboarding 认证选择表 ↔ registry 模板
// provider 声明此前无关系守卫（现有测试只做 onboarding 文内关键词在场检查，模板侧
// env 名换掉不会红）。前向对账成本 ≤15 行：模板声明的每个凭据 env 名都必须在
// AGENT_ONBOARDING.md 可发现——新人照模板配 worker 时能知道该设哪个变量。

// ============================================================
test("TD-162 顺带: onboarding 认证表覆盖车道表声明的全部凭据 env 名（前向对账）", () => {
  const lanes = JSON.parse(read("config/lanes.json")).lanes ?? [];
  const declared = new Set();
  for (const lane of lanes) {
    if (typeof lane?.wiring?.credentialEnv === "string") declared.add(lane.wiring.credentialEnv);
  }
  assert.ok(declared.size > 0, "车道表未声明任何凭据 env（解析异常？守卫空转）");
  const ob = read("AGENT_ONBOARDING.md");
  for (const envName of declared) {
    assert.ok(ob.includes(envName),
      `AGENT_ONBOARDING.md 认证选择表缺车道表声明的凭据 env 名 ${envName}（新人无从知道该设哪个变量）`);
  }
});
// seat-certify checks protect the CURRENT file-level entry and live links.
// The retired reading-index implementation and its frozen-text tests remain in
// Git history (8a652af); they are not part of current-product acceptance.
// Missing files, optional excerpt routes and dropped obligations remain covered
// by B3-③/⑥/⑦ and the migration-link checks below.

function resolveHeadingIn(text, rel, anchor, syncHint = "须同步当前文档链接") {
  const hits = text.split(/\r?\n/).filter((l) => {
    const m = l.match(/^#{1,6}\s+(.*)$/);
    return m !== null && m[1].replace(/`/g, "").startsWith(anchor);
  });
  assert.ok(hits.length > 0,
    `${rel} 节锚 §${anchor} 解析 0 命中——节被改名/删除，${syncHint}（断锚不得当空集）`);
  assert.ok(hits.length === 1,
    `${rel} 节锚 §${anchor} 歧义（${hits.length} 个标题命中）——锚必须唯一`);
  return hits[0];
}

function sectionText(rel, anchor) {
  const lines = read(rel).split(/\r?\n/);
  const idx = lines.findIndex((l) => {
    const m = l.match(/^#{1,6}\s+(.*)$/);
    return m !== null && m[1].startsWith(anchor);
  });
  assert.ok(idx !== -1, `${rel} 缺节 §${anchor}`);
  let end = idx + 1;
  while (end < lines.length && !/^#{1,6}\s+/.test(lines[end])) end++;
  return lines.slice(idx, end).join("\n");
}

test("Current documentation heading resolver: missing or ambiguous anchors fail; code spans and suffixes resolve", () => {
  assert.throws(() => resolveHeadingIn("### Existing\n", "fixture.md", "Missing"), /0 命中/);
  assert.throws(() => resolveHeadingIn("### Same (one)\n### Same (two)\n", "fixture.md", "Same"), /歧义/);
  assert.equal(resolveHeadingIn("### MCP `run_dispatch`（updated note）\n", "fixture.md", "MCP run_dispatch"),
    "### MCP `run_dispatch`（updated note）");
  assert.throws(() => resolveHeadingIn("### `Same`\n### Same\n", "fixture.md", "Same"), /歧义/);
});

test("B3-③: 依赖完整——现行主表行保留 containmentEvidence 追加依赖指针（§4.6/§4.1，非独立入口），且依赖对真实正文成立", async () => {
  // (0)（现行）文件级入口的三文件之外，containmentEvidence 的追加依赖以简短指针
  //     保留在 §0.1 主表 seat-certify 行内（入口唯一性由 B3-⑥/⑦ 钉住）。
  const entry = splitRowCells(seatCertifyMainRowFrom(read("docs/ssot.md")))[2];
  assert.ok(entry.includes("§4.6 Coder Delivery Contract"),
    "主表 seat-certify 行缺追加依赖指针 docs/02-architecture.md §4.6 Coder Delivery Contract（containment 事件合同——必须连读）");
  assert.ok(entry.includes("§4.1 状态机"),
    "主表 seat-certify 行缺追加依赖指针 docs/02-architecture.md §4.1 状态机（状态机终态判定——必须连读）");
  // (b) 依赖是**真实的**（TD-120 关系型，防指针凭空声明依赖）：事件名与终态
  //     期望值都取代码闭集（登记表 / TERMINAL_STATES），sectionText 同时核
  //     §4.6 / §4.1 节真实存在。
  const { TRANSCRIPT_EVENT_TYPES, TRANSCRIPT_EVENT_REGISTRY } =
    await import("../../src/transcriptEvents.js");
  const { TERMINAL_STATES } = await import("../../src/transcript.js");
  const violationEvent = TRANSCRIPT_EVENT_TYPES.find((type) => type.endsWith("isolation_violation"));
  assert.ok(violationEvent, "登记表缺隔离违规事件");
  const violationEntry = TRANSCRIPT_EVENT_REGISTRY.find((item) => item.type === violationEvent);
  const escapeCode = violationEntry.description.match(/code:"([a-z_]+)"/)?.[1];
  assert.ok(escapeCode, "隔离违规事件的登记描述缺越界闭集码");
  const failedState = TERMINAL_STATES.find((state) => state === "failed");
  assert.ok(failedState, "TERMINAL_STATES 缺 failed 终态");
  const delta = sectionText(CERT_RUNBOOK_DOC, "delta 认证规程");
  assert.ok(delta.includes(violationEvent),
    `${CERT_RUNBOOK_DOC} §delta 认证规程 不再含 ${violationEvent}——依赖声明与正文失联，须同步主表行指针`);
  assert.ok(delta.includes(failedState),
    `${CERT_RUNBOOK_DOC} §delta 认证规程 不再含 ${failedState} 终态——依赖声明与正文失联，须同步主表行指针`);
  const containment = sectionText("docs/02-architecture.md", "4.6 Coder Delivery Contract");
  assert.ok(containment.includes(violationEvent),
    `architecture §4.6 缺 ${violationEvent} 事件合同（依赖锚空转）`);
  assert.ok(containment.includes(escapeCode),
    `architecture §4.6 缺 ${escapeCode} 闭集码（依赖锚空转）`);
  const sm = sectionText("docs/02-architecture.md", "4.1 状态机");
  assert.ok(sm.includes(failedState), `architecture §4.1 状态机缺 ${failedState} 终态（依赖锚空转）`);
});

// ============================================================
// B3 回退后的现行守卫（2026-09-25，TD-187）：seat-certify 文件级入口。
// §0.1 主表 seat-certify 行是唯一阅读入口：无条件全文必读恰三文件 + 三义务
// （多行动面并集 / 正文显式依赖跟进 / 读取截断必须补齐）+ containmentEvidence
// 追加依赖指针（关系核对在 B3-③）。静态测试只证明规则文本在场，不证明
// 执行者真读完全文——这是本守卫的固有边界，不是可修的缺口。
//   ⑥ 入口恰为三文件闭集——缺行 / 漏文件 / 重复替代 / 节选锚替代必红；
//     找行不借 tier1Paths（它对缺行返回 []，存在性外包给调用侧即假绿），
//     自带"恰一行"断言
//   ⑦ 无条件全文措辞 + 三义务在场——条件化 / 节选措辞、恢复索引入口
//     （阅读单位 = §0.1.1）、Lead 裁量收窄回潮、丢任一义务、丢追加依赖指针必红
// 负对照喂的都是变异行文本（内存副本，不改文档），每个变异先经
// assert.notEqual 证明确已生效，防"变异未生效 ⇒ 假绿"（TD-81 教训）。
// ============================================================

/** seat-certify 文件级入口的三文件闭集（与 §0.1 主表行对账的期望全集）。
 * 仍在生效的规则正文都在现行文档：认证操作与组件层验证在 runbook，
 * 角色库校验在 team-roles，在册限制在 tech-debt（决定档只说明来由，
 * 不再是阅读集合成员）。 */
const SEAT_CERTIFY_REQUIRED_FILES = Object.freeze([
  CERT_RUNBOOK_DOC,
  "docs/team-roles.md",
  "docs/tech-debt.md",
]);

/** 从 ssot 全文取 §0.1 主表 seat-certify 行：缺行 / 多行都红。纯函数（文本输入）。
 * 不复用 tier1Paths 找行：它对缺行返回 []，把"行存在"外包给调用侧的 length 检查——
 * 本守卫必须自带存在性与唯一性断言，否则缺行 / 双入口（文件级 + 索引残留）假绿。 */
function seatCertifyMainRowFrom(ssotText) {
  const rows = ssotText.split(/\r?\n/).filter((l) => l.startsWith("| `seat-certify` |"));
  assert.equal(rows.length, 1,
    `docs/ssot.md §0.1 主表必须恰有一行 seat-certify（实际 ${rows.length} 行）——缺行 = 行动面失去阅读路由；多行 = 双入口（文件级 + 索引残留）`);
  return rows[0];
}

/** ⑥+⑦ 核心：断言主表 seat-certify 行是"无条件全文必读恰三文件 + 三义务 +
 * containmentEvidence 追加依赖指针、无索引/裁量收窄路线"。纯函数（行文本输入），
 * B3-⑥/⑦ 的负对照把变异行喂进来断言必抛——守卫被撤回 ⇒ 变异不再抛 ⇒ 红。 */
function assertFileLevelSeatRow(row) {
  const cells = splitRowCells(row);
  assert.equal(cells.length, 3, `§0.1 主表 seat-certify 行应为 3 列，实际 ${cells.length}`);
  const entry = cells[2];
  // —— ⑥ 恰三文件：先计数（漏文件/无锚多余项），再逐项拒节选锚，最后去重集合
  // 对账（重复替代：同路径出现两次顶替缺席者，计数不变，靠集合对账抓红）。
  const paths = [...entry.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  assert.equal(paths.length, SEAT_CERTIFY_REQUIRED_FILES.length,
    `seat-certify 必读项必须恰 ${SEAT_CERTIFY_REQUIRED_FILES.length} 个反引号路径（实际 ${paths.length} 个：${JSON.stringify(paths)}）——漏文件/多余项都红`);
  for (const p of paths)
    assert.ok(!/ [§@]/.test(p), `必读项不得带节选锚（全文必读，节选不得替代全文）：${p}`);
  assert.deepEqual([...new Set(paths)].sort(), [...SEAT_CERTIFY_REQUIRED_FILES].sort(),
    `seat-certify 必读集合必须恰为三文件闭集（重复替代/换文件都红）：${JSON.stringify(paths)}`);
  // —— ⑦a 无条件全文措辞：三 token 各自在场（条件化/节选措辞替代全文必红）。
  for (const t of ["无条件", "全文", "必读"])
    assert.ok(entry.includes(t),
      `seat-certify 行缺规则 token "${t}"——必须写明无条件全文必读（条件化/节选阅读单位不得替代全文）`);
  // —— ⑦b 不得恢复索引 / 裁量收窄路线（B3 试点已回退，不保留可选索引入口）。
  assert.ok(!entry.includes("§0.1.1"), "seat-certify 行不得再路由 §0.1.1 索引（试点已回退，不得保留可选索引路线）");
  assert.ok(!/阅读单位\s*=/.test(entry), "seat-certify 行不得再声明『阅读单位 = …』收窄（文件级入口唯一）");
  assert.ok(!entry.includes("当次界定"), "seat-certify 行不得再授权按 Lead 当次界定收窄三文件（全文必读不可裁量收窄）");
  assert.ok(entry.includes("不得收窄"), "seat-certify 行必须写明三份不得收窄（防裁量收窄回潮的正向钉）");
  // —— ⑦c 三义务在场：多面并集 / 正文显式依赖跟进 / 截断补读。
  assert.ok(entry.includes("并集"), "seat-certify 行缺『多行动面取并集』义务（多面命中不得静默收窄为单面）");
  assert.ok(entry.includes("显式依赖") && entry.includes("跟进"),
    "seat-certify 行缺『正文显式依赖继续跟进』义务（三文件正文写明的依赖不得断读）");
  assert.ok(entry.includes("截断") && entry.includes("补齐"),
    "seat-certify 行缺『读取输出被截断必须补齐』义务（截断不得当读毕）");
  // —— ⑦d containmentEvidence / sandboxEnforcement 追加依赖指针在场（追加/连读表述，
  //     非独立入口；关系对真实正文的核对在 B3-③）。
  assert.ok(entry.includes("containmentEvidence") && entry.includes("sandboxEnforcement"),
    "seat-certify 行缺 containmentEvidence / sandboxEnforcement 追加依赖触发词（见 B3-③）");
  assert.ok(/docs\/02-architecture\.md/.test(entry) && entry.includes("§4.6") && entry.includes("§4.1"),
    "seat-certify 行缺 docs/02-architecture.md §4.6/§4.1 追加依赖指针（三文件外的已知追加依赖）");
  assert.ok(/追加|连读/.test(entry),
    "containmentEvidence 指针必须表述为追加/连读依赖，不得写成独立可选入口或节选替代");
}

test("B3-⑥: 现行入口 = 文件级三文件全集——缺行/漏文件/重复替代/节选锚必红（找行不外包 tier1Paths）", () => {
  const ssot = read("docs/ssot.md");
  // 正常输入：现行主表恰一行，且通过文件级守卫全量断言（含 ⑦ 的义务与指针检查）。
  const row = seatCertifyMainRowFrom(ssot);
  assert.doesNotThrow(() => assertFileLevelSeatRow(row),
    "正常输入必须通过：现行 seat-certify 行应满足文件级入口全部规则");
  // 负对照 1——缺行（把所有 seat-certify 行移除，含索引残留形态）：找行断言必红。
  //   反假绿对照：同一输入下 tier1Paths 形状的找行逻辑（find → undefined → 返回 []）
  //   自身不红——存在性若外包给它即假绿，故本守卫自带"恰一行"断言。
  const noRow = ssot.split(/\r?\n/).filter((l) => !l.startsWith("| `seat-certify` |")).join("\n");
  assert.notEqual(noRow, ssot, "夹具失效：缺行变异未生效");
  assert.equal(noRow.split(/\r?\n/).find((l) => l.startsWith("| `seat-certify` |")), undefined,
    "对照失效：缺行输入应使 tier1Paths 形状的 find 返回 undefined（[] 假绿路径在场，本守卫不得外包存在性）");
  assert.throws(() => seatCertifyMainRowFrom(noRow), /恰有一行/, "缺行必须红（行动面失去阅读路由）");
  // 负对照 2——漏文件：计数路径抓红。
  const missing = row.replace("、`docs/tech-debt.md`", "");
  assert.notEqual(missing, row, "夹具失效：漏文件变异未生效");
  assert.throws(() => assertFileLevelSeatRow(missing), /恰 3 个/, "漏文件必须红");
  // 负对照 3——重复替代：计数不变（仍 3），去重集合对账抓红（变异目标 =
  // team-roles，被 runbook 路径顶替后集合对账抓缺席者）。
  const dup = row.replace("`docs/team-roles.md`", `\`${CERT_RUNBOOK_DOC}\``);
  assert.notEqual(dup, row, "夹具失效：重复替代变异未生效");
  assert.throws(() => assertFileLevelSeatRow(dup), /三文件闭集/, "重复替代必须红");
  // 负对照 4——节选锚替代全文路径（文件级入口退化为节选路由）。
  const excerpt = row.replace(`\`${CERT_RUNBOOK_DOC}\``, `\`${CERT_RUNBOOK_DOC} §delta 认证规程\``);
  assert.notEqual(excerpt, row, "夹具失效：节选锚变异未生效");
  assert.throws(() => assertFileLevelSeatRow(excerpt), /节选/, "节选锚替代全文必须红");
});

test("B3-⑦: 无条件全文与三义务在场——条件化/节选措辞、恢复索引入口、裁量收窄回潮、丢义务/丢追加依赖指针必红", () => {
  const row = seatCertifyMainRowFrom(read("docs/ssot.md"));
  // 负对照——条件化措辞替代"无条件"。
  const onDemand = row.replace("无条件全文必读", "按需全文必读");
  assert.notEqual(onDemand, row, "夹具失效：条件化变异未生效");
  assert.throws(() => assertFileLevelSeatRow(onDemand), /"无条件"/, "条件化阅读不得替代无条件全文");
  // 负对照——节选措辞替代"全文"。
  const excerptWording = row.replace("无条件全文必读", "无条件节选必读");
  assert.notEqual(excerptWording, row, "夹具失效：节选措辞变异未生效");
  assert.throws(() => assertFileLevelSeatRow(excerptWording), /"全文"/, "节选措辞不得替代全文");
  // 负对照——恢复索引入口（试点期路由形状拼回）。audit run_20260925221335498wiqpnc：
  // 旧版单条变异靠"替换"删掉了无条件/全文/必读 token，先在 ⑦a token 检查红，其错误
  // 消息又含"阅读单位"碰巧匹配宽泛正则——真撤掉 ⑦b 索引禁用断言后测试仍绿（假绿）。
  // 修正纪律：两条变异都只"添加"被禁止的路由，无条件/全文/必读、三文件闭集与三义务
  // 原样保留，使唯一能红的恰是对应索引禁用断言；两条形状互相隔离（各自只含一种被禁
  // 形状，不互相遮挡），错误正则精确指向该断言自身的错误消息。
  // 形状一：仅拼回 §0.1.1 索引锚（不含"阅读单位 ="措辞，不遮挡形状二的断言）。
  const indexAnchorRoute = row.replace("无条件全文必读：", "无条件全文必读（可选索引路线：§0.1.1 阅读索引）；");
  assert.notEqual(indexAnchorRoute, row, "夹具失效：§0.1.1 索引锚变异未生效");
  assert.throws(() => assertFileLevelSeatRow(indexAnchorRoute), /不得再路由 §0\.1\.1/,
    "拼回 §0.1.1 索引锚必须红（试点已回退，不留可选索引路线；错误必须来自 §0.1.1 索引禁用断言）");
  // 形状二：仅拼回『阅读单位 = 』收窄声明（不含 §0.1.1 字样，不遮挡形状一的断言）。
  const readingUnitRoute = row.replace("无条件全文必读：", "无条件全文必读（阅读单位 = 短公共约束索引可选）；");
  assert.notEqual(readingUnitRoute, row, "夹具失效：阅读单位收窄变异未生效");
  assert.throws(() => assertFileLevelSeatRow(readingUnitRoute), /不得再声明『阅读单位/,
    "拼回『阅读单位 = 』收窄声明必须红（文件级入口唯一；错误必须来自阅读单位禁用断言）");
  // 负对照——Lead 裁量收窄回潮（试点期"范围由 Lead 当次界定"形状）。
  const discretion = row.replace("也不得按 Lead 裁量收窄", "范围可由 Lead 当次界定收窄");
  assert.notEqual(discretion, row, "夹具失效：裁量收窄变异未生效");
  assert.throws(() => assertFileLevelSeatRow(discretion), /当次界定/, "Lead 裁量收窄回潮必须红（三文件全文必读不可裁量收窄）");
  // 负对照——三义务逐个丢失 + containmentEvidence 追加依赖指针丢失。
  const drops = [
    ["并集", row.replace("多行动面命中取并集；", ""), /并集/],
    ["依赖跟进", row.replace("正文显式依赖继续跟进；", ""), /显式依赖/],
    ["截断补读", row.replace("读取输出被截断必须补齐。", ""), /截断/],
    ["追加依赖指针", row.replace("判读 containmentEvidence 或 sandboxEnforcement（越界写拦截活体取证）时连读", "另见"), /containmentEvidence/],
  ];
  for (const [label, mutated, re] of drops) {
    assert.notEqual(mutated, row, `夹具失效：${label} 删除变异未生效`);
    assert.throws(() => assertFileLevelSeatRow(mutated), re, `${label} 丢失必须红`);
  }
});

// ============================================================
// 认证正文迁移的原位链接可达性守卫：docs/certification-runbook.md 是认证操作
// 正文唯一权威；使用手册各原位只留原具名标题 + 指向新文件的单向链接。历史引用
// （docs/team-roles.md、AGENT_ONBOARDING.md、docs/tech-debt.md、
// scripts/reliability/args.mjs「认证节」、src/backends/factory.js 能力轴骨架等）
// 经这些标题到达新正文——本守卫钉住"标题在 + 链接在 + 目标节真实存在"三层关系，
// 防空标题假绿（标题还在、链接被删或目标节改名时必须红）。断言核心抽成文本输入
// 的纯函数，负对照喂变异文本断言必抛（当前规则的反例固化模式；变异只发生在内存
// 副本上）。
// ============================================================

/** 使用手册原位保留的具名标题（所在页 + 标题前缀）。标题同时是 runbook 目标节
 * 锚前缀（两侧同名前缀）。 */
const CERT_MIGRATION_IN_PLACE_HEADINGS = Object.freeze([
  { page: "docs/usage/lanes.md", anchor: "接入新模型 / 新运行时" },
  { page: "docs/usage/lanes.md", anchor: "上游 harness 原语对照" },
  { page: "docs/usage/lanes.md", anchor: "delta 认证规程" },
  { page: "docs/usage/lanes.md", anchor: "认证检查结果五态与能力轴分层" },
  { page: "docs/usage/lanes.md", anchor: "认证清单门禁" },
]);

/** 手册各页迁出段的具名导语（历史引用落点）——所在行必须同行携带单向链接。 */
const CERT_MIGRATION_IN_PLACE_LEADS = Object.freeze([
  { page: "docs/usage/host.md", lead: "认证与就绪字段的语义（`certificationReasonCode`" },
  { page: "docs/usage/dispatch.md", lead: "只派已认证车道（`--require-certified`）的完整门合同" },
]);

/** 纯函数：手册某页原位标题段的链接可达性（0 命中/歧义/缺链接/目标节缺失必红）。 */
function assertInPlaceCertPointer(pageText, runbookText, anchorPrefix, pageRel) {
  // (1) 该页原具名标题唯一在场（前缀解析：0 命中/歧义必红）。
  const headingLine = resolveHeadingIn(pageText, pageRel, anchorPrefix, "须同步认证迁移原位标题");
  // (2) 标题到下一标题之间的原位段必须携带指向 runbook 的单向链接路径。
  const lines = pageText.split(/\r?\n/);
  const idx = lines.indexOf(headingLine);
  assert.ok(idx !== -1, "夹具失效：标题行定位失败");
  let end = idx + 1;
  while (end < lines.length && !/^#{1,6}\s+/.test(lines[end])) end++;
  const section = lines.slice(idx, end).join("\n");
  assert.ok(section.includes(CERT_RUNBOOK_DOC),
    `${pageRel} §${anchorPrefix} 原位段缺指向 ${CERT_RUNBOOK_DOC} 的单向链接（不得只留空标题）`);
  // (3) 链接目标节在 runbook 真实存在且唯一（防目标节改名后链接悬空）。
  resolveHeadingIn(runbookText, CERT_RUNBOOK_DOC, anchorPrefix, "须同步原位单向链接");
}

test("认证迁移: 手册原位具名标题携带单向链接且目标节在 runbook 真实可达（防空标题假绿）", () => {
  const pages = new Map([...new Set([
    ...CERT_MIGRATION_IN_PLACE_HEADINGS.map((h) => h.page),
    ...CERT_MIGRATION_IN_PLACE_LEADS.map((l) => l.page),
  ])].map((page) => [page, read(page)]));
  const runbook = read(CERT_RUNBOOK_DOC);
  for (const { page, anchor } of CERT_MIGRATION_IN_PLACE_HEADINGS) {
    assertInPlaceCertPointer(pages.get(page), runbook, anchor, page);
  }
  // 各页迁出段的具名导语（历史引用落点）同行携带链接。
  for (const { page, lead } of CERT_MIGRATION_IN_PLACE_LEADS) {
    const line = pages.get(page).split(/\r?\n/).find((l) => l.includes(lead));
    assert.ok(line !== undefined, `${page} 缺迁出段导语落点：${lead}`);
    assert.ok(line.includes(CERT_RUNBOOK_DOC),
      `${page} 导语「${lead}」所在行缺指向 ${CERT_RUNBOOK_DOC} 的单向链接`);
  }
  // 「认证节」类泛指的总落点（scripts/reliability/args.mjs、ADR-0032 附则、
  // src/backends/factory.js 能力轴骨架的旧指向）：车道页必须有该标题并链接新文件。
  // （该标题是手册侧导航落点，不要求 runbook 存在同名节——runbook 各目标节
  // 已由上方逐项锚点核对。）
  const lanes = pages.get("docs/usage/lanes.md");
  const landing = resolveHeadingIn(lanes, "docs/usage/lanes.md", "认证正文总落点", "须保留认证总落点标题");
  {
    const lines = lanes.split(/\r?\n/);
    const idx = lines.indexOf(landing);
    let endL = idx + 1;
    while (endL < lines.length && !/^#{1,6}\s+/.test(lines[endL])) endL++;
    assert.ok(lines.slice(idx, endL).join("\n").includes(CERT_RUNBOOK_DOC),
      `docs/usage/lanes.md §认证正文总落点 缺指向 ${CERT_RUNBOOK_DOC} 的链接（泛指「认证节」旧指向将失去落点）`);
  }
  // 唯一权威方向：runbook 不得把认证必需义务路由回手册（单向链接纪律）——
  // runbook 头部声明在场（正文级反向引用由各迁移检查的读向承载）。
  assert.ok(runbook.includes("不把必需认证义务路由回 `docs/usage.md`"),
    `${CERT_RUNBOOK_DOC} 头部缺「不把必需认证义务路由回 docs/usage.md」单向链接纪律声明`);
});

test("认证迁移负对照: 摘原位链接 / 改 runbook 目标节名 / 删原位标题必红（反例固化）", () => {
  const lanes = read("docs/usage/lanes.md");
  const runbook = read(CERT_RUNBOOK_DOC);
  // 负对照 1——原位段链接路径被整体改写（空标题假绿形状）→ 必红。
  const stripped = lanes.split(CERT_RUNBOOK_DOC).join("docs/usage/lanes.md");
  assert.notEqual(stripped, lanes, "夹具失效：摘链接变异未生效");
  assert.throws(() => assertInPlaceCertPointer(stripped, runbook, "delta 认证规程", "docs/usage/lanes.md"),
    /缺指向/, "原位段链接丢失必须红（防空标题假绿）");
  // 负对照 2——runbook 目标节改名（链接悬空）→ 必红。
  const renamed = runbook.replace("## delta 认证规程", "## 已改名的认证规程节");
  assert.notEqual(renamed, runbook, "夹具失效：目标节改名变异未生效");
  assert.throws(() => assertInPlaceCertPointer(lanes, renamed, "delta 认证规程", "docs/usage/lanes.md"),
    /0 命中/, "runbook 目标节改名必须红（单向链接悬空）");
  // 负对照 3——原位标题被删（历史引用落点失联）→ 必红。
  const noHeading = lanes.replace("## delta 认证规程\n", "");
  assert.notEqual(noHeading, lanes, "夹具失效：删标题变异未生效");
  assert.throws(() => assertInPlaceCertPointer(noHeading, runbook, "delta 认证规程", "docs/usage/lanes.md"),
    /0 命中|歧义/, "原位标题删除必须红（历史引用落点失联）");
});

// ── 决定 0043：宿主闭集单一权威（关系型守卫：docs ↔ hostDescriptors 表）──
// "模板可出/可自动绑定/真机验证是三种能力"——文档宿主条件句必须指向描述符表
// 权威，且表内宿主在手册 host 页接入节可见；单边漂移（加宿主不改文档 / 改文档
// 不动表）即红。

test("TD-191③/0043: 宿主闭集 = hostDescriptors 唯一权威，docs 条件句在位且表内宿主可见", async () => {
  const { HOST_DESCRIPTORS, HOST_DESCRIPTOR_IDS } = await import("../../src/hostAdapters/hostDescriptors.js");
  const arch = read("docs/02-architecture.md");
  const host = read("docs/usage/host.md");
  // 1) 架构与手册 host 页的冻结工具面段必须点名描述符表为宿主闭集权威（宿主条件句在位）
  assert.ok(arch.includes("hostDescriptors.js") && arch.includes("决定 0043"),
    "architecture 冻结工具面段必须携带宿主条件句并指向 hostDescriptors 唯一权威");
  assert.ok(host.includes("hostDescriptors.js"),
    "docs/usage/host.md 冻结工具面段必须指向 hostDescriptors 唯一权威");
  // 2) 表内宿主必须在手册 host 页的 mcp bind 接入节出现（加宿主不改文档即红）
  const bindSection = host.split("mcp bind/status/unbind")[1]?.slice(0, 4000) ?? "";
  for (const id of HOST_DESCRIPTOR_IDS) {
    assert.ok(bindSection.includes(id), `docs/usage/host.md mcp bind 节缺少表内宿主 ${id}（宿主表与文档漂移）`);
  }
  // 3) autoBind 宿主任置如实：表里 autoBind=true 的宿主必须被手册标为 autoBind 当前集成员
  const autoBindIds = HOST_DESCRIPTORS.filter((d) => d.autoBind).map((d) => d.id);
  const snippetOnlyIds = HOST_DESCRIPTORS.filter((d) => d.autoBind === false).map((d) => d.id);
  // 正则不锚定列表位置（成员后可能跟 "、next"）：只要求 id 出现在对应标签的
  // 括号集内——多成员列表（如 "（当前 = claude-code、zcode）"）对每个成员都成立。
  for (const id of autoBindIds) {
    assert.ok(new RegExp(`autoBind 宿主（[^）]*${id}`).test(host), `docs/usage/host.md 必须把 ${id} 列入 autoBind 宿主当前集`);
  }
  for (const id of snippetOnlyIds) {
    assert.ok(new RegExp(`snippet-only 宿主（[^）]*${id}`).test(host), `docs/usage/host.md 必须把 ${id} 列入 snippet-only 宿主当前集`);
  }
});

