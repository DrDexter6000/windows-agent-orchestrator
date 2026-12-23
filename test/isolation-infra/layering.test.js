// test/isolation-infra/layering.test.js
//
// 全 src 依赖方向矩阵机器守卫（五桶分类学 + 方向规则）。
//
// SSOT：docs/02-architecture.md「L4 依赖方向」节（五桶分类学 + 方向规则 + 白名单）。
// 本文件把该契约冻结为机器守卫：递归扫描 src/** 的全部静态相对 import/export-from
// 边与字符串字面量相对动态 import() 边，要求每条边 depth(目标) >= depth(源)；
// 同层与任意下向（含跳层）合法，上向即违例（上向例外白名单为空——TD-122 归零；
// 未来合法上向例外须先改 docs SSOT 再回填 WHITELIST）。
//
// 范式：扩展 test/mcp-surface/mcpRegistry.test.js M9-1-10 的既有成熟范式——
// walkJs 递归收集、非锚定 `from\s+['"]` 正则、`.replace(/\\/g, "/")` Windows 路径
// 归一——不另起炉灶。相对 M9-1-10 的增强：多行 import 必须命中（真实锚点
// src/ownerDashboardServer.js:38-46 的 from 子句独占收尾行，行首 `^import` 锚定
// 会漏掉该类边——这正是本守卫要关闭的既有盲区类）、JSDoc 注释过滤、
// 动态 import() 披露清单、src 顶层新文件 fail-closed。
//
// 已知盲区（明示，不宣称完备）：
//   1. 变量驱动的动态 import 静态不可见——`const mod = await import(url);`
//      形态（url 由 pathToFileURL 运行时拼出；src 当前无实例，此前的
//      workflow/loader.js 已随决定 0094 删除）。
//   2. 无 from 子句的副作用式 import（`import "./x.js";`）不在静态匹配范围
//      （当前 src 树无此形态）。
//   3. 模板字面量内容理论上可伪造 import 语句外观；模板字符串形式的
//      import(`./x.js`) 也不会进入字面量动态披露清单。
//   4. 注释剥离是有限状态机而非完整 parser：正则字面量内含引号等极端形态
//      可能扰动状态（当前 src 树无 `= /...含引号.../ ` 形态；本守卫的真实树
//      deepEqual 断言会对该类扰动自诊断——任何幻影边都会撞上冻结精确集合）。
//      会审返工（2026-08-15，auditor 对抗实证）：自诊断只覆盖**幻影（多出）
//      方向**；还存在**吞边方向**——如 `/\/*` 形态的正则字面量会开启幻影块
//      注释、吞掉其后真实边（静默假阴性；吞掉已冻结边会红，吞掉新违例边则
//      静默放过）。当前树两类命中均为零（V8 解析器 oracle 与本 FSM 集合
//      全等已证）；以"当前树零命中 + 本披露"为界。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, dirname, posix } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

// ===== 冻结分类学（docs/02-architecture.md「L4 依赖方向」五桶 SSOT）=====
//
// | 层（深度）        | 文件                                                |
// |------------------|-----------------------------------------------------|
// | asset（排除扫描） | src/owner-dashboard/**（浏览器静态资产，不在 Node import 图）|
// | adapters(0)      | src/mcp/**、src/commands/** + ADAPTER_TOP            |
// | application(1)   | src/application/** 中不在 SHARED_MEMBERS/CORE_MEMBERS 例外清单内者 |
// | core(2)          | src/** 其余（CORE_TOP 顶层 + CORE_DIRS 子目录 + CORE_MEMBERS 例外） |
// | backends(3)      | src/backends/**                                     |
// | shared(4)        | SHARED_MEMBERS 精确集合 + src/hostAdapters/** + src/platform/** |
//
// src 顶层文件没有目录前缀可依，因此三张顶层清单（adapters/shared/core）都是
// 显式冻结集合：新顶层文件不出现在任何清单 → classifyPath 返回 null →
// fail-closed 红（见突变测试 f）。目录桶（mcp/commands/backends/application/
// 未来新目录）按前缀自动归桶。

const DEPTH = Object.freeze({ adapters: 0, application: 1, core: 2, backends: 3, shared: 4 });

// asset 桶：整体排除扫描（walkJs 剪枝），src Node 代码 import 它也 fail-closed。
const ASSET_PREFIX = "src/owner-dashboard/";

// shared(4)：共享内核成员精确集合（application 内 5 个 + src 顶层若干）。
const SHARED_MEMBERS = Object.freeze(new Set([
  "src/application/roleContract.js",
  "src/application/credentialReadiness.js",
  "src/application/ownerLiveness.js",
  "src/application/timeoutPolicy.js",
  "src/application/processStopVerify.js",
  "src/cliHelp.js",
  "src/envPolicy.js",
  "src/runEvent.js",
  "src/secretRedaction.js",
  "src/canonicalAgentId.js",
  "src/projectIdentity.js",
  "src/waoCliPath.js",
  "src/version.js",
  "src/keepAwake.js",
  "src/runnerPrompt.js",
  // 入口判断（是不是 `node <文件>` 启动的那个模块）。零相对出边（node:fs/path/url
  // only）；消费方 cli.js、mcp/stdio.js、backgroundRunner.js（adapters）与
  // backends/kimiServeIdleWatch.js（backends），故归最底层 shared。
  "src/entryPoint.js",
  // 第 187 批（TD-398 第二步）登记：按名字命名的 Windows 命名管道独占锁（第 163 批
  // TD-371 / 决定 0140 的实现）。零相对出边（node:net/crypto/async_hooks/fs/path only），
  // 被 adapters/application/core/backends 各层消费（transcript.js、lineageClose.js、
  // sessionReuse.js、gitLocalExclude.js、serveMaintenance.js、backends/kimiServeStart.js），
  // 是标准的最底层叶子工具。上一批（第 186 批）暂登记在 CORE_TOP（唯一消费方是 core 的
  // transcript.js）；本批 backends 也要直接消费它，而 backends 在 core 之下、不能上向
  // import，故归 shared。src/application/exclusiveLock.js 是兼容再导出（application→shared
  // 下向，合法）。
  "src/exclusiveLock.js",
]));

// core(2) 的 application 内精确成员例外（TD-122 归零裁定）：sessionReuse 消费
// ../transcript.js（core），是服务而非叶子，不能下沉 shared；其 5 个静态消费者
// （registry/runManager 同层、runContinue/runDispatch/backgroundRunner 下向）全部合法。
// 声明收尾用 `]));`（与 SHARED_MEMBERS 切片解析惯用法同形）。
const CORE_MEMBERS = Object.freeze(new Set([
  "src/application/sessionReuse.js",
]));

// adapters(0) 的 src 顶层成员。
const ADAPTER_TOP = Object.freeze(new Set([
  "src/cli.js",
  "src/ownerDashboardServer.js",
  "src/backgroundRunner.js",
  // TD-347（第 93 批）：WMI 启动桥入口（与 backgroundRunner 同层的短命入口脚本）。
  // 只 import 叶子：node 内置 + src/runnerPrompt.js（shared）+
  // src/application/runnerFrame.js（application 下向）。
  "src/runnerBroker.js",
]));

// core(2) 的 src 顶层成员（src/** 其余的顶层显式清单；新顶层文件不在任何
// 清单 = fail-closed 红，强迫清单的有意识维护）。
const CORE_TOP = Object.freeze(new Set([
  "src/alerts.js",
  // 小文件原子替换与删除（Windows 共享冲突 EPERM/EBUSY 有界重试，同 TD-71）。
  // 零相对出边（node:crypto/fs/path only）；消费方 src/gitLocalExclude.js（core 同层）与
  // src/application/mcpWorkspaceActivation.js、consultLineage.js（槽存储用异步版 withTransientRetryAsync，下向）。
  "src/atomicWriteSync.js",
  "src/cliRunSummary.js",
  "src/delivery.js",
  "src/deliveryErrorClass.js",
  "src/deliveryFailureCodes.js",
  "src/deliveryVerification.js",
  "src/diagnosis.js",
  // 决定 0045 写侧 W1（2026-10-05）：派发目标解析（lanes.json + lane/role 显式
  // 派发 + 别名注解）。放核心层的理由（R3 会审 auditor 裁定）：应用服务与
  // RunManager 向下调用解析器，若放 application/ 会让核心反向向上引用；核心
  // 承载、应用服务向下调用（R7-AB 先例，同 matchedCertRecord）。零相对出边
  // （node:fs/path/url/crypto only）；消费方 src/commands/run.js、src/runManager.js
  // （W2）、registry validate/doctor（经 validateLanesAgainstRegistry）。
  "src/dispatchResolution.js",
  // ADR 0035 S3 登记（2026-09-30）：派发启动 advisory 资源计数行（注册
  // worktree 总数 + wao/run_* 分支总数的 RAW 计数；fail-open——git 失败/
  // 超时省略整行，永不阻塞派发）。零相对出边（node:child_process only，
  // machineGatePaths 同型）；唯一消费方 src/commands/run.js（adapters 下向
  // import）。
  "src/dispatchResourceAdvisory.js",
  "src/frictionLog.js",
  "src/gitLocalExclude.js",
  // 工作树只读 git diff 的私有索引副本（GIT_INDEX_FILE 指向 os.tmpdir() 下的
  // 复制件，diff.autoRefreshIndex 的刷新写回落在副本上，真实 .git/index 不被
  // 触碰；副本 mtime 回拨 1 秒防 racy-git 漏报）。零相对出边（node:fs/os/path
  // only，不起 git 子进程）；消费方 src/delivery.js（core 同层）与
  // src/application/worktreeReclaim.js（下向 import）。
  "src/gitPrivateIndex.js",
  "src/installRoot.js",
  "src/isolation.js",
  // R23-F/A 登记（2026-08-21）：机器级闸路径 SSOT（inflight marker / Round B 验证
  // 租约的目录基座，%LOCALAPPDATA%\wao 派生）。零相对出边（node:path/os/fs only）；
  // 本轮 src 树内零消费者，scripts/canonical-test.mjs 下向 import 不在本守卫
  // 扫描图内。
  "src/machineGatePaths.js",
  "src/metrics.js",
  // 0047 勘误登记（2026-10-07）：防向下派发判定 SSOT。0047 初版误放
  // src/application/ 造成 runManager（core）上向依赖（layering 红但当时聚焦
  // 套件未含本守卫，漏网）。归 core 顶层：零相对出边（node:path only）；
  // 消费方 src/runManager.js（core 同层）、src/commands/run.js 与
  // src/mcp/server.js（adapters 下向）。判定纯函数本身零变更，仅路径搬家。
  "src/nestedDispatchGuard.js",
  "src/nodeVersionGuard.js",
  "src/registry.js",
  // 第 160 批：私有注册表文件的无损整份重写零件（无损判定/独占备份/SHA-256）。
  // 从 application/registryAlign.js 搬出，供一次性迁移脚本（scripts 下向 import）
  // 与 align 共用；零相对出边（node:fs/path/crypto only）。
  "src/registryFileWrite.js",
  // b158a 修复二登记：后台 resume 失败的持久事实（run.error phase=resume +
  // 原席位身份 + 闭集原因码）。零相对出边除两条 core 同层边
  // （./transcript.js、./projectBuckets.js）；消费方 src/backgroundRunner.js
  //（core 同层）。放 core 的理由：runner 是 core 入口，
  // 不能反向 import application。
  "src/resumeFailureFact.js",
  "src/runEvidenceAssessment.js",
  "src/runManager.js",
  // TD-318：安全 JSON 解析（报错只带行列号，不带源文本）与文本输出的控制字符转义。
  // 零相对出边；消费方 src/registry.js、src/dispatchResolution.js（core 同层）、
  // src/application/laneProfile.js 与 src/commands/registry.js、doctor.js、lanes.js、
  // onboarding.js（下向 import），以及两个 scripts/ 入口。
  "src/safeText.js",
  "src/scorecard.js",
  "src/smoke.js",
  "src/transcript.js",
  "src/projectBuckets.js", // D2-②b：转录路径/分桶权威对（解析链消费 transcriptPathFor，同层 core）
  // 转录事件类型登记表（事件名与说明的唯一真值源）。放 src 顶层的理由：
  // transcript.js（core 同层）的写入侧序列化守卫零开销查表；scripts/gen-surface.mjs
  // （scripts 下向 import，不在扫描图内）渲染生成清单。零相对出边。
  "src/transcriptEvents.js",
  // R23-F/B 登记（2026-08-22）：同机全量验证串行化闸（verification lease）。
  // 零相对出边除一条 core 同层边：./machineGatePaths.js（2→2，机器级闸路径
  // SSOT）；其余 node:fs/path/crypto。消费方 deliveryVerification/runManager/
  // application 服务与 scripts/canonical-test.mjs 均为下向 import。
  "src/verificationGate.js",
  "src/waoDecisions.js",
  "src/waoDir.js",
  "src/waoHandoff.js",
  "src/waoStage.js",
]));

const ADAPTER_DIRS = Object.freeze(["src/mcp/", "src/commands/"]);

// core(2) 的 src 子目录成员（显式冻结）。会审返工（2026-08-15，coder_low 反例）：
// 取消"未识别子目录自动归 core"——新子目录静默归 core 可双向放过违例（更深
// 语义目录 import core 变 2→2 合法、更浅语义目录被 application import 变
// 1→2 合法）。未登记的新顶层文件或新子目录一律 fail-closed。
const CORE_DIRS = Object.freeze([
  // TD-410：src/runManager.js 的拆分目录（第 231 批：派发输入校验 dispatchInputs.js、
  // 隔离包含判定 isolationContainment.js、resume 清理 resumeCleanup.js、运行存储占用
  // 扫描 worktreeOccupancy.js；第 232 批：Run 类整类 run.js）。与 runManager.js
  // 同层（core），被 runManager.js 与 src/run/ 内部互消消费（动态 import 披露清单的
  // 三条边自第 232 批起随 Run 类记在 run.js 名下）。
  "src/run/",
]);

// 上向边白名单现为空（TD-122 归零：sessionReuse 经 CORE_MEMBERS 归 core，
// upward 2→0）；机制保留——未来合法上向例外须先改 docs SSOT 再回填本清单
// （冻结精确集合、双向 deepEqual、上限 12）。
const WHITELIST = Object.freeze([]);

const WHITELIST_HARD_CAP = 12;

// 字符串字面量相对动态 import() 的冻结披露清单（`${from} -> ${to}`）。
// 集合变大或变小都会红（deepEqual 双向相等）；新增合法动态依赖 = 显式扩单。
const DYNAMIC_DISCLOSED = Object.freeze([
  // src/commands/run.js:282/378/379 —— timeoutPolicy（shared）+ diagnosis/transcript（core）
  "src/commands/run.js -> src/application/timeoutPolicy.js",
  "src/commands/run.js -> src/diagnosis.js",
  "src/commands/run.js -> src/transcript.js",
  // src/commands/runs.js:187（migrate-projects --apply）+ src/commands/runsQuery.js:222
  //（runs list）—— runList（application）；src/commands/runsDeliveryReview.js:180/259
  // —— deliveryReviewProjection（application）。第 228 批（TD-410）拆分后按新家登记。
  "src/commands/runs.js -> src/application/runList.js",
  "src/commands/runsQuery.js -> src/application/runList.js",
  "src/commands/runsDeliveryReview.js -> src/application/deliveryReviewProjection.js",
  // src/commands/stop.js:43 —— runStop（application）
  "src/commands/stop.js -> src/application/runStop.js",
  // src/frictionLog.js:52 —— diagnosis（core 同层）
  "src/frictionLog.js -> src/diagnosis.js",
  // src/run/run.js（第 232 批 TD-410：Run 类拆出后随代码走）——timeoutPolicy/
  // processStopVerify（shared）+ serveStopVerify（backends）
  "src/run/run.js -> src/application/processStopVerify.js",
  "src/run/run.js -> src/application/timeoutPolicy.js",
  "src/commands/lifecycle.js -> src/application/timeoutPolicy.js",
  // b158a 修复二：resume 失败事实抽到 src/resumeFailureFact.js（静态 import
  // transcript/projectBuckets），backgroundRunner 不再动态 import transcript。
  // 0058（TD-254）：lineageClose 的转录/桶动态导入+runContinue 闭态检查+CLI 接线（全下向）。
  "src/application/lineageClose.js -> src/projectBuckets.js",
  "src/application/lineageClose.js -> src/transcript.js",
  "src/application/runContinue.js -> src/application/lineageClose.js",
  // 第 228 批（TD-410）：runs lifecycle 段拆出后，lineageClose/runSettle 的动态
  // 接线随 runsLifecycle.js（adapters→application 下向）。
  "src/commands/runsLifecycle.js -> src/application/lineageClose.js",
  // runs settle 结算出口：CLI 动态接线（adapters→application 下向）。
  "src/commands/runsLifecycle.js -> src/application/runSettle.js",
  "src/run/run.js -> src/backends/serveStopVerify.js",
]);

// ===== 第三方依赖收口（AGENTS.md 不变量 5）=====
//
// 不变量：生产运行时恰好两个 Owner 批准的第三方依赖——@modelcontextprotocol/sdk
// 与 zod，二者都只许在 src/mcp/** 使用；devDependencies 保持空。本守卫把它拆成
// 两道机器检查（真实树断言见文件末尾）：
//   1) package.json 的 dependencies 键集合恰为这两个名字；devDependencies 空/缺省。
//   2) src/ 下 src/mcp/ 以外的 .js 与 scripts/ 下的 .js/.mjs/.cjs 不得以三种写法
//      引用这两个包（含子路径）：静态 from、字面量动态 import()、require()。
//      注释里的提及不算（复用 stripComments）。模板字面量形式 import(`zod`) 与
//      变量驱动的 require(x) 静态不可见——与既有"变量驱动动态 import"盲区同族。
const APPROVED_RUNTIME_DEPENDENCIES = Object.freeze(["@modelcontextprotocol/sdk", "zod"]);

// 真实树现存命中的窄豁免（机制同 staticRunsGuard：文件 + trim 后整行文本相等；
// 条目失效即删——条目不再匹配任何行时守卫红）。当前唯一命中是 scripts/
// gen-surface.mjs —— 只读的开发期文档生成器（`npm run gen:surface`）：在
// os.tmpdir() 里起 in-memory MCP client 调 tools/list 渲染 docs/surface/*，
// 不派发、不写仓库、不在生产运行时。严格清零需要改造该脚本（删掉 SDK client
// 导入），超出本守卫的机械范围——新增/变更条目必须显式评审。
const THIRD_PARTY_IMPORT_WHITELIST = Object.freeze([
  {
    file: "scripts/gen-surface.mjs",
    line: 'const { Client } = await import("@modelcontextprotocol/sdk/client");',
    reason: "dev-only doc generator: in-memory MCP SDK client used read-only to call the live server's tools/list for docs/surface rendering; no dispatch, no persistent writes, not in the production runtime",
  },
  {
    file: "scripts/gen-surface.mjs",
    line: 'const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");',
    reason: "same dev-only doc generator: in-memory transport pair for the read-only tools/list dump; no dispatch, no persistent writes, not in the production runtime",
  },
]);

// require() 字面量（CJS 写法；动态 import 与静态 from 复用既有 STATIC_RE/DYNAMIC_RE）。
const REQUIRE_RE = /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;

// ===== 纯函数扫描器 =====

/**
 * 剥离行注释与块注释（含 JSDoc），保留字符串/模板字面量内容。
 * 长度与换行逐字节保持不变——匹配 offset 与原文行号严格一致。
 * 有限状态机（code/单引号/双引号/模板/行注释/块注释），非完整 parser
 * （见文件头盲区 4）。
 */
function stripComments(text) {
  const out = text.split("");
  let state = "code"; // code | line | block | squote | dquote | template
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
 * 静态 import/export-from 边（非锚定全文匹配，多行 import 必须命中）：
 * - 语句位置门槛 `(^|[;{}\n])[ \t]*`：import/export 关键字须在行首/缩进
 *   （或紧跟 ; { } 之后）——杀死字符串字面量内 "import ... from '...'" 伪装
 *   （关键词前是引号/字母，不满足分隔符+纯空白前置）。
 * - 子句空隙 `[^;`()]*?` 允许换行/花括号/逗号（多行 import 的换行在此通过），
 *   排除 ; ( ) ` 阻断跨语句与动态调用形态。
 * - `(?!\.)` 排除 import.meta。
 * 动态边（DYNAMIC_RE）：仅字符串字面量 specifier 的 import()；变量驱动的
 * import(url) 静态不可见（文件头盲区 1）。
 */
const STATIC_RE = /(^|[;{}\n])[ \t]*(?:import|export)\b(?!\.)[^;`()]*?\bfrom\s*['"]([^'"]+)['"]/g;
const DYNAMIC_RE = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) if (text[i] === "\n") line++;
  return line;
}

/** 相对 specifier 解析为仓库相对目标路径（posix 归一；反斜杠已在上游归一为 /）。 */
function resolveRelative(relPath, spec) {
  return posix.normalize(posix.join(posix.dirname(relPath), spec));
}

/** 提取单文件全部静态/动态边。relPath 为仓库相对路径（正斜杠）。 */
function extractEdges(text, relPath) {
  const code = stripComments(text);
  const toEdge = (spec, index) => {
    const isRelative = spec.startsWith("./") || spec.startsWith("../");
    return {
      spec,
      line: lineOf(code, index),
      relative: isRelative,
      to: isRelative ? resolveRelative(relPath, spec) : null,
    };
  };
  const staticEdges = [...code.matchAll(STATIC_RE)].map((m) => toEdge(m[2], m.index));
  const dynamicEdges = [...code.matchAll(DYNAMIC_RE)].map((m) => toEdge(m[1], m.index));
  return { staticEdges, dynamicEdges };
}

/**
 * 五桶分类。返回桶名或 null（= 不在任何清单 → fail-closed）。
 * 优先级：asset → shared（精确集合，先于 application 前缀）→ backends →
 * adapters（前缀+顶层集合）→ application（前缀内先 CORE_MEMBERS 归 core、
 * 再 SHARED_MEMBERS 归 shared、余归 application）→ core（顶层集合+其余
 * 子目录）→ null。
 */
function classifyPath(rel) {
  if (!rel.startsWith("src/")) return null;
  if (rel.startsWith(ASSET_PREFIX)) return "asset";
  if (SHARED_MEMBERS.has(rel)) return "shared";
  // Lead 裁定（2026-08-15）：src/hostAdapters/** 归 shared——出站宿主集成叶子
  // （codexMcpConfig 零相对依赖、头注释自陈不 import 任何层、唯一消费者
  // mcpWorkspaceActivation）。其名 "adapter" 指出站集成 Codex CLI，与 L4
  // "adapters"（入站外部面/入口）桶是两个概念。
  if (rel.startsWith("src/hostAdapters/") || rel.startsWith("src/platform/")) return "shared";
  if (rel.startsWith("src/backends/")) return "backends";
  if (ADAPTER_DIRS.some((p) => rel.startsWith(p))) return "adapters";
  if (ADAPTER_TOP.has(rel)) return "adapters";
  if (rel.startsWith("src/application/")) {
    return CORE_MEMBERS.has(rel) ? "core" : SHARED_MEMBERS.has(rel) ? "shared" : "application";
  }
  if (CORE_TOP.has(rel)) return "core";
  if (CORE_DIRS.some((p) => rel.startsWith(p))) return "core";
  return null; // 未登记的顶层文件或子目录 → fail-closed
}

function byFromTo(a, b) {
  if (a.from !== b.from) return a.from < b.from ? -1 : 1;
  if (a.to !== b.to) return a.to < b.to ? -1 : 1;
  return 0;
}

/**
 * 方向规则检查。violations：{code, from, to}，code ∈
 * upward | unclassified-source | unclassified-target | asset-edge。
 * 白名单过滤不在本纯函数内（守卫测试先取全部 upward 再对冻结白名单 deepEqual）。
 */
function checkEdges(edges) {
  const violations = [];
  for (const e of edges) {
    const src = classifyPath(e.from);
    const tgt = classifyPath(e.to);
    if (src === null) { violations.push({ code: "unclassified-source", from: e.from, to: e.to }); continue; }
    if (src === "asset" || tgt === "asset") { violations.push({ code: "asset-edge", from: e.from, to: e.to }); continue; }
    if (tgt === null) { violations.push({ code: "unclassified-target", from: e.from, to: e.to }); continue; }
    if (DEPTH[tgt] < DEPTH[src]) violations.push({ code: "upward", from: e.from, to: e.to });
  }
  return violations.sort((a, b) => {
    const k = byFromTo(a, b);
    return k !== 0 ? k : (a.code < b.code ? -1 : a.code > b.code ? 1 : 0);
  });
}

/** 实际集合 vs 冻结集合的双向差（deepEqual 之外给出可读的 extra/missing）。 */
function diffKeySets(actual, frozen) {
  const a = [...new Set(actual)].sort();
  const f = [...new Set(frozen)].sort();
  return {
    actualSorted: a,
    frozenSorted: f,
    extra: a.filter((x) => !f.includes(x)),
    missing: f.filter((x) => !a.includes(x)),
  };
}

/** 包名精确匹配或子路径：`@modelcontextprotocol/sdk/client`、`zod/v4` 都算。 */
function isForbiddenThirdPartySpecifier(spec) {
  return APPROVED_RUNTIME_DEPENDENCIES.some((pkg) => spec === pkg || spec.startsWith(`${pkg}/`));
}

/** 扫描面：src/ 下除 src/mcp/ 的 .js；scripts/ 下的 .js/.mjs/.cjs。 */
function isThirdPartyImportScanScope(rel) {
  if (rel.startsWith("src/")) return rel.endsWith(".js") && !rel.startsWith("src/mcp/");
  if (rel.startsWith("scripts/")) return /\.(?:js|mjs|cjs)$/.test(rel);
  return false;
}

/**
 * 纯函数：sources = [{ file: 仓库相对 posix 路径, text }]。
 * 返回 findings = [{ file, line, spec, form, whitelisted, reason? }]，按文件/行排序。
 * 三种写法：静态 from（含 export-from）、字面量动态 import()、require()；
 * 包名子路径同样命中；注释里的提及已被 stripComments 剥离（行号逐字节对齐）。
 */
function scanForbiddenThirdPartyImports(sources) {
  const findings = [];
  for (const { file, text } of sources) {
    if (!isThirdPartyImportScanScope(file)) continue;
    const code = stripComments(text);
    const lines = text.split(/\r?\n/);
    const push = (spec, index, form) => {
      if (!isForbiddenThirdPartySpecifier(spec)) return;
      const line = lineOf(code, index);
      const lineText = (lines[line - 1] ?? "").trim();
      const hit = THIRD_PARTY_IMPORT_WHITELIST.find((w) => w.file === file && w.line === lineText);
      findings.push({
        file, line, spec, form,
        whitelisted: Boolean(hit),
        reason: hit ? hit.reason : undefined,
      });
    };
    // STATIC_RE 的前缀组 `(^|[;{}\n])` 会吞掉语句前的换行/分号——行号要跳过
    // 前缀组，否则失败信息会指到上一行（本测试的"行号指向 import 语句本身"钉）。
    for (const m of code.matchAll(STATIC_RE)) push(m[2], m.index + m[1].length, "static-from");
    for (const m of code.matchAll(DYNAMIC_RE)) push(m[1], m.index, "dynamic-import");
    for (const m of code.matchAll(REQUIRE_RE)) push(m[1], m.index, "require");
  }
  return findings.sort((a, b) => {
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    return a.line - b.line;
  });
}

/** 失败信息：文件:行 + 写法 + 违规包名（定位到可修的那一行）。 */
function formatThirdPartyFinding(f) {
  return `${f.file}:${f.line} [${f.form}] ${f.spec}`;
}

// ===== 真实树 / 合成树扫描（同一扫描管线）=====

// M9-1-10 walkJs 范式扩展：剪枝 asset 桶目录；rel 反斜杠一律归一为 /。
async function walkJs(absDir, rootDir) {
  const out = [];
  const entries = await readdir(absDir, { withFileTypes: true });
  for (const e of entries) {
    const abs = join(absDir, e.name);
    const rel = relative(rootDir, abs).replace(/\\/g, "/");
    if (e.isDirectory()) {
      if (rel === "src/owner-dashboard") continue; // asset 桶：浏览器静态资产，不入 Node import 图
      out.push(...(await walkJs(abs, rootDir)));
    } else if (e.isFile() && e.name.endsWith(".js")) {
      out.push(abs);
    }
  }
  return out;
}

async function scanTree(root) {
  const filesAbs = await walkJs(join(root, "src"), root);
  const files = [];
  const edges = [];
  const dynamicEdges = [];
  const sharedSpecs = [];
  const seenStatic = new Set();
  const seenDynamic = new Set();
  for (const abs of filesAbs) {
    const rel = relative(root, abs).replace(/\\/g, "/");
    files.push(rel);
    const { staticEdges, dynamicEdges: dyn } = extractEdges(await readFile(abs, "utf8"), rel);
    for (const e of staticEdges) {
      if (!e.relative) continue;
      const key = `${rel} -> ${e.to}`;
      if (seenStatic.has(key)) continue;
      seenStatic.add(key);
      edges.push({ from: rel, to: e.to, spec: e.spec, line: e.line });
    }
    for (const e of dyn) {
      if (!e.relative) continue;
      const key = `${rel} -> ${e.to}`;
      if (seenDynamic.has(key)) continue;
      seenDynamic.add(key);
      dynamicEdges.push({ from: rel, to: e.to, spec: e.spec, line: e.line });
    }
    if (classifyPath(rel) === "shared") {
      for (const e of [...staticEdges, ...dyn]) sharedSpecs.push({ from: rel, spec: e.spec });
    }
  }
  files.sort();
  edges.sort(byFromTo);
  dynamicEdges.sort(byFromTo);
  return { files, edges, dynamicEdges, sharedSpecs };
}

/**
 * os.tmpdir() 合成树构建器（Windows 环境禁止 POSIX /tmp；显式绝对路径）。
 * files：{ 相对路径: 文件内容 }。返回 root，调用方 try/finally rmSync 清理。
 */
function buildTree(caseName, files) {
  const root = mkdtempSync(join(tmpdir(), `wao-layering-${caseName}-`));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return root;
}

function cleanupTree(root) {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}

// 真实树只扫一次，全部真实树断言共用同一快照。
const REAL = await scanTree(REPO_ROOT);

/**
 * 第三方依赖扫描面的一次性读取：src/**（含 owner-dashboard 静态资产——任务是
 * "src/ 下 src/mcp/ 以外的 .js"）+ scripts/**（递归；.js/.mjs/.cjs）。
 * 返回纯函数要求的 [{ file, text }]（按文件排序）。
 */
async function collectThirdPartyScanSources(root) {
  const out = [];
  async function walk(absDir) {
    const entries = await readdir(absDir, { withFileTypes: true });
    for (const e of entries) {
      const abs = join(absDir, e.name);
      if (e.isDirectory()) { await walk(abs); continue; }
      const rel = relative(root, abs).replace(/\\/g, "/");
      if (!isThirdPartyImportScanScope(rel)) continue;
      out.push({ file: rel, text: await readFile(abs, "utf8") });
    }
  }
  await walk(join(root, "src"));
  await walk(join(root, "scripts"));
  return out.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

const REAL_THIRD_PARTY = Object.freeze({
  pkg: JSON.parse(await readFile(join(REPO_ROOT, "package.json"), "utf8")),
  sources: await collectThirdPartyScanSources(REPO_ROOT),
});

// ===== 冻结清单自检 =====

test("冻结白名单形状：恰 0 条、reason 非空（机制保留）、上限 12", () => {
  assert.equal(WHITELIST.length, 0, "白名单是恰 0 条的冻结精确集合（docs SSOT；TD-122 归零）");
  assert.ok(WHITELIST.length <= WHITELIST_HARD_CAP, `白名单硬上限 ${WHITELIST_HARD_CAP}`);
  for (const w of WHITELIST) {
    assert.equal(typeof w.reason, "string");
    assert.ok(w.reason.trim().length > 0, `每条白名单必须携带非空 reason：${w.from} -> ${w.to}`);
    assert.equal(typeof w.from, "string");
    assert.equal(typeof w.to, "string");
  }
});

test("冻结清单互斥：顶层清单与 CORE_MEMBERS 两两不相交，shared 成员不与顶层清单重叠", () => {
  for (const set of [ADAPTER_TOP, CORE_TOP, SHARED_MEMBERS, CORE_MEMBERS]) {
    for (const rel of set) assert.ok(classifyPath(rel) !== null, `清单成员可分类：${rel}`);
  }
  const overlap = (a, b) => [...a].filter((x) => b.has(x));
  assert.deepEqual(overlap(ADAPTER_TOP, CORE_TOP), [], "adapters 顶层 ∩ core 顶层 = ∅");
  assert.deepEqual(overlap(ADAPTER_TOP, SHARED_MEMBERS), [], "adapters 顶层 ∩ shared = ∅");
  assert.deepEqual(overlap(CORE_TOP, SHARED_MEMBERS), [], "core 顶层 ∩ shared = ∅");
  assert.deepEqual(overlap(CORE_MEMBERS, SHARED_MEMBERS), [], "CORE_MEMBERS ∩ shared = ∅");
  assert.deepEqual(overlap(CORE_MEMBERS, ADAPTER_TOP), [], "CORE_MEMBERS ∩ adapters 顶层 = ∅");
  assert.deepEqual(overlap(CORE_MEMBERS, CORE_TOP), [], "CORE_MEMBERS ∩ core 顶层 = ∅");
  assert.equal(classifyPath("src/application/sessionReuse.js"), "core", "CORE_MEMBERS 成员可分类且归 core（TD-122）");
  // shared 中 application 内的成员必须先于 application 前缀命中（分类优先级生效）。
  for (const rel of SHARED_MEMBERS) {
    if (rel.startsWith("src/application/")) {
      assert.equal(classifyPath(rel), "shared", `application 内 shared 成员归 shared 桶：${rel}`);
    }
  }
});

// TD-122 有牙性两档之纯函数档：移除 classifyPath 的 CORE_MEMBERS 分支后，
// sessionReuse 回 application 桶，本测试红（分类断言 + registry→sessionReuse
// 变 upward）。真实树档见下方真实树守卫的结构因果注释。
test("有牙（纯函数）：CORE_MEMBERS 使 sessionReuse 归 core，合成 registry→sessionReuse 边零违例", () => {
  assert.equal(classifyPath("src/application/sessionReuse.js"), "core",
    "CORE_MEMBERS 精确例外生效：sessionReuse 归 core 而非 application（TD-122）");
  const edges = [{ from: "src/registry.js", to: "src/application/sessionReuse.js" }];
  assert.deepEqual(checkEdges(edges), [], "core 顶层 → CORE_MEMBERS 成员：同层合法，零违例");
});

// ===== 突变/阴性测试（合成树 + 纯函数，不碰真实树）=====

test("突变 a：合成 core 文件新增单行上向 import → 违例", async () => {
  const root = buildTree("mut-a", {
    "src/registry.js": `import { serve } from "./application/service.js";\nexport { serve };\n`,
  });
  try {
    const scan = await scanTree(root);
    assert.equal(scan.edges.length, 1, "合成上向边被提取");
    const v = checkEdges(scan.edges);
    assert.equal(v.length, 1);
    assert.equal(v[0].code, "upward", "core(2) -> application(1) 是上向违例");
    assert.equal(v[0].from, "src/registry.js");
    assert.equal(v[0].to, "src/application/service.js");
  } finally {
    cleanupTree(root);
  }
});

test("突变 b：合成多行上向 import（from 子句独占收尾行）→ 违例", async () => {
  // 真实锚点形态：src/ownerDashboardServer.js:38-46 —— 行首 ^import 锚定会漏。
  const root = buildTree("mut-b", {
    "src/registry.js": [
      "import {",
      "  serve,",
      "  listen,",
      "} from \"./application/service.js\";",
      "export { serve, listen };",
      "",
    ].join("\n"),
  });
  try {
    const scan = await scanTree(root);
    assert.equal(scan.edges.length, 1, "多行 import 的 from 收尾行形态必须命中（既有盲区类）");
    const v = checkEdges(scan.edges);
    assert.equal(v.length, 1);
    assert.equal(v[0].code, "upward");
    assert.equal(v[0].to, "src/application/service.js");
  } finally {
    cleanupTree(root);
  }
});

test("突变 c：export ... from 上向 re-export → 违例", async () => {
  const root = buildTree("mut-c", {
    "src/transcript.js": `export { serve } from "./application/service.js";\n`,
  });
  try {
    const scan = await scanTree(root);
    assert.equal(scan.edges.length, 1, "export-from 边被提取");
    const v = checkEdges(scan.edges);
    assert.equal(v.length, 1);
    assert.equal(v[0].code, "upward");
  } finally {
    cleanupTree(root);
  }
});

test("突变 d：JSDoc 类型引用 import(\"../x.js\") 不进入任何列表", () => {
  const jsdoc = [
    "/**",
    " * @returns {import(\"../application/service.js\")} typed view",
    " */",
    "export function f() { return null; }",
    "",
  ].join("\n");
  const { staticEdges, dynamicEdges } = extractEdges(jsdoc, "src/transcript.js");
  assert.deepEqual(staticEdges, [], "JSDoc 不产静态边");
  assert.deepEqual(dynamicEdges, [], "JSDoc 不产动态边（注释剥离生效）");
  // 代码体保留（剥离只清注释，不动代码）。
  assert.ok(stripComments(jsdoc).includes("export function f()"));
  // 真实树佐证：src/mcp/server.js:2576 的 JSDoc import(...) 不在披露清单
  // （由真实树动态 deepEqual 全等一并锁定）。
});

test("突变 e：普通字符串字面量含 from './x' 字样 → 不误报", () => {
  const text = [
    "const note = \"copy from './x.js' verbatim\";",
    "const s2 = 'see import from \"./y.js\" docs';",
    "const code = `docs say: import z from \"../application/service.js\";`;",
    "",
  ].join("\n");
  const { staticEdges, dynamicEdges } = extractEdges(text, "src/registry.js");
  assert.deepEqual(staticEdges, [], "字符串内容不产边（语句位置门槛杀死关键词伪装）");
  assert.deepEqual(dynamicEdges, []);
});

test("突变 f：合成 src 顶层不在任何清单的文件 → fail-closed 红", async () => {
  // import 本身方向合法（core→core 下向），但源文件不在任何冻结清单 → 红。
  const root = buildTree("mut-f", {
    "src/unlistedNewModule.js": `import { readTranscript } from "./transcript.js";\nexport { readTranscript };\n`,
  });
  try {
    const scan = await scanTree(root);
    assert.equal(scan.files.length, 1);
    assert.equal(classifyPath("src/unlistedNewModule.js"), null, "未登记顶层文件分类为 null");
    const v = checkEdges(scan.edges);
    assert.equal(v.length, 1);
    assert.equal(v[0].code, "unclassified-source", "fail-closed：方向合法也不能放过未登记桶");
    assert.equal(v[0].from, "src/unlistedNewModule.js");
  } finally {
    cleanupTree(root);
  }
});

test("突变 f2：合成 src 新子目录（未登记 CORE_DIRS）→ fail-closed 红", async () => {
  // 会审返工（2026-08-15）：auto-core 取消后，未登记子目录与顶层文件同规则。
  const root = buildTree("mut-f2", {
    "src/newIntegration/thing.js": `import { readTranscript } from "../transcript.js";\nexport { readTranscript };\n`,
  });
  try {
    const scan = await scanTree(root);
    assert.equal(classifyPath("src/newIntegration/thing.js"), null, "未登记子目录分类为 null");
    const v = checkEdges(scan.edges);
    assert.equal(v.length, 1);
    assert.equal(v[0].code, "unclassified-source", "新子目录即使边方向合法也 fail-closed");
  } finally {
    cleanupTree(root);
  }
});

test("突变 g：合成新增相对字面量动态 import → 不在 DYNAMIC_DISCLOSED，红", async () => {
  // 方向本身合法（core→backends 下向）——红只能来自披露清单精确集合。
  const root = buildTree("mut-g", {
    "src/registry.js": [
      "export async function go() {",
      "  return import(\"./backends/thing.js\");",
      "}",
      "",
    ].join("\n"),
  });
  try {
    const scan = await scanTree(root);
    assert.deepEqual(checkEdges(scan.dynamicEdges), [], "方向规则对动态边同样生效且此处合法");
    const actual = scan.dynamicEdges.map((e) => `${e.from} -> ${e.to}`);
    const diff = diffKeySets(actual, DYNAMIC_DISCLOSED);
    // 合成树上冻结清单自然不满足（missing 非空）；本突变只证明 extra 判红路径。
    assert.deepEqual(diff.extra, ["src/registry.js -> src/backends/thing.js"], "新增未披露动态边 = extra");
  } finally {
    cleanupTree(root);
  }
});

test("突变 g2：上向动态 import 同样吃方向规则（纯函数）", () => {
  const text = `export async function f() { return import("../application/service.js"); }\n`;
  const { dynamicEdges } = extractEdges(text, "src/backends/factory.js");
  assert.equal(dynamicEdges.length, 1, "字面量动态边被提取");
  const v = checkEdges(dynamicEdges.map((e) => ({ from: "src/backends/factory.js", to: e.to })));
  assert.equal(v.length, 1);
  assert.equal(v[0].code, "upward", "backends(3) -> application(1) 动态上向违例");
});

test("突变 i（纯函数）：注释内的 from 伪装边不进入列表", () => {
  // 真实锚点形态：src/cli.js:49 与 src/commands/shared.js:10 的注释里都有
  // `from "../src/cli.js"` 字样——注释过滤在真实树上是承重构件，不是理论。
  const text = [
    "// cli.js re-export 以保持 test/cli.test.js 的 `from \"../src/cli.js\"` 导入行不变。",
    "import { readFile } from \"node:fs/promises\";",
    "",
  ].join("\n");
  const { staticEdges } = extractEdges(text, "src/commands/shared.js");
  assert.equal(staticEdges.length, 1, "只有真实 import 命中");
  assert.equal(staticEdges[0].spec, "node:fs/promises");
  assert.equal(staticEdges[0].relative, false, "node: 前缀不入相对边集");
});

// ===== AGENTS.md 不变量 5：第三方依赖收口（纯函数档）=====

test("有牙（纯函数）：src/ 别处 import zod 的样例红——失败信息带文件与行号", () => {
  const findings = scanForbiddenThirdPartyImports([
    {
      file: "src/application/service.js",
      text: [
        "// zod is confined to the MCP layer (comment mention does not count)",
        'import { z } from "zod";',
        "export { z };",
        "",
      ].join("\n"),
    },
  ]);
  assert.equal(findings.length, 1, "src/ 非 mcp 文件 import zod 必须命中");
  assert.deepEqual(findings[0], {
    file: "src/application/service.js",
    line: 2,
    spec: "zod",
    form: "static-from",
    whitelisted: false,
    reason: undefined,
  }, "行号指向 import 语句本身（注释行不算）");
  assert.equal(
    formatThirdPartyFinding(findings[0]),
    "src/application/service.js:2 [static-from] zod",
    "失败信息必须写清哪个文件哪一行",
  );
});

test("有牙（纯函数）：动态 import()/require()/子路径都命中；注释提及、src/mcp 内与扫描面外不命中", () => {
  const findings = scanForbiddenThirdPartyImports([
    { file: "src/registry.js", text: 'const sdk = await import("@modelcontextprotocol/sdk/client");\n' },
    { file: "scripts/tool.cjs", text: 'const z = require("zod");\n' },
    { file: "scripts/helper.mjs", text: 'export { z } from "zod/v4";\n' },
    { file: "src/mcp/server.js", text: 'import { z } from "zod";\nimport { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";\n' },
    { file: "src/application/notes.js", text: '// import { z } from "zod";\n/* require("@modelcontextprotocol/sdk/client") */\nconst x = 1;\n' },
    { file: "test/fixtures/sample.js", text: 'import { z } from "zod";\n' },
    { file: "src/mcp/notes.txt", text: 'from "zod"\n' },
  ]);
  assert.deepEqual(findings.map((f) => [f.file, f.line, f.form, f.spec, f.whitelisted]), [
    ["scripts/helper.mjs", 1, "static-from", "zod/v4", false],
    ["scripts/tool.cjs", 1, "require", "zod", false],
    ["src/registry.js", 1, "dynamic-import", "@modelcontextprotocol/sdk/client", false],
  ], "三种写法 + 子路径命中；src/mcp/**、注释提及、test/ 与非常规扩展名不在扫描面");
});

// ===== 真实树守卫 =====

test("真实树：上向边集为空（TD-122 归零，与空白名单排序后 deepEqual 全等）", () => {
  const all = checkEdges(REAL.edges);
  const upward = all.filter((v) => v.code === "upward").map((v) => ({ from: v.from, to: v.to })).sort(byFromTo);
  const frozen = WHITELIST.map((w) => ({ from: w.from, to: w.to })).sort(byFromTo);
  assert.deepEqual(upward, frozen, "上向边集与白名单双向全等（变少也红）");
  assert.deepEqual(upward, [], "真实树上向边恰 0 条（TD-122 归零；变多也红）");
  assert.equal(upward.length, WHITELIST.length);
  assert.equal(upward.length, 0, "真实树当前恰 0 条上向边（= 冻结白名单；变少也红语义不变）");
  // 结构因果（TD-122 有牙性）：若移除 classifyPath 的 CORE_MEMBERS 分支，
  // sessionReuse 回 application，真实树 upward 恰为 registry/runManager 两条 ≠ []，本断言红。
});

test("真实树：fail-closed 生效——每个扫描文件都归桶，无 unclassified/asset 违例", () => {
  // 任何被扫描文件不在五桶 → 红（含新顶层文件）；目标逃出 src/ 或指向 asset 也红。
  const unclassified = REAL.files.filter((rel) => {
    const b = classifyPath(rel);
    return b === null || b === "asset";
  });
  assert.deepEqual(unclassified, [], "src 下每个 .js 文件（除 asset 桶）都必须落入五桶之一");
  const structural = checkEdges(REAL.edges).filter((v) => v.code !== "upward");
  assert.deepEqual(
    structural.map((v) => v.code),
    [],
    "无 unclassified-source / unclassified-target / asset-edge 违例",
  );
});

test("真实树：字面量相对动态 import 与冻结披露清单双向 deepEqual，且全部方向合法", () => {
  const actual = REAL.dynamicEdges.map((e) => `${e.from} -> ${e.to}`);
  const diff = diffKeySets(actual, DYNAMIC_DISCLOSED);
  assert.deepEqual(diff.actualSorted, diff.frozenSorted, "动态披露清单双向全等（变大变小都红）");
  assert.deepEqual(diff.extra, []);
  assert.deepEqual(diff.missing, []);
  // 方向规则对动态边同样生效（任务 spec #4）。
  assert.deepEqual(checkEdges(REAL.dynamicEdges), [], "全部披露动态边方向合法");
});

test("真实树：shared 成员全部出边只指向 node: 或 shared（零上向、零横跨）", () => {
  const bad = [];
  for (const { from, spec } of REAL.sharedSpecs) {
    if (spec.startsWith("node:")) continue;
    if (spec.startsWith("./") || spec.startsWith("../")) {
      const to = resolveRelative(from, spec);
      if (classifyPath(to) !== "shared") bad.push({ from, spec, resolved: to });
    } else {
      bad.push({ from, spec, reason: "bare-specifier" }); // 裸包名出边（shared 应零依赖）
    }
  }
  assert.deepEqual(bad, [], "shared 是最深桶：任何相对非 shared 目标或裸包名都红");
});

test("真实树：asset 排除生效——owner-dashboard 磁盘存在但不入扫描集", () => {
  assert.ok(existsSync(join(REPO_ROOT, "src", "owner-dashboard", "v2", "app.js")), "asset 文件真实存在");
  assert.ok(!REAL.files.includes("src/owner-dashboard/v2/app.js"), "asset 桶不进扫描集");
  assert.ok(REAL.files.every((rel) => !rel.startsWith(ASSET_PREFIX)), "扫描集无任何 owner-dashboard 路径");
});

// ===== AGENTS.md 不变量 5：第三方依赖收口（真实树档）=====

test("AGENTS.md 不变量 5：package.json dependencies 恰为批准的两个包，devDependencies 为空", () => {
  assert.deepEqual(
    Object.keys(REAL_THIRD_PARTY.pkg.dependencies ?? {}).sort(),
    [...APPROVED_RUNTIME_DEPENDENCIES].sort(),
    "生产依赖必须恰为 @modelcontextprotocol/sdk + zod（新增第三方依赖须 Owner 批准）",
  );
  assert.deepEqual(
    Object.keys(REAL_THIRD_PARTY.pkg.devDependencies ?? {}),
    [],
    "devDependencies 必须为空或缺省（引入开发工具链须 Owner 批准）",
  );
});

test("AGENTS.md 不变量 5：src/ 非 mcp 与 scripts/ 零未豁免的 SDK/zod 引用（失败带文件:行；豁免条目新鲜）", () => {
  assert.ok(
    REAL_THIRD_PARTY.sources.length > 100,
    `第三方依赖扫描面异常（${REAL_THIRD_PARTY.sources.length} 个文件）`,
  );
  const findings = scanForbiddenThirdPartyImports(REAL_THIRD_PARTY.sources);
  assert.deepEqual(
    findings.filter((f) => !f.whitelisted).map(formatThirdPartyFinding),
    [],
    "第三方包只许出现在 src/mcp/**：src/ 其余 .js 与 scripts/ 的 .js/.mjs/.cjs 不得以静态 from / 动态 import() / require() 引用这两个包（含子路径）",
  );
  // 豁免必须真的在用：条目不再匹配任何行 → 红（引用已移除/重构时删掉条目，
  // 让"0 豁免"语义恢复）。
  for (const w of THIRD_PARTY_IMPORT_WHITELIST) {
    const src = REAL_THIRD_PARTY.sources.find((s) => s.file === w.file);
    assert.ok(src, `豁免条目文件不存在：${w.file}`);
    assert.ok(
      src.text.split(/\r?\n/).some((l) => l.trim() === w.line),
      `豁免条目不再匹配任何行：${w.file} —— 引用已移除/重构，删掉条目让 0 豁免语义恢复`,
    );
  }
  // 真实树命中集恰为豁免条目本身：新增命中会先撞上面的空数组断言；这条同时
  // 防止"豁免条目多于真实引用"被静默累积（新鲜度已逐条覆盖，此处收紧总数）。
  assert.equal(
    findings.length,
    THIRD_PARTY_IMPORT_WHITELIST.length,
    "真实树命中数应恰为豁免条目数；任何新命中必须显式评审而非默认豁免",
  );
});
