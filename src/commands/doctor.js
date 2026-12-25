// src/commands/doctor.js
//
// TD-98 阶段 2d：doctor 命令族从 cli.js 拆出（行为不变，纯搬迁）。
// Round 5 Bundle R5-B：doctor 升级——scoped 检查（按 registry 保留 worker 收窄）、
// 分级 verdict（HEALTHY/DEGRADED/BROKEN）、每条 FAIL/WARN 附 run: 修复提示（只打印
// 永不执行）、JSON 加性强化（schemaVersion/advisory/status/severity/fix）、
// --warn-as-error（CI opt-in，独立于 --strict）。
// Round 8 R8-2：新增 registry cwd 存在性 WARN（advisory）。存在性是机器状态
// （环境类检查），地盘在 doctor，不进 `registry validate`（validate 的范围见 CLI
// help）。判定本体复用 runManager SSOT 的
// probePredictedDispatchCwd（与 assertExistingDispatchCwd 同一 path.resolve +
// statSync 目录判定路径，本文件不写第三份判定逻辑）。
// Round 8 R8-C（C-8/C-10）：cwd === "." 的 worker 出 INFO（R8-1 去占位化的
// 静默落点提示——不计 DEGRADED）；WARN detail 补 run: 子句并对 sessionReuse
// worker 区分实际先发的拒因（SessionReuseWorkspaceRequiredError）。
// R9（决策 0023）：新增条件 INFO panel_readiness（已配置面的三席会审就绪，
// 三席齐备静默；registry 缺位沿 U1 INFO 跳过模式）——advisory，不计 DEGRADED。
// 0065（0045 §1.2 终局）：席位角色维退役——分级改车道多样性口径（候选=全部
// 归一化有效条目；族系多样性为主提示）；静默条件=three_seat 且已知族系 ≥2
// ——三席全同族仍打印（假全清防线从"零对抗席"平移到"零跨族"）。
//
// 命令族：wao doctor [--strict] [--warn-as-error] [--format json] [--registry FILE] [--cwd DIR]
//
// advisory 定位铁律：doctor 永远只是建议性报告，不是任何使用门禁——本模块改的是
// 呈现与信噪比，不是把它变成闸门。verdict 行自带"（advisory，非门禁）"标注。
//
// 依赖：
//   - 外部模块：../waoDir.js（validateWaoDir/getWaoDir/getWaoStateDir）、
//     ../projectIdentity.js（mainWorktreeRoot——决定 0111 的链接工作树重定向）
//   - 共享工具：./shared.js（parseOptions/resolveTargetCwd）
//   - Node 受支持区间（TD-40）：../nodeVersionGuard.js（与 cli.js / backgroundRunner.js 同一实现）
//   - 凭据读取（M11-7 复用，禁止第二份注册表读取）：../application/credentialReadiness.js
//     （resolveCredentialEnv——process.env → Windows User 作用域回退 + requiredCredentialNames）
//   - cwd 存在性判定（R8-2 复用 R7-AB SSOT）：../run/dispatchInputs.js
//     （probePredictedDispatchCwd——assertExistingDispatchCwd 的非抛出探针形态；
//     经 ../runManager.js 转出）
//   - backend 能力解析（R8-2 与 R7 派发门同一能力键）：../backends/factory.js
//     （backendFor——构造无副作用，仅读 preflightInvocation 能力标记；
//     commands→backends 下向边，precedent：./shared.js 同款 import）
//   - OAuth 临时目录报数（TD-223 dry-run）：../application/oauthDirSweep.js
//     （sweepClaudeOauthDirs——本检查只 dry-run 报数，doctor 永不执行删除）
//   - node built-in：fs（existsSync/readdirSync/statSync）、fs/promises（readFile）、
//     path（resolve/join/dirname）、url（fileURLToPath）、child_process（spawnSync/execSync）、
//     os（homedir/tmpdir）
//
// 本模块内部 helper：_doctorParseSmoke、whichCli（均为 doctor 专用，随 doctor
// 族搬迁）。

import { existsSync, readdirSync, statSync, readFileSync, lstatSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve, join, dirname, sep, isAbsolute, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
// TD-191⑥：安装权威如实化探测消费版本单一来源（决定 0038）。
import { WAO_VERSION } from "../version.js";
// TD-40：Node 受支持区间判定（与 cli.js / backgroundRunner.js 同一实现）。
import { checkNodeVersion } from "../nodeVersionGuard.js";
import { gitChildEnv } from "../delivery.js";

import { validateWaoDir, getWaoDir, getWaoStateDir } from "../waoDir.js";
import { mainWorktreeRoot } from "../projectIdentity.js";
import { parseOptions, resolveTargetCwd, lanesDocForCall } from "./shared.js";
import { shellEnvHint } from "./key.js";
// 0065：panel 行归一化门（与 onboarding 已配置面同口径——sol P1）。
// 会审修复批（2026-10-28）：registry 条目校验复用 KNOWN_BACKENDS + normalizeAgent
//（与派发 readRegistry().getAgent 同一实现——doctor 不得把派发会拒的条目判 HEALTHY）。
import { normalizeAgent, KNOWN_BACKENDS, registryFromDoc, makeLaneFactsHandle, validateRegistryBlocks } from "../registry.js";
// 复核席第三轮（2026-10-28）：registry 键名合法性判定复用 canonicalAgentId SSOT
//（与 normalizeAgent 的 id 校验同源——doctor 不写第二份字母表）。
import { isValidCanonicalAgentId } from "../canonicalAgentId.js";
// TD-318: registry 解析报错不带源文本（safeJsonParse）；文本输出的 name/detail
// 拼配置来源值（未知 backend、cwd/binary 路径、env 名），先过控制字符转义——
// 值里的换行不能再伪造一行检查结果。--format json 不变（JSON.stringify 自带转义）。
import { safeJsonParse, escapeControlChars } from "../safeText.js";
// R8-2：cwd 存在性判定复用 R7-AB 的 runManager SSOT（adapters→core 下向边）。
import { probePredictedDispatchCwd, backendRequiresExistingDispatchCwd } from "../runManager.js";
// R8-2：与 R7 两层派发门同一能力键收窄——backendFor 构造无副作用
// （runDispatch.js 同款用法），仅探测 preflightInvocation / requiresExistingDispatchCwd 能力标记。
import { backendFor } from "../backends/factory.js";
// M11-7：Windows User 作用域 env 读取复用 credentialReadiness（HKCU\Environment 精确
// 名单、注入式 reader、5s 超时）——本文件不写第二份注册表读取。
// requiredCredentialNames 是"worker 声明了哪些必需 key env 名"的 SSOT（envPolicy.js）。
// 决定 0074：kimiHome 车道 token 文件体检复用 credentialReadiness 的单一判定
//（lead_preflight workers 取值 / wao lanes 探测 / 派发侧拒绝同源）。
import { resolveCredentialEnv, requiredCredentialNames, readWindowsEnvScoped, aggregateCredentialSources, kimiHomeTokenFileState } from "../application/credentialReadiness.js";
// TD-229：native OAuth 通道长期令牌名（envPolicy SSOT——doctor 只报模式与来源，
// 值不回显）。kimiServerTokenFile：kimiHome 车道 token 文件路径（决定 0074 SSOT）。
import { CLAUDE_OAUTH_TOKEN_ENV, kimiServerTokenFile } from "../envPolicy.js";
// R6-C3（P2-4）：backend→CLI 探测映射收敛到 backendCliMap.js 单一权威表。
// BACKEND_OWN_READINESS：无 PATH CLI 但 doctor 自有就绪检查的 backend（zcode/
// kimi-web）——不进"无法映射"的 backend_map WARN 面。
import { BACKEND_CLI, BACKEND_OWN_READINESS } from "../application/backendCliMap.js";
// R9（决策 0023）：三席会审就绪分级（已配置面）。分级推导与六态映射的单一实现
// 在 application/panelReadiness.js（onboarding 共用同一份）——本文件只
// 包装输入行（registry agents + 本命令既有的 CLI/key 探测事实），禁止在此重算分级。
// 0065：panelReadiness 多样性口径（席位角色维已退役——行不再带 seatRole）。
import { assessPanelReadiness, deriveReadyState } from "../application/panelReadiness.js";
// R9：doctor INFO 文案与 waoStage 的 skip 码闭集对账（同一 SSOT import，禁值指纹）。
import { PANEL_SKIP_REASONS } from "../waoStage.js";
import { LOAD_BEARING_ENV_BY_BACKEND, resolveLoadBearingEnvFull } from "../application/loadBearingEnv.js";
// worker 纯净体检（本批）与就绪探测同一工厂：workerPurityAdviceFor 是可选
// 后端能力查询（判定本体在各后端的能力实现体，共享层不出现后端身份串）。
import { probeMachineWiring, workerPurityAdviceFor } from "../backends/factory.js";
import { readWindowsUserEnv as readWindowsUserEnvValue } from "../application/credentialReadiness.js";
// TD-223（2026-10-07）：OAuth 临时目录报数复用 sweep 模块 dry-run（判定规则单一
// 实现；doctor 只报数，永不执行删除）。
import { sweepClaudeOauthDirs } from "../application/oauthDirSweep.js";
// 决定 0107：技能槽位盘点（按宿主表 skillSlot 逐槽位、按槽位路径去重；状态闭集
// 与 link/unlink 共用 skillLink.js 同一份实现——本文件不写第三份状态判定）。
// SKILL_LINK_NAME：槽位里 wao 链接的名字（alsoReads 判定复用同一份，不写第二份字面量）。
import { skillSlotInventory, SKILL_LINK_NAME } from "../application/skillLink.js";
// 本批：absent 槽位升级 WARN 的注册探测复用 mcp status 全宿主一览的同一实现
// hostRegistrationState（注册判定唯一出处：文件式宿主只读探测；autoBind 宿主的
// "项目绑定或用户级注册"合并也只在那一份）——不另写第二份合并。
import { hostRegistrationState } from "../application/mcpWorkspaceActivation.js";
// alsoReads 判定需要按宿主 id 找描述符（hostAdapters 下向边；commands/skill.js 同款）。
import { findHostDescriptor } from "../hostAdapters/hostDescriptors.js";
// 第 254 批：binary 在 %LOCALAPPDATA% 下（MSIX 打包宿主会重定向进应用包）的 INFO 判定
// 与诊断的 spawn ENOENT 判读共用同一份路径比较（core 下向 import）。
import { isPathUnderLocalAppData } from "../diagnosis.js";

// 0065（0045 §1.2 终局）：0062 B9 乙′的 seatRole 漂移指针行整段删除（席位声明
// 退役，无可比对对象——0065 决定档 supersession 记录）。

// TD-95 #11 --strict：JS parse smoke（防注释崩溃漏到运行时，复盘 #3 教训）。
// 对 src/*.js 跑 node --check。doctor --strict 时调用。
function _doctorParseSmoke() {
  const srcDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src");
  if (!existsSync(srcDir)) return { pass: true, detail: "src/ 不存在（跳过 parse smoke）" };
  const failures = [];
  const collectJs = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry.startsWith(".")) continue;
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) collectJs(full);
      else if (entry.endsWith(".js")) {
        const result = spawnSync(process.execPath, ["--check", full], { encoding: "utf8", timeout: 10_000 });
        if (result.status !== 0) failures.push(full.replace(srcDir + sep, ""));
      }
    }
  };
  collectJs(srcDir);
  if (failures.length === 0) return { pass: true, detail: `src/ 所有 .js 解析通过` };
  return { pass: false, detail: `${failures.length} 个文件解析失败: ${failures.join(", ")}` };
}

/** 检查 CLI 是否在 PATH（where/which）。*/
async function whichCli(name) {
  const { execSync } = await import("node:child_process");
  try {
    execSync(process.platform === "win32" ? `where ${name}` : `which ${name}`, { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 某宿主上 WAO MCP 的注册状态（hostRegistrationState 的四态）——absent 槽位
 * 升级 WARN 用。合并逻辑与 mcp status 全宿主一览同源（hostRegistrationState）；
 * 探测抛错 → "unknown"，绝不折算成未注册。
 */
async function defaultRegistrationProbe(hostId, cwd, homeDir) {
  try {
    return await hostRegistrationState(hostId, { cwd, home: homeDir });
  } catch {
    return "unknown";
  }
}

// ── worker 纯净模式（本批）──────────────────────────────────────────────────
//
// 另一批改动后，多数车道的 worker 一律不带使用者的个人技能（代码写死）；只有
// 两类车道取决于使用者自己的设置，doctor 在此如实体检（恒 INFO，见 5c/5d 纪律）：
//   - kimi-web：声明了私有 kimiHome（≠ 使用者默认 ~/.kimi-code）才停用个人技能；
//   - minimax-code：数据目录 config.yaml 的 skills.external.sources 三项个人
//     技能源全部 enabled: false 才不带。
// minimax 的 config.yaml 存着使用者的 API key——零泄漏纪律：解析只取那三项的
// 开关值，文件其余内容不回显、不进 detail/fix、不进错误信息；读不了或解析不出
// 按"没设"处理（同一条 INFO），不报错。

/**
 * 宿主任一技能目录（skillSlot.dir + alsoReads）下是否已有 wao-orchestrator——
 * 任意形态（junction/目录/文件，含断链，lstat 不穿透）都算"装了"。返回命中的
 * 目录名（相对主目录）或 null。
 */
function hostOwnsWaoSkillEntry(descriptor, homeDir) {
  for (const dir of [descriptor.skillSlot.dir, ...(descriptor.skillSlot.alsoReads ?? [])]) {
    try {
      lstatSync(join(homeDir, dir, SKILL_LINK_NAME));
      return dir;
    } catch { /* 不在这个目录（ENOENT 等）→ 看下一个 */ }
  }
  return null;
}

// backend → CLI 探测映射：单一权威表在 ../application/backendCliMap.js（R6-C3 收敛）。
// 无法映射（未列出）的 backend 由调用方 WARN（不静默）；例外 = BACKEND_OWN_READINESS
// 在册的 backend（zcode/kimi-web）——doctor 有自己的就绪检查覆盖，不是"无法映射"。

// 各 CLI 的官方安装方式（run: 修复提示用，只打印永不执行）。
const CLI_INSTALL_HINT = {
  claude: "npm install -g @anthropic-ai/claude-code",
  codex: "npm install -g @openai/codex",
  dsh: "安装 dsh CLI（deepseek-acp 线驱动上游 dsh --profile acp；见 docs/certification-runbook.md §DSH 通道）",
  agy: "安装 Google Antigravity 官方 CLI（官方安装器一次，再用 App 或 agy 登录一次；见 docs/usage/lanes.md「antigravity 车道的一次性启用」）",
};

// 0065（口径一致收口）：CLI 探测清单从 BACKEND_CLI 值域派生（去 null + 排序
// 确定性）——此前手抄四名漏 dsh，deepseek-acp 车道在 doctor 面恒"探测未知"
// （onboarding/lanes 面却正常探测——两面口径分叉，sol 会审"有效条目口径一致"
// 原则的探测侧补齐）。scoped 语义不变：无 worker 需要时 INFO 跳过。
const KNOWN_CLIS = [...new Set(Object.values(BACKEND_CLI).filter((c) => typeof c === "string"))].sort();

/**
 * 构造一条 doctor 检查项。既有字段（name/pass/detail/level）兼容保留；
 * 加性字段：status（ok|warn|info|fail，fail 仅当 pass=false）、severity（与 status 同值，
 * 排序含义 fail>warn>info>ok）、fix（FAIL/WARN/INFO 项的修复命令或指引——R8-C C-8
 * 起 INFO 也允许带 fix：cwd "." 的静默落点提示需要 --cwd 指引，但 INFO 不计入
 * verdict/退出码，advisory 定位不变；ok 项仍不带 fix）。
 */
function pushCheck(checks, { name, pass = true, level, detail, fix }) {
  const status = pass === false ? "fail" : (level ?? "ok");
  const check = { name, pass, level, status, severity: status, detail };
  if ((status === "fail" || status === "warn" || status === "info") && fix) {
    check.fix = fix;
  }
  checks.push(check);
}

/**
 * wao doctor：部署前/定期体检（advisory，非门禁）。按 registry 保留的 worker 收窄检查：
 * 只探测保留 worker 需要的 CLI、只查保留 worker 声明的凭据 env 名。
 * verdict 三值：HEALTHY（exit 0）/ DEGRADED(N warn)（exit 0，--warn-as-error 时 exit 1）/
 * BROKEN(N fail[, M warn])（exit 1）。
 */
export async function waoDoctorCommand(args, config) {
  const options = parseOptions(args);
  const cwd = resolveTargetCwd(options);
  const checks = [];
  // 主目录注入缝（config.homeDir）：worker 纯净检查的默认主目录比较、槽位盘点的
  // 注册探测与 installer 根探测共用——测试给临时目录，绝不读真实主目录。
  const doctorHome = config?.homeDir ?? homedir();
  // 缺 key 时的做法按系统分：`wao key set` 只支持 Windows（config.platform 是测试注入缝）。
  const windows = (config?.platform ?? process.platform) === "win32";

  // 1. Node 版本（受支持区间只在 src/nodeVersionGuard.js 判定——此处不复制版本规则）
  const nodeVerdict = checkNodeVersion(process.version);
  pushCheck(checks, {
    name: "node_version",
    pass: nodeVerdict.ok,
    detail: `Node ${process.versions.node}`,
    fix: nodeVerdict.ok ? undefined : `${nodeVerdict.reason}；用 npm run cli（scripts/wao-node.cjs 启动器）选支持版本`,
  });

  // 2. registry 读取三态：ok（有 agents 表）/ missing / parse。missing/parse 走回退
  //    （不退回全量 FAIL）：CLI/key 全部 INFO 跳过，只保留 node_version/.wao/invocation_method。
  const registryPath = resolve(options.registry ?? config.registry);
  let registryOk = false;
  let registryAgents = {};
  // 整份注册表文档（两块）——合成器与退役覆盖诊断都要它，不只 agents。
  let registryDoc = null;
  if (existsSync(registryPath)) {
    try {
      const raw = await readFile(registryPath, "utf8");
      // TD-318: 安全解析——V8 报错自带源文本片段，旧实现把 registry 原文拼进
      // registry_loads detail。新错误只有固定文案 + 行列号（src/safeText.js，
      // readRegistry/registry validate 同一实现）。
      const reg = safeJsonParse(raw, "registry 文件");
      registryDoc = reg;
      registryAgents = reg.agents ?? {};
      registryOk = true;
    } catch (error) {
      // R5 审计 P0-1：文件存在但解析失败 ≠ onboarding 前的正常初态——那是"坏了"，
      // 不得与健康态同列 INFO 让 verdict 说 HEALTHY（假绿灯）。至少 WARN（→ DEGRADED）。
      // registry_loads 恒在场（P2-1：所有路径都有该检查项，消费者形状稳定）。
      pushCheck(checks, {
        name: "registry_loads",
        pass: true,
        level: "warn",
        detail: `agents.json 存在但解析失败——${error.message}（CLI/key 检查跳过）`,
        fix: "npm run cli -- registry validate --registry config/agents.json 定位后修复",
      });
    }
  } else {
    pushCheck(checks, {
      name: "registry",
      pass: true,
      level: "info",
      detail: "config/agents.json 不存在——先跑 npm run cli -- wao onboarding --agent <id> --apply",
    });
    // P2-1：missing 路径同样保持 registry_loads 在场（INFO），形状与 parse-ok 路径一致。
    pushCheck(checks, {
      name: "registry_loads",
      pass: true,
      level: "info",
      detail: "agents.json 不存在（onboarding 前正常初态）",
    });
  }

  // 2a. 非法 id 分流（复核席第三轮 2026-10-28）：registry 的原始键名若不是合法
  //     agent id（如含换行或敏感串），此前会被原样拼进 registry_entry_<id> /
  //     cwd_<id> / backend_map_<id> / zcode_binary_<id> 等检查名与 detail——敏感串
  //     进输出，换行还能在文本输出里伪造一行检查。仓库对非法 id 的既定做法是
  //     绝不回显（normalizeAgent 抛固定文案；preflight workers 的
  //     projectRegistryIssues 投影成 agentId: null）。此处先行分流：合法 id 的
  //     条目进入后续全部检查；非法 id 的条目不进任何逐 worker 检查（条目校验、
  //     CLI/key、cwd、binary、承重 env、OAuth、panel——派发对它们本就会拒，
  //     getAgent 解析期 normalizeAgent 即抛），只出一条 FAIL：名字固定、只报
  //     个数、不回显任何键名。此后本文件对 registry 条目的一切读取都以
  //     validRegistryEntries 为唯一来源。
  const registryEntries = Object.entries(registryAgents);
  const validRegistryEntries = registryEntries.filter(([id]) => isValidCanonicalAgentId(id));
  const invalidIdEntryCount = registryEntries.length - validRegistryEntries.length;
  if (invalidIdEntryCount > 0) {
    pushCheck(checks, {
      name: "registry_entry_invalid_id",
      pass: false,
      detail: `registry 里有 ${invalidIdEntryCount} 个 worker 的键名不是合法 agent id（只允许 A-Z a-z 0-9 . _ -，1..128 个字符；键名不回显），派发这些 worker 会被拒；run: npm run cli -- registry validate --registry ${registryPath}`,
      fix: `npm run cli -- registry validate --registry ${registryPath}`,
    });
  }

  // 2a′. 生效条目视图——任何 --registry 都与本安装 config/lanes.json
  //      合成（车道四轴 + 默认接线，再按 laneOverrides 的顶层键整键替换），下方
  //      的条目校验、CLI/key 探测、cwd/binary/env、panel 行全部消费它。本命令恰读
  //      一次车道表。车道表结构未过时合成器会拒——此时按私有原文做**体检**（doctor
  //      是诊断面，不是派发面；派发路径的 lanes_merge_unavailable /
  //      registry_migration_required 拒绝不受影响），并由 2c 报告原因。
  const lanesDoc = lanesDocForCall(options, config, config?.loadLanesConfigFn);
  let effectiveRegistryEntries = validRegistryEntries;
  // 本次请求的车道事实句柄（车道信息唯一合成入口；合成失败=null——派发/认证
  // 路径会以上述原因拒绝，doctor 仍按私有原文体检）。会审就绪的暂停映射从这里取。
  let registryHandle = null;
  // 2a′ 与 2c 可能报同一条块级配置错误——去重，只说一次。
  const reportedBlockIssues = new Set();
  if (registryOk) {
    try {
      const reg = registryFromDoc(registryDoc, lanesDoc);
      registryHandle = reg;
      const effectiveMap = new Map(reg.effectiveEntries());
      // 生效条目 = 启用的车道 + 自包含条目（原始 agents 键只是后者；车道条目
      // 来自 laneOverrides，不能只看 raw 键）。
      effectiveRegistryEntries = [...effectiveMap.keys()]
        .filter((id) => isValidCanonicalAgentId(id))
        .map((id) => [id, effectiveMap.get(id)]);
    } catch (e) {
      reportedBlockIssues.add(e.message);
      const migrationRequired = String(e?.message ?? "").includes("registry_migration_required");
      if (migrationRequired) {
        // 迁移指引按文件形状给（与合成器同一错误构造）：旧格式=迁移命令（带实际
        // 路径）；新格式撞名=改名。doctor 判 FAIL（派发/认证/续修都会被拒）。
        const blockGuidance = validateRegistryBlocks(registryDoc, lanesDoc, { registryPath }).issues
          .find((issue) => issue.includes("registry_migration_required")) ?? e.message;
        pushCheck(checks, {
          name: "lane_overrides",
          pass: false,
          detail: blockGuidance,
          fix: "按上面的指引修复注册表（改名或迁移）后重跑 doctor",
        });
      } else {
        pushCheck(checks, {
          name: "lane_overrides",
          pass: true,
          level: "warn",
          detail: `${e.message}——本轮 doctor 按私有注册表原文体检（派发/认证路径会以上述原因拒绝）`,
          fix: "修复注册表两块（laneOverrides/agents）或 config/lanes.json 后重跑 doctor",
        });
      }
    }
  }
  // 本次请求的车道事实句柄：注册表合成成功用注册表句柄；失败（旧格式撞名等）
  // 退回"只按车道表 + 画像 + 私有层个人设定合成"的车道事实句柄（同一合成器；
  // registryPath 让降级句柄也带上 lanePolicy，读不出时如实降级）——
  // 暂停名单与车道路径照常可得，不因注册表坏而丢（与 onboarding 同口径）。
  const laneFactsHandle = registryHandle ?? makeLaneFactsHandle(lanesDoc, { registryPath });
  // 2b. registry 条目校验（会审修复批 2026-10-28）：backend 属于 KNOWN_BACKENDS 的
  //     worker 用派发同一实现 normalizeAgent 校验——派发这个 worker 时
  //     readRegistry().getAgent(id) 在解析阶段就会抛错，doctor 不得把这种条目判
  //     HEALTHY。FAIL 文案固定，不回显错误原文（原文会带用户配置值），原因走
  //     registry validate。未知 backend 不做这项校验（照旧只出 backend_map_<id>
  //     WARN——向前兼容的刻意设计）；其余检查照常进行。
  if (registryOk) {
    for (const [id, agent] of effectiveRegistryEntries) {
      if (!KNOWN_BACKENDS.includes(agent?.backend)) continue;
      try {
        normalizeAgent(id, agent);
      } catch {
        pushCheck(checks, {
          name: `registry_entry_${id}`,
          pass: false,
          detail: `worker ${id} 的 registry 条目通不过校验，派发这个 worker 时解析 registry 就会失败；run: npm run cli -- registry validate --registry ${registryPath} 查看原因`,
          fix: `npm run cli -- registry validate --registry ${registryPath} 查看原因`,
        });
      }
    }
  }

  // 2c. 注册表两块的退役/非法项——laneOverrides 键不在车道表（这条
  //     不生效、可删，派发它得到 unknown_lane）与块级配置错误（覆盖里的四轴/认证
  //     字段、agents 撞车道 id 的 registry_migration_required、矩阵悬空行）。
  //     INFO 不进 --warn-as-error 门；配置错误 → WARN。第二段删 lane_wiring 残留轴
  //     诊断时本行保留（它是唯一说"退役覆盖"的地方）。
  if (registryOk) {
    const blockCheck = validateRegistryBlocks(registryDoc, lanesDoc, { registryPath });
    if (blockCheck.infos.length > 0) {
      pushCheck(checks, {
        name: "lane_overrides",
        pass: true,
        level: "info",
        detail: blockCheck.infos.slice(0, 3).map((s) => escapeControlChars(s)).join("；")
          + (blockCheck.infos.length > 3 ? `（另 ${blockCheck.infos.length - 3} 条）` : ""),
      });
    }
    const remainingIssues = blockCheck.issues.filter((issue) => !reportedBlockIssues.has(issue));
    if (remainingIssues.length > 0) {
      pushCheck(checks, {
        name: "lane_overrides",
        pass: true,
        level: "warn",
        detail: remainingIssues.slice(0, 3).map((s) => escapeControlChars(s)).join("；")
          + (remainingIssues.length > 3 ? `（另 ${remainingIssues.length - 3} 条）` : ""),
        fix: `npm run cli -- registry validate --registry ${registryPath} 查看全部；旧格式文件跑一次性迁移 scripts/migration/registry-lane-overrides.mjs`,
      });
    }
  }
  // 3. scoped 计算：保留 worker 需要哪些 CLI、声明哪些 key env 名。
  const neededClis = new Set();
  const keyNames = new Set();
  const unmappableBackends = [];
  let credWorkerCount = 0;
  // R9：CLI/key 探测事实的收集面（panel_readiness 输入；见步骤 4/5 的填充点）。
  const cliFound = new Map();
  const keySource = new Map();
  if (registryOk) {
    for (const [id, agent] of effectiveRegistryEntries) {
      const backend = agent?.backend;
      // 会审修复批：hasOwn 守卫——裸 [backend] 取值会让 constructor/__proto__ 这类
      // 名字取到原型链上的值而静默漏检（该 worker 既不进 CLI 面也不进 WARN 面）。
      const cli = Object.hasOwn(BACKEND_CLI, backend) ? BACKEND_CLI[backend] : undefined;
      if (cli) {
        neededClis.add(cli);
      } else if (Object.hasOwn(BACKEND_OWN_READINESS, backend)) {
        // 自有就绪面的 backend（zcode/kimi-web，见 BACKEND_OWN_READINESS 注释）：
        // doctor 用自己的检查覆盖（zcode_binary_<id> / kimi_token_file_<id> + key_*），
        // 不进"无法映射"WARN 面——真未知的 backend 与 BACKEND_CLI null 值照旧 WARN。
      } else {
        // 无法映射的 backend → WARN（不静默）：该 worker 的 CLI/key 检查无法覆盖。
        unmappableBackends.push({ id, backend });
      }
      const names = requiredCredentialNames(agent);
      if (names.length > 0) credWorkerCount += 1;
      for (const name of names) keyNames.add(name);
    }
  }

  // 4. 各 CLI 在 PATH（scoped：只在保留 worker 需要时探测；否则 INFO 跳过）。
  // R9：探测结果同时记进 cliFound（步骤 3 声明；panel_readiness 的输入事实，不二次探测）。
  for (const cli of KNOWN_CLIS) {
    if (!registryOk || !neededClis.has(cli)) {
      pushCheck(checks, {
        name: `cli_${cli}`,
        pass: true,
        level: "info",
        detail: "未配置（跳过）",
      });
      continue;
    }
    const found = await whichCli(cli);
    cliFound.set(cli, found);
    pushCheck(checks, {
      name: `cli_${cli}`,
      pass: found,
      detail: found ? "在 PATH" : "未找到（该 backend 不可用）",
      fix: found ? undefined : CLI_INSTALL_HINT[cli],
    });
  }

  // 5. required credential key（scoped + 作用域扩展）：只查保留 worker 声明的 env 名
  //    （不写死名单）。进程 env 命中 → OK；未命中 → credentialReadiness 的 User 作用
  //    域再查（reader 经 config.userEnvReader 注入缝——与 5b/5d 同款）：命中 → INFO
  //    （派发时凭据桥从 User 作用域注入，不依赖进程继承——与 preflight workers 的
  //    credentialAvailability 同判 available）；仍无 → FAIL。
  if (!registryOk) {
    pushCheck(checks, { name: "keys", pass: true, level: "info", detail: "未配置（跳过）" });
    // R8-2：registry 缺位（--apply 前）或解析失败时，cwd 检查与 CLI/key 同款
    // 全 INFO 跳过（R5-B U1 模式）——parse-fail 面已由 registry_loads WARN 承担，
    // 不新增 FAIL 面。
    pushCheck(checks, { name: "cwd", pass: true, level: "info", detail: "未配置（跳过）" });
    // R9：panel_readiness 沿同一 U1 INFO 跳过模式（registry 缺位/parse-fail 都
    // 不计算分级，形状与 cli_*/keys/cwd 一致）。
    pushCheck(checks, { name: "panel_readiness", pass: true, level: "info", detail: "未配置（跳过）" });
  } else if (credWorkerCount === 0) {
    pushCheck(checks, {
      name: "keys",
      pass: true,
      level: "info",
      detail: "registry 无需要凭据 env 的 worker（key 检查全部跳过）",
    });
  } else {
    for (const name of [...keyNames].sort()) {
      const r = await resolveCredentialEnv(name, { userEnvReader: config.userEnvReader });
      keySource.set(name, r.source); // R9：panel_readiness 输入事实（不二次解析）
      if (r.source === "process_env") {
        pushCheck(checks, { name: `key_${name}`, pass: true, detail: "已设置" });
      } else if (r.source === "user_env") {
        // 派发不依赖进程继承：RunManager 的 env 解析器对全部继承变量做 User 作用域
        // 回退（凭据桥注入），preflight workers 的 credentialAvailability 同判 available
        // ——此处 WARN 是虚警（MCP 宿主里建议"重启终端"更是无从执行）。
        // 会审修复批：身份探针自 TD-208 起已能回退读 User 作用域，不再是"需要
        // 新开终端"的例子——该面收敛为"只有直接读进程环境变量的第三方工具"。
        pushCheck(checks, {
          name: `key_${name}`,
          pass: true,
          level: "info",
          detail: `User 作用域已设置——派发时由凭据桥从 User 作用域注入，当前进程未继承不影响派发；只有直接读进程环境变量的第三方工具才需要新开终端`,
        });
      } else {
        // key set 写 Windows User 作用域，WAO 派发经凭据桥直接读取该作用域——
        // 设置后重跑 doctor 即可确认，不必重启终端；值只在用户终端里交互输入。
        pushCheck(checks, {
          name: `key_${name}`,
          pass: false,
          detail: `未设置（对应上游会 401）；run: ${windows
            ? `在 WAO 目录运行 npm run cli -- wao key set ${name}——交互输入不回显，值不进命令行；写入 Windows User 作用域后 WAO 派发经凭据桥直接读取，设置后重跑 doctor 即可确认，不必重启终端`
            : shellEnvHint(name)}`,
          fix: windows
            ? `在 WAO 目录运行 npm run cli -- wao key set ${name}（交互输入不回显，值不进命令行；写入 Windows User 作用域；WAO 派发经凭据桥直接读取，设置后重跑 doctor 即可确认，不必重启终端）`
            : shellEnvHint(name),
        });
      }
    }
  }

  // 5a. 决定 0074（车道就绪事实如实呈现）：声明 kimiHome 的 kimi-web 车道，派发
  //     凭据=<kimiHome>/server.token（kimiWeb backend 建会话前读它）。与 budget_*
  //     同口径：承重文件缺失或为空=FAIL（派发必失败）；存在时不产生条目（零 OK
  //     噪音）。判定单一实现 credentialReadiness.kimiHomeTokenFileState（preflight workers
  //     的 credentialAvailability 取值与 wao lanes 的就绪探测同源）；detail 点名
  //     文件路径与生成方式，值不回显。探测事实存 Map 供 panel 行复用（不二次读盘）。
  const kimiTokenState = new Map();
  if (registryOk) {
    for (const [id, agent] of effectiveRegistryEntries) {
      const tokenFile = kimiServerTokenFile(agent);
      if (tokenFile === null) continue;
      const state = await kimiHomeTokenFileState(tokenFile);
      kimiTokenState.set(id, state);
      if (state === "present") continue;
      pushCheck(checks, {
        name: `kimi_token_file_${id}`,
        pass: false,
        detail: `kimi-web worker ${id} 的 token 文件缺失或为空: ${tokenFile}（kimiHome 车道的派发凭据=该文件，缺失或为空时派发在建会话之前即被拒）；run: 在该主目录拉起一次 kimi web serve 生成 server.token（第一次在该主目录拉起时自动生成——见 wao manual lanes "kimi 车道的 worker serve"）`,
        fix: `在该 kimiHome 主目录拉起一次 kimi web serve 生成 ${tokenFile}（wao manual lanes "kimi 车道的 worker serve"）`,
      });
    }
  }

  // 5a‴. worker 纯净模式体检（本批，advisory，恒 INFO——机器态/个人设置不影响
  //      verdict/退出码，5c/5d 纪律）：多数车道的 worker 一律不带使用者的个人技能（代码写死，体检不用查）；
  //      哪些车道取决于使用者自己的设置是**可选的后端能力**——经 factory 的
  //      workerPurityAdviceFor 查询（backendFor 构造，后端没实现该能力即 null），
  //      共享层不出现后端身份串、不按运行时名分支（仓库不变量 3）。有建议
  //      （{detail, fix}，不含任何文件内容）就出一条 INFO（一条车道一条，零 OK
  //      噪音）；null 零条目。
  if (registryOk) {
    for (const [id, agent] of effectiveRegistryEntries) {
      const advice = workerPurityAdviceFor(agent, { homeDir: doctorHome, agentId: id });
      if (!advice) continue;
      pushCheck(checks, {
        name: `worker_purity_${id}`,
        pass: true,
        level: "info",
        detail: advice.detail,
        fix: advice.fix,
      });
    }
  }

  // 5a′. zcode 车道 binary 体检（BACKEND_OWN_READINESS 在册的自有就绪面）：zcode 无
  //     PATH CLI，派发 spawn 的就是 node <binary> app-server——binary 缺失/非绝对
  //     路径/文件不在，派发时 node 加载不到 binary，app-server 起不来。与 kimi token
  //     文件同口径：文件在时不产生条目（零 OK 噪音）。绝对路径形状与 registry 校验
  //     同判（isAbsolute）；文件探测 existsSync + statSync().isFile()，读不到按缺失
  //     处理；值是路径非凭据，可回显。会审修复批：Windows 上不带盘符的根路径
  //     （\foo\x.cjs / /foo/x.cjs）isAbsolute 为真但落在哪个盘取决于派发时的
  //     运行目录，doctor 无从确认文件是否在——改出 WARN（pass: true，不计 FAIL 面），
  //     不查文件（查了就是按 doctor 自己的盘误报）。别的系统没有盘符，"/" 开头
  //     就是完整路径，照查。
  if (registryOk) {
    for (const [id, agent] of effectiveRegistryEntries) {
      if (agent?.backend !== "zcode") continue;
      const binary = agent?.binary;
      const binaryRoot = typeof binary === "string" ? parse(binary).root : null;
      if (windows && (binaryRoot === "\\" || binaryRoot === "/")) {
        pushCheck(checks, {
          name: `zcode_binary_${id}`,
          pass: true,
          level: "warn",
          detail: `zcode worker ${id} 的 binary ${binary} 是不带盘符的根路径——派发时按运行目录所在盘解析，doctor 无法确认文件是否在；run: 改成带盘符的完整路径或 UNC 路径（wao manual lanes "registry 配置详解"）`,
          fix: `把 ${registryPath} 里该 worker 的 binary 改成带盘符的完整路径或 UNC 路径（wao manual lanes "registry 配置详解"）`,
        });
        continue;
      }
      let binaryOk = false;
      if (typeof binary === "string" && isAbsolute(binary)) {
        try {
          binaryOk = existsSync(binary) && statSync(binary).isFile();
        } catch {
          binaryOk = false; // 读不到（如权限）按缺失处理
        }
      }
      if (binaryOk) continue;
      const shown = typeof binary === "string" && binary.trim().length > 0 ? binary : "(未设置)";
      pushCheck(checks, {
        name: `zcode_binary_${id}`,
        pass: false,
        detail: `zcode worker ${id} 的 binary ${shown} 缺失、非绝对路径或不是文件——派发时 node 加载不到 binary，app-server 起不来（node <binary> app-server；桌面更新后安装路径会漂移）；run: 改成桌面捆绑 zcode.cjs 的真实绝对路径（wao manual lanes "registry 配置详解"）`,
        fix: `把 ${registryPath} 里该 worker 的 binary 改成桌面捆绑 zcode.cjs 的真实绝对路径（wao manual lanes "registry 配置详解"）`,
      });
    }
  }

  // 5a″. 第 254 批：binary 落在 %LOCALAPPDATA% 下 → 一条 INFO（不是 FAIL、不进 verdict）。
  //     MSIX 打包宿主（如 Claude 桌面应用）可能把写进那里的程序重定向进应用包：派发
  //     进程看得见它、WAO 的后台 runner（在应用进程树之外启动）看不见——实测形态是
  //     就绪检查与 registry validate 全过、派发后报 spawn ENOENT（或找不到文件）。
  //     只是提示（"可能"、可忽略）：文件在不在、能不能跑由各 backend 自己的就绪面判。
  //     判定与诊断的 spawn ENOENT 判读共用 src/diagnosis.js 的 isPathUnderLocalAppData
  //     （不写第二份路径比较）；拿不到 LOCALAPPDATA 或 binary 不是绝对路径就不给。
  if (registryOk) {
    for (const [id, agent] of effectiveRegistryEntries) {
      const binary = agent?.binary;
      if (typeof binary !== "string" || binary.trim().length === 0 || !isAbsolute(binary)) continue;
      if (!isPathUnderLocalAppData(binary)) continue;
      pushCheck(checks, {
        name: `binary_localappdata_${id}`,
        pass: true,
        level: "info",
        detail: `worker ${id} 的 binary 在 %LOCALAPPDATA% 下（${binary}）：在 MSIX 打包的宿主（如 Claude 桌面应用）里，系统可能把写进那里的程序重定向进应用包——派发进程看得见、WAO 的后台 runner 看不见，派发后可能以 spawn ENOENT 或找不到文件失败（就绪检查仍然通过）。只是提示；用普通安装器装、宿主不是 MSIX 打包应用时可以忽略。把程序放到普通目录（如 ~\\.local\\bin）并在这里写它的绝对路径`,
        fix: `把 ${binary} 换成普通目录（如 ~\\.local\\bin）下的绝对路径（wao manual lanes "registry 配置详解"）`,
      });
    }
  }

  // 5b. 承重运行时 env（独立 advisory）——与 onboarding/派发共用 backend 的
  // probeMachineWiring（过滤后的继承集合：SAFE_INHERITED_ENV + inheritedEnvNames，
  // file 类只认真实文件）。名字在场、值不回显。
  if (registryOk) {
    const { statSync } = await import("node:fs");
    const isFileFn = (p) => { try { return statSync(p).isFile(); } catch { return false; } };
    const userEnvReaderAsync = config.userEnvReader ?? readWindowsUserEnvValue;
    for (const [id, agent] of effectiveRegistryEntries) {
      const backendDeclared = LOAD_BEARING_ENV_BY_BACKEND.get(agent?.backend) ?? [];
      // 注册表 env 块里声明的变量同样承重（无论 backend 声明表在册）。
      const envBlockNames = Object.keys(agent?.env ?? {});
      const declaredList = [
        ...backendDeclared,
        ...envBlockNames.filter((n) => !backendDeclared.some((d) => d.name === n))
          .map((n) => ({ name: n, kind: "plain", origin: "agent-env-block" })),
      ];
      if (declaredList.length === 0) continue;
      const userEnvValues = new Map();
      for (const declared of declaredList) {
        try { userEnvValues.set(declared.name, await userEnvReaderAsync(declared.name)); } catch { userEnvValues.set(declared.name, undefined); }
      }
      const probe = probeMachineWiring(agent, {
        isFileFn,
        loadBearingEnvDecls: declaredList,
        resolveLoadBearingEnvFull,
        userEnvValues,
      });
      const unready = new Set(probe?.unreadyNames ?? []);
      for (const declared of declaredList) {
        const label = `env_${id}_${declared.name}`;
        if (!unready.has(declared.name)) {
          pushCheck(checks, { name: label, pass: true, level: "info",
            detail: "承重 env 已解析（来源见 spawn 继承集合；值不回显）" });
        } else {
          pushCheck(checks, { name: label, pass: false, level: "warn",
            detail: `承重 env 未就绪（${declared.name}；子进程继承集合/条目 env 里解析不到真实文件——spawn 期可能即死）`,
            fix: `在注册表 env 块声明它，或${windows ? `在 WAO 目录运行 npm run cli -- wao key set ${declared.name}` : shellEnvHint(declared.name)}` });
        }
      }
    }
  }

  // 5c. TD-223（2026-10-07）：claude-code 隔离配置目录体检（advisory，永不执行
  //     删除——本命令头部铁律）。复用 sweep 模块 dry-run（判定规则单一实现：
  //     owner 标记 pid 存活不删；无标记 OAuth 遗留 >24h 可删；决定 0114 起会话
  //     目录按最近使用时间 >14 天可删）。健康面零目录时不产生条目（budget_*
  //     惯例：只在有信号时出现）。**恒 INFO**（验收修 2026-10-07，opus 验收第 4
  //     条预言成真）：%TEMP% 实时状态不得影响 doctor verdict/退出码——WARN 会让
  //     开发机常态 DEGRADED、--warn-as-error 常态 exit 1（cli.test.js 四连红实证）。
  //     可清理数与 fix 指引保留在 detail/fix 字段里；行动面是
  //     wao sweep-claude-config。本检查只读 .wao-owner.json 与 stat，不碰凭据内容。
  {
    const sweep = sweepClaudeOauthDirs({ baseDir: tmpdir(), apply: false });
    if (sweep.scanned > 0) {
      const deletable = sweep.byReason["dry-run"] ?? 0;
      const alive = sweep.byReason["owner-alive"] ?? 0;
      const notExpired = (sweep.byReason["legacy-young"] ?? 0) + (sweep.byReason["session-recent"] ?? 0);
      const detail = `os.tmpdir() 下 ${sweep.scanned} 个 claude-code 隔离配置目录：可清理 ${deletable}`
        + `（普通 OAuth 目录=创建进程已退出即删；会话目录=闲置超过 14 天才删）`
        + `、活 run 在用 ${alive}、未到清扫期 ${notExpired}${deletable > 0 ? "；目录可能含凭据副本或会话状态，建议清扫" : ""}`;
      pushCheck(checks, {
        name: "claude_oauth_temp_dirs",
        pass: true,
        level: "info",
        detail,
        ...(deletable > 0
          ? { fix: "npm run cli -- wao sweep-claude-config --apply（先不带 --apply 看清单）" }
          : {}),
      });
    }
  }

  // 5d. TD-229（2026-10-07）：claude-code OAuth 通道（决定 0106 起唯一通道）认证
  //     模式体检（advisory，恒 INFO——机器 env 状态不得影响 verdict/退出码，同 5c
  //     纪律）。令牌可解析 →
  //     token 模式（隔离目录保持空、不拷贝凭据）；缺席 → 旧拷贝模式带 TD-229 轮换
  //     缺陷（副本内续期会作废 ~/.claude 原件登录），fix 指路迁移。名字在场、值不
  //     回显（envPolicy 纪律）。
  if (registryOk) {
    const nativeClaudeWorkers = effectiveRegistryEntries
      .filter(([, agent]) => agent?.backend === "claude-code")
      .map(([id]) => id);
    if (nativeClaudeWorkers.length > 0) {
      const token = await resolveCredentialEnv(CLAUDE_OAUTH_TOKEN_ENV, {
        userEnvReader: config.userEnvReader,
      });
      pushCheck(checks, {
        name: "claude_oauth_token_mode",
        pass: true,
        level: "info",
        detail: token.source === "missing"
          ? `claude-code native worker（${nativeClaudeWorkers.join(",")}）走凭据拷贝模式：与 OAuth 续期令牌轮换互斥——副本内续期会让 ~/.claude 原登录失效，建议迁移长期令牌`
          : `claude-code native worker（${nativeClaudeWorkers.join(",")}）走长期令牌模式（CLAUDE_CODE_OAUTH_TOKEN 已解析，来源 ${token.source === "user_env" ? "Windows 用户环境" : "进程环境"}；隔离目录保持空，不拷贝凭据）`,
        ...(token.source === "missing"
          ? { fix: `claude setup-token 生成长期令牌，然后${windows
            ? "在 WAO 目录运行 npm run cli -- wao key set CLAUDE_CODE_OAUTH_TOKEN（值交互输入且不回显；详见 docs/troubleshooting.md §7.13）"
            : `${shellEnvHint(CLAUDE_OAUTH_TOKEN_ENV)}（详见 docs/troubleshooting.md §7.13）`}` }
          : {}),
      });
    }
  }

  // 5e. TD-256（2026-10-11）：WAO 控制面门禁开关可见性（advisory，恒 INFO）。
  //     背景：2026-10-11 考古证实用户级 WAO_MCP_REQUIRE_CERTIFIED 曾被设置而来源
  //     不明（已清）——本检查把这扇门变成 doctor 的常设可见面（防"不明不白"）。
  //     形状（opus/sol 会审收敛）：
  //     - 恒 INFO：开与关都是 Owner 可合法选择的部署形态（0046 合同），WARN 会让
  //       合法开启常态 DEGRADED、--warn-as-error 常态 exit 1（5c/5d 同纪律）。
  //     - 报派生语义不报原始值：MCP 判定是 === "1"（server.js），"在场≠门开"。
  //     - 三作用域分开：doctor 自身进程（MCP 同款判定）/ User / Machine（经
  //       readWindowsEnvScoped 三态：在值/确认缺席/读取失败——失败≠缺席）。
  //     - 配置面边界：doctor 看不到运行中 MCP 宿主 spawn 时定格的值——detail
  //       显式声明"不能代表运行中宿主"，宿主自报=已登记缺口（本批不改 MCP 面）。
  {
    const GATE_NAME = "WAO_MCP_REQUIRE_CERTIFIED";
    const scopedReader = config.scopedEnvReader ?? readWindowsEnvScoped;
    const readScope = async (scope) => {
      try { return await scopedReader(GATE_NAME, scope); } catch { return { status: "failed" }; }
    };
    const [userScope, machineScope] = [await readScope("User"), await readScope("Machine")];
    const scopeText = (r) => (r?.status === "value"
      ? (r.isOn ? "开" : "已设置但非开启值")
      : r?.status === "absent" ? "未设置"
      : r?.status === "unsupported" ? "不适用（非 Windows）"
      : "读取失败（≠确认未设置）");
    const processPresent = typeof process.env[GATE_NAME] === "string";
    const processText = process.env[GATE_NAME] === "1"
      ? "开" : (processPresent ? "已设置但非开启值" : "关（默认）");
    const detail = "WAO_MCP_REQUIRE_CERTIFIED 门禁可见性（默认关；开启须 Owner 同意：setx 设置后重启宿主，并留书面记录）"
      + `——doctor 进程：${processText}；User 作用域：${scopeText(userScope)}；Machine 作用域：${scopeText(machineScope)}。`
      + "本检查是配置面观察：doctor 看的是自身进程与持久作用域，运行中 MCP 宿主的门禁值在其 spawn 时定格，此处不能代表（宿主自报=已登记缺口）。"
      + "若任一作用域显示开启而查不到对应的 Owner 同意记录，按配置异常排查（值不回显）。";
    pushCheck(checks, { name: "wao_mcp_cert_gate_visibility", pass: true, level: "info", detail });
  }

  // 6. registry 完整性：backend 映射与 cwd 检查。
  if (registryOk) {
    const agents = effectiveRegistryEntries;
    for (const { id, backend } of unmappableBackends) {
      pushCheck(checks, {
        name: `backend_map_${id}`,
        pass: true,
        level: "warn",
        detail: `worker ${id} 的 backend "${backend}" 无 CLI/key 映射——该 worker 的 CLI/key 检查无法覆盖（不静默）；run: 人工确认该 backend 的 CLI 与认证就绪`,
        fix: "人工确认该 backend 的 CLI/认证就绪（doctor 映射表无此 backend）",
      });
    }
    // R8-2 + R8-C（C-7/C-8/C-10）：registry cwd 检查（advisory，非门禁）。逐个已
    // 配置 worker：判定复用 runManager SSOT 探针（path.resolve 后 statSync 目录
    // 判定，语义与派发期 assertExistingDispatchCwd 完全一致——含"存在但是文件"
    // 同判不存在）。能力收窄与 R7 两层派发门对称：查会要求该 cwd 存在的 backend
    // （经共享工厂解析后声明 preflightInvocation 能力，或 kimi-web 这类 serve 用
    // 本地工作区目录的 HTTP backend 显式声明 requiresExistingDispatchCwd）。
    // "." 经 path.resolve 解析为**发起派发的进程的 cwd**（SSOT 见
    // src/run/dispatchInputs.js resolvePredictedDispatchCwd：CLI 通道=你敲命令时所在目录；MCP 通道=MCP
    // 服务进程的 cwd，由 host 决定），任何进程 cwd 都存在 ⇒ 不进 WARN 面；R8-C
    // C-8 起对 cwd === "." 的 worker 出一条 INFO（不计 DEGRADED，R5-B advisory
    // 语义）：R8-1 去占位化把"忘传 --cwd"从 typed 早拒绝换成静默落在派发进程
    // cwd，doctor 对这个静默面给显式信号。除此之外健康面不产生条目（同款
    // 惯例：只在有信号时出现，避免 N 条 OK 噪音）。
    for (const [id, agent] of agents) {
      let requiresExistingCwd = false;
      try {
        // 未知/无法构造的 backend 抛错 → 跳过（该 worker 已由 backend_map_<id>
        // WARN 覆盖"CLI/key 检查无法覆盖"，此处同样不假装覆盖）。
        requiresExistingCwd = backendRequiresExistingDispatchCwd(backendFor(agent));
      } catch {
        requiresExistingCwd = false;
      }
      if (!requiresExistingCwd) continue;
      const probed = probePredictedDispatchCwd({ explicitCwd: undefined, agentCwd: agent?.cwd });
      // probed === null（cwd 非字符串/缺失）：registry 规范化会拒绝该条目，
      // dispatchCwdExistence CE-11/CE-15 钉的边界——doctor 原样读 JSON，防御跳过。
      if (probed === null) continue;
      if (probed.exists) {
        // C-8：唯一健康面条目——cwd "." 的静默落点提示（INFO 不计入 verdict）。
        if (agent?.cwd === ".") {
          const reuseWorker = agent?.sessionReuse === "lead_workspace";
          pushCheck(checks, {
            name: `cwd_${id}`,
            pass: true,
            level: "info",
            detail: reuseWorker
              ? `worker ${id} 的 registry cwd 是 "."（sessionReuse worker）：后台族（spawn/run --background/MCP run_dispatch）派发要求绑定 workspace——CLI 后台不带 --cwd 会 typed 早拒绝（SessionReuseWorkspaceRequiredError）；前台 run 不解析 sessionReuse，"." 落在发起派发的进程的 cwd`
              : `worker ${id} 的 registry cwd 是 "."：不带 --cwd 派发时将落在发起派发的进程的 cwd（CLI 通道=你敲命令时所在目录；MCP run_dispatch 不用这个 cwd，派发目标是本次调用的 expectedWorkspaceRoot）`,
            fix: `要在目标项目干活就派发时带 --cwd <目标项目>，或把 ${registryPath} 里该 worker 的 cwd 固定为已存在目录`,
          });
        }
        continue;
      }
      // WARN 面：预测 cwd 不存在（含"存在但是文件"）。detail 附 run: 子句
      // （backend_map_* 同款惯例）。C-10：sessionReuse worker 的拒因措辞区分——
      // 后台族不带 --cwd 时 cwd 实参为空，runDispatch.js 的 hoisted 检查先抛
      // SessionReuseWorkspaceRequiredError（绑定 workspace 要求），早于 cwd 存在
      // 性断言——detail 不得统一声称 dispatch_cwd_not_found。
      const reuseWorker = agent?.sessionReuse === "lead_workspace";
      const refusal = reuseWorker
        ? "不带 --cwd 的后台派发会先被 sessionReuse 拒绝（SessionReuseWorkspaceRequiredError，要求绑定 workspace）；带 --cwd 时则按 dispatch_cwd_not_found 早拒绝"
        : "不带 --cwd 派发该 worker 会被 typed 早拒绝 dispatch_cwd_not_found";
      pushCheck(checks, {
        name: `cwd_${id}`,
        pass: true,
        level: "warn",
        detail: `worker ${id} 的 registry cwd 不存在: ${probed.path}（${refusal}；Node spawn 的经典陷阱是把 cwd 缺失误报成 executable ENOENT）；run: 编辑 ${registryPath} 的 cwd 指向已存在目录，或派发时显式传 --cwd`,
        fix: `编辑 ${registryPath} 的 cwd 指向已存在目录，或派发时显式传 --cwd`,
      });
    }
    // R9（决策 0023，三席会审就绪·已配置面）：输入 = 本命令既有的 registry
    // 读取 + CLI/key 探测事实（不新增探测）；分级推导在 application/
    // panelReadiness.js（单一实现，onboarding 共用）。0065：多样性口径
    // ——行=归一化有效条目（sol P1：与 onboarding 已配置面同口径，残缺条目不
    // 进计数）；仅当探测候选 ≤1 或已知族系不足两族时打印 INFO；INFO 不计
    // DEGRADED/退出码——advisory。
    const panelRows = [];
    for (const [id, agent] of effectiveRegistryEntries) {
      // 归一化门（口径一致）：无效条目不进行（其修复出口是既有 per-agent 检查）。
      let normalized = null;
      try {
        normalized = normalizeAgent(id, agent);
      } catch { continue; }
      const requiresCli = BACKEND_CLI[normalized.backend] ?? null;
      const names = requiredCredentialNames(normalized);
      // 决定 0074：kimiHome 车道凭据=token 文件——key 轴走 "token_file"/"missing"
      //（与 wao lanes 的 key_only_* 同闭集；探测事实复用 5a 的 Map，不二次读盘）。
      const tokenFile = kimiServerTokenFile(normalized);
      // TD-258：多名聚合成单一 key 态走共享函数（onboarding 同源），不再本文件内联。
      const key = tokenFile !== null
        ? (kimiTokenState.get(id) === "present" ? "token_file"
          : kimiTokenState.get(id) === "missing" ? "missing" : "unknown")
        : names.length > 0
          ? aggregateCredentialSources(names.map((n) => keySource.get(n)))
          : undefined;
      panelRows.push({
        id,
        backend: normalized.backend ?? null,
        model: normalized.model?.id ?? null,
        readyState: deriveReadyState({
          requiresCli,
          requiresKeyEnv: tokenFile !== null ? tokenFile : (names.length > 0 ? names[0] : null),
          cli: requiresCli ? cliFound.get(requiresCli) : undefined,
          key,
        }),
      });
    }
    // 决定 0090：车道表里暂停派发的车道不算会审候选。暂停映射来自本次请求的
    // 车道事实句柄（注册表坏时退回只按车道表合成的句柄——名单不丢）。
    const panel = assessPanelReadiness(panelRows, {
      dispatchHolds: laneFactsHandle.dispatchHolds(),
    });
    // 0065（opus P1-3）：静默条件=three_seat 且已知族系 ≥2——三席全同族仍打印
    // （假全清防线从"零对抗席"平移到"零跨族"；R9-C C-1.4 同病预防）。
    // 决定 0090：车道表有暂停说明时也打印，暂停说明不因会审已可配而消失。
    const panelShort = panel.tier !== "three_seat" || panel.insufficientFamilyDiversity;
    if (panelShort || panel.held.length > 0) {
      const seatList = panel.available.map((e) => e.id).join("、");
      let detail;
      let fix;
      if (!panelShort) {
        detail = `已配置面：会审探测候选 ≥2 且来自不同族系（${seatList}）`;
        fix = "暂停说明只告知不拦截，派不派由 Lead 决定；解除暂停改私有注册表 lanePolicy（删掉该车道的 dispatchHold 字段）";
      } else if (panel.tier === "three_seat" && panel.insufficientFamilyDiversity) {
        detail = `已配置面：会审探测候选 ≥2（${seatList}）——但已知族系不足两族（多席时副审宜来自不同族系；`
          + `对抗性按车道派生，见 wao stage --reviewed-run），建议补配跨族系车道；`
          + `跳过则在 wao stage 2/4 用 --panel-skip-reason 登记`;
        fix = "增配跨族系可用车道（npm run cli -- wao onboarding --agent <id> --apply）；或维持现状并用 --panel-skip-reason 登记（advisory，非门禁）";
      } else if (panel.tier === "two_seat" && panel.singleWorkerVacuous) {
        // C-16：单 worker 场景以空转事实为主句直给（先建议后撤回的话术废除）。
        detail = `已配置面：registry 仅一名 worker（${seatList}），它通常即被审产出作者（作者回避）`
          + `——组不成避开作者的会审，要会审先增配第二名 worker；`
          + `跳过则在 wao stage 2/4 用 --panel-skip-reason 登记`;
        fix = "增配第二名不同族系 worker（npm run cli -- wao onboarding --agent <id> --apply）后才能组成会审；或用 --panel-skip-reason 登记（advisory，非门禁）";
      } else if (panel.tier === "two_seat") {
        detail = `已配置面：会审探测候选仅 1 名可用（${seatList}）——几席会审由 Lead 按风险判断，`
          + `现在最多 Lead 主审 + 一名副审；要多席就补配第二名（宜不同族系）；`
          + `跳过则在 wao stage 2/4 用 --panel-skip-reason 登记`;
        fix = "按认证增配另一族系的可用 worker（npm run cli -- wao onboarding --agent <id> --apply）可组多席、跨族系"
          + "；"
          + "或维持现状并用 --panel-skip-reason 登记（advisory，非门禁）";
      } else {
        detail = "已配置面：会审探测候选 0 名可用——暂时组不成会审（候选计数只是探测结果；要不要审、几席由 Lead 按风险判断并避开作者）；"
          + `有意跳过在 wao stage 2/4 用 --panel-skip-reason 登记（闭集码：${PANEL_SKIP_REASONS.join(" | ")}）`;
        fix = "按认证增配可用 worker（npm run cli -- wao onboarding --agent <id> --apply）可补齐会审席位；或维持现状并用 --panel-skip-reason 登记（advisory，非门禁）";
      }
      if (panel.loginUnverified.length > 0) {
        detail += `；登录态未验证（不计入可用）：${panel.loginUnverified.join("、")}`;
      }
      // C-12：探测未知如实展示（docblock 承诺兑现）。
      if (panel.probeUnknown.length > 0) {
        detail += `；探测未知（不计入可用）：${panel.probeUnknown.join("、")}`;
      }
      // TD-258：key_only_* 不计可用、不抬 tier，但如实展示（无 CLI 探测面的
      // 凭据声明车道——未验证令牌有效性/serve 可达性）。
      if (panel.keyOnly.length > 0) {
        detail += `；key 名已解析但无 CLI 探测面（未验证令牌/serve 可达性，不计入可用）：${panel.keyOnly.join("、")}`;
      }
      if (panel.held.length > 0) {
        detail += `；暂停派发（私有注册表 lanePolicy 的 dispatchHold，不计入候选）：${panel.held.map((h) => `${h.id}（${h.dispatchHold}）`).join("、")}`;
      }
      pushCheck(checks, {
        name: "panel_readiness",
        pass: true,
        level: "info",
        detail,
        fix,
      });
    }
    // 0062（B9 乙′→0065 supersede）：seatRole 漂移指针行已随席位声明退役删除。
    let registryLoadsDetail = `${agents.length} agents`;
    pushCheck(checks, { name: "registry_loads", pass: true, detail: registryLoadsDetail });
  }

  // 7. .wao/ 四态：已初始化(OK) / fresh-clone 缺槽位无多余(WARN，正常初态)
  //      / 结构混乱有多余(FAIL，给迁移建议) / 未初始化(WARN，preflight 正常初态)。
  // doctor 是 onboarding §4d 的 preflight 第一道——"还没 init"或"fresh clone 缺槽位"
  // 都是 run wao init 之前的预期状态，不应与 401/key 缺/CLI 缺同列让 exit=1。
  // 决定 0111：decisions/ 查决定目录（随分支提交），其余槽位查状态目录（链接
  // 工作树里=主工作树）；显式 --state-dir 给了就两者同目录（不重定向）。
  // 第 209 批：decisions/ 不是必需槽位——项目可以不把决定档放进仓库；缺席给
  // wao_decisions 说明行（info），不计入缺槽位/warn/FAIL。
  const waoDecisionsDir = getWaoDir(cwd, options.stateDir ?? config.stateDir);
  const waoStateDir = getWaoStateDir(cwd, { explicit: options.stateDir, configured: config.stateDir });
  const waoCheck = validateWaoDir(waoDecisionsDir, waoStateDir);
  if (waoCheck.ok) {
    pushCheck(checks, { name: "wao_init", pass: true, detail: ".wao/ 已初始化" });
  } else if (waoCheck.initialized && waoCheck.unexpected.length === 0 && waoCheck.missing.length > 0) {
    // fresh clone 实际命中态：.wao/ 只含 git 跟踪的槽位（缺其余槽位且无多余）。
    pushCheck(checks, {
      name: "wao_init",
      pass: true,
      level: "warn",
      detail: `.wao/ 缺少槽位 [${waoCheck.missing.join(",")}]——fresh clone 的正常初态；如需项目记录：run: npm run cli -- wao init --cwd ${cwd}`,
      fix: `npm run cli -- wao init --cwd ${cwd}`,
    });
  } else if (waoCheck.initialized) {
    // TD-95 #1：多余目录时给迁移建议（不只报异常），帮 Lead 知道怎么处理
    let detail = `.wao/ 结构异常: 缺[${waoCheck.missing.join(",")}] / 多余[${waoCheck.unexpected.join(",")}]`;
    if (waoCheck.unexpected.length > 0) {
      detail += ` — 多余目录可能是旧版遗留，建议迁移到 .dev/wao-legacy/<日期>/ 后删除`;
    }
    detail += `；run: 清理多余目录或补齐缺槽位后重跑 wao doctor`;
    pushCheck(checks, {
      name: "wao_init",
      pass: false,
      detail,
      fix: "把多余目录迁移到 .dev/wao-legacy/<日期>/ 后删除；缺槽位用 wao init 补齐",
    });
  } else {
    pushCheck(checks, {
      name: "wao_init",
      pass: true,
      level: "warn",
      detail: `.wao/ 未初始化——preflight 的正常初态，不计入 FAIL；如需项目记录：run: npm run cli -- wao init --cwd ${cwd}`,
      fix: `npm run cli -- wao init --cwd ${cwd}`,
    });
  }
  // 第 209 批：决定档可以不在本仓库（项目可以选择不把决定档放进仓库）——
  // decisions/ 缺席不是错误、不算缺槽位；给一条说明行，指出怎么指到别处。
  if (waoCheck.initialized && waoCheck.decisionsPresent === false) {
    pushCheck(checks, {
      name: "wao_decisions",
      pass: true,
      level: "info",
      detail: `决定档不在本仓库（${waoDecisionsDir} 下没有 decisions/）——项目可以不把决定档放进仓库；`
        + `要用时把 \`wao decision add|list|show --state-dir <dir>\` 指向存放决定档的目录`,
      fix: "决定档放在别处：wao decision … --state-dir <dir> 指向那个目录（缺省 .wao）",
    });
  }
  // 决定 0111：cwd 是链接工作树、且改动前的 .wao/ 落点（决定目录）里有
  // decisions/ 以外的条目时提示一行——这些本地状态留在工作树里，主工作树
  // （=现在的状态目录）看不到，删树前核对后合并。只提示，不搬、不判失败。
  if (mainWorktreeRoot(cwd) !== cwd && waoDecisionsDir !== waoStateDir) {
    let legacyEntries = [];
    try {
      legacyEntries = readdirSync(waoDecisionsDir).filter((entry) => entry !== "decisions");
    } catch { /* 读不了/不存在=没有遗留条目，不提示 */ }
    if (legacyEntries.length > 0) {
      pushCheck(checks, {
        name: "wao_worktree_local_state",
        pass: true,
        level: "info",
        detail: `cwd 是链接工作树，本地状态 [${legacyEntries.join(", ")}] 留在工作树的 ${waoDecisionsDir}——主工作树看不到它们；删这棵树前先核对，把要留的合并到 ${waoStateDir} 对应位置（两边可能都有 map.md）`,
        fix: `删工作树前把 ${legacyEntries.join("、")} 核对后合并到 ${waoStateDir} 对应位置（两边可能都有 map.md）`,
      });
    }
  }

  // 8. invocation_method / 安装权威探测（TD-72 延伸 → TD-191⑥ 如实化，info 级，
  //    永不计入 verdict 判定）：旧版自述"WAO 故意不进 PATH"为绝对句——但
  //    bin/wao.js（npm link）恰是官方全局形态（M12-8F），机器上还可能并存
  //    陈旧 shim 与技能槽位整仓拷贝（决定 0107 起槽位按宿主表 skillSlot 逐个
  //    盘点，不再写死 ~/.agents/skills 单槽位）。改为**只报事实不裁决**：PATH 上
  //    有没有 wao、版本是否漂移、skills 拷贝是否同步、本检出根在哪。三份安装
  //    权威收敛为一份属 Owner 机器裁定（TD-191⑥ 机器半），doctor 不替 Owner 选。
  //    TD-318 会审修：installLines 嵌的外部来源值（PATH 上的 wao 路径、
  //    wao --version 输出、junction 目标、分支名、各安装根 package.json 版本、
  //    skills 拷贝路径/版本）在拼行时就地 escapeControlChars——值里自带的换行
  //    若留进 detail，渲染端 invocation_method 的 split("\n") 例外会把它当程序
  //    自己的排版换行保留下来，伪造一行检查结果。程序用来排版的换行只来自
  //    join("\n")；探测用的原值（spawn 命令等）不经转义。
  const installLines = [];
  const whereWao = spawnSync(
    process.platform === "win32" ? "where" : "which",
    ["wao"], { encoding: "utf8", windowsHide: true, timeout: 15000 },
  );
  const whereLines = whereWao.status === 0 ? (whereWao.stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean) : [];
  // Windows 上 where 返回多行（无扩展 sh 包装 / .cmd / .ps1）——优先可执行扩展，
  // 免得 spawn 无扩展包装拿不到版本、把"未知"误报成漂移。
  const waoPath = (process.platform === "win32"
    ? (whereLines.find((l) => /\.(cmd|exe)$/i.test(l)) ?? whereLines[0])
    : whereLines[0]) ?? null;
  let shimVersion = null;
  if (waoPath) {
    installLines.push(`全局 \`wao\` 在 PATH：${escapeControlChars(waoPath)}`);
    shimVersion = "未知";
    try {
      const v = spawnSync(`"${waoPath}" --version`, { encoding: "utf8", windowsHide: true, timeout: 30000, shell: true });
      if (v.status === 0) shimVersion = (v.stdout ?? "").trim() || "未知";
    } catch { /* 探测失败如实报未知 */ }
    if (shimVersion === "未知") {
      installLines.push("shim 版本未探测到（无法与当前仓比对——如实报未知，不判漂移）。");
    } else if (shimVersion === WAO_VERSION) {
      installLines.push(`版本与当前仓一致（${escapeControlChars(WAO_VERSION)}）。`);
    } else {
      installLines.push(
        `版本漂移：PATH shim=${escapeControlChars(shimVersion)} vs 当前仓=${escapeControlChars(WAO_VERSION)}——宿主可能调到旧 WAO 行为；核对 PATH shim、技能链接目标与当前检出。`,
      );
    }
  } else {
    installLines.push("PATH 上无全局 \`wao\`——用 \`npm run cli -- <command>\`（经 Node 启动器）调用；这是仓内正常调用形态，不是安装缺失。");
  }
  // 技能槽位盘点（决定 0107）：按宿主表 skillSlot 逐槽位报告（按槽位路径去重），
  // 替换旧的 ~/.agents/skills 单槽位硬编码探测。槽位态本身仍是机器态、不判坏
  // （absent/linked-other/物理拷贝/断链一律 INFO——开发机/用户机的槽位态差异不
  // 该让 doctor 常态 DEGRADED）。唯一例外（本批）：absent 槽位且探测确认读它的
  // 宿主至少一家已注册 WAO MCP——这是真缺口：MCP 工具在、SKILL.md 操作手册不在
  // （接好 MCP 却没装技能的 Lead 有工具没手册），升 WARN 计入 verdict。注册状态
  // 复用 mcp status 的探测（statusWorkspace 同一套），只对 absent 槽位的宿主做
  // （codex 探测可能起子进程）——槽位都链接着的机器一次探测都不跑；未注册、
  // 探测 unknown 或抛错维持 INFO。对外口径不变："链接在"不等于"宿主已加载"——
  // 宿主是否真读该目录以宿主表 skillSlot 的核实证据为准。已安装的槽位照旧喂
  // 三根盘点（B 根：junction=同体零漂移；物理拷贝=漂移源，做 SKILL.md 同步检查，
  // TD-191⑥）。
  const checkoutRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  // 注入缝（与 userEnvReader/scopedEnvReader 同款惯例）：测试经 config.skillSlotInventory
  // 喂固定槽位事实、经 config.hostRegistrationProbe 喂固定注册状态，真 doctor 才
  // 读真实主目录——测试绝不碰主目录。
  const inventoryFn = config?.skillSlotInventory ?? skillSlotInventory;
  const registrationProbe = config?.hostRegistrationProbe ?? defaultRegistrationProbe;
  const slotInventory = inventoryFn({ checkoutRoot, homeDir: doctorHome });
  // 三根盘点（TD-191⑥ 一致性机制，Owner 2026-10-02 裁定 C=日常根）：收集各在场
  // 安装形态的版本事实，末尾统一做一致性裁决报告——只报事实与漂移，不自动选根。
  const rootVersions = [];
  let hotCheckoutReported = false;
  for (const slot of slotInventory) {
    const slotName = `skill_slot_${slot.dir.replace(/[\\/]+/g, "-").replace(/^\./, "")}`;
    const hostsText = slot.hosts.join("、");
    const noteTail = "链接在不等于宿主已加载（加载以宿主表 skillSlot 的核实证据为准）。";
    if (slot.state === "absent") {
      // 本批：缺槽位 + 确知已注册 → WARN（真缺口，见上方注释）；其余缺槽位仍是
      // INFO（未安装指引，不是坏——fresh 机器的正常初态）。升 WARN 须同时满足：
      //   ① 注册状态恰为 registered（指向本检出）——other_target 的宿主装的是
      //      别份 WAO 的技能，本检出的 doctor 不替它报缺口；
      //   ② 宿主任一技能目录（槽位 + alsoReads，如 codex 的 ~/.codex/skills）
      //      都没有 wao-orchestrator（任意形态）——装在宿主自己目录里不算缺。
      // 同槽位多家宿主共用时仍只出这一条（槽位粒度不变），detail 点名命中的那些。
      const confirmedHosts = [];
      for (const hostId of slot.hosts) {
        let state = "unknown";
        try {
          state = await registrationProbe(hostId, cwd, doctorHome);
        } catch {
          state = "unknown"; // 探测抛错维持 INFO——不因探测故障报缺口
        }
        if (state !== "registered") continue;
        const descriptor = findHostDescriptor(hostId);
        if (descriptor?.skillSlot && hostOwnsWaoSkillEntry(descriptor, doctorHome)) continue;
        confirmedHosts.push(hostId);
      }
      if (confirmedHosts.length > 0) {
        pushCheck(checks, {
          name: slotName,
          pass: true,
          level: "warn",
          detail: `宿主 ${confirmedHosts.join("、")} 的 WAO MCP 已注册指向本检出（这个宿主里的 Lead 有 WAO 工具），但该宿主读的技能目录里都没有 WAO 技能（${escapeControlChars(slot.slotPath)} 缺位）——Lead 看不到 SKILL.md 操作手册；run: npm run cli -- skill link --host <宿主>（先预览再 --apply）。${noteTail}`,
          fix: `npm run cli -- skill link --host ${confirmedHosts[0]} --apply（先预览${confirmedHosts.length > 1 ? `；也可用 --host ${confirmedHosts.slice(1).join(" / ")}` : ""}）`,
        });
        continue;
      }
      // 缺槽位是 INFO（未安装指引），不是坏——fresh 机器的正常初态。
      pushCheck(checks, {
        name: slotName,
        pass: true,
        level: "info",
        detail: `宿主 ${hostsText} 的技能槽位缺位（${escapeControlChars(slot.slotPath)}）——这个槽位里没有 WAO 链接；run: npm run cli -- skill link --host <宿主>（先预览再 --apply；读这个槽位的宿主：${hostsText}，选你装了的）。${noteTail}`,
        fix: `npm run cli -- skill link --host ${slot.hosts[0]} --apply（先预览${slot.hosts.length > 1 ? `；也可用 --host ${slot.hosts.slice(1).join(" / ")}，选你装了的宿主` : ""}）`,
      });
      continue;
    }
    if (slot.state !== "linked-current") {
      const stateText = {
        "linked-other": `junction 指向别处（${escapeControlChars(slot.target ?? "读取失败")}）——宿主可能加载另一份 WAO`,
        "not-a-link": "普通目录或文件（物理拷贝）——不维护拷贝同步，收敛方式=改为链接或删除（AGENT_ONBOARDING §2）",
        "broken-link": "链接存在但目标不可达——宿主发现不了 WAO skill",
        "unknown": "状态读不了（权限等）——如实报 unknown，不猜",
      }[slot.state] ?? `未知状态 ${slot.state}`;
      // Linux / macOS 的符号链接 rmdir 摘不掉（ENOTDIR），用 unlink。
      const runText = {
        "linked-other": windows
          ? "人工确认后用非递归 rmdir 摘掉这个链接（不要 Remove-Item -Recurse，会穿透删掉目标），再 skill link"
          : "人工确认后用 unlink 摘掉这个链接（路径末尾不带斜杠；不要用 rm -r，带斜杠时会穿透删掉目标），再 skill link",
        "broken-link": windows
          ? "用非递归 rmdir 摘掉这个断链，再 skill link"
          : "用 unlink 摘掉这个断链（路径末尾不带斜杠），再 skill link",
        "not-a-link": "确认它是 WAO 的物理拷贝或无关文件后删掉（它不是链接，按普通文件或目录删），再 skill link",
        "unknown": "先查清读不了的原因（如权限），查明之前不要删；查明后按实际状态处理",
      }[slot.state] ?? "人工检查";
      pushCheck(checks, {
        name: slotName,
        pass: true,
        level: "info",
        detail: `宿主 ${hostsText} 的技能槽位（${escapeControlChars(slot.slotPath)}）：${stateText}；run: ${runText}（skill unlink 只删指向本检出的链接，不处理这种状态）。${noteTail}`,
        fix: `${runText}；之后 npm run cli -- skill link --host ${slot.hosts.length > 1 ? "<宿主>" : slot.hosts[0]}（先预览再 --apply；无 --force${slot.hosts.length > 1 ? `；读这个槽位的宿主：${hostsText}，选你装了的` : ""}）`,
      });
    } else {
      pushCheck(checks, {
        name: slotName,
        pass: true,
        level: "info",
        detail: `宿主 ${hostsText} 的技能槽位是 junction → 当前检出根（${escapeControlChars(slot.slotPath)}）。${noteTail}`,
      });
    }
    // B 根事实：已安装的槽位读版本进 rootVersions（junction 与拷贝同源读槽位下的 package.json）。
    const slotSkillMd = join(slot.slotPath, "SKILL.md");
    if (!existsSync(slotSkillMd)) continue;
    const slotPkg = join(slot.slotPath, "package.json");
    const slotVersion = existsSync(slotPkg)
      ? (() => { try { return JSON.parse(readFileSync(slotPkg, "utf8")).version ?? "未知"; } catch { return "未知"; } })()
      : null;
    if (slot.state === "linked-current" || slot.state === "linked-other") {
      // 验收修（astra+opus，TD-191⑥）：不预断目标就是 A（当前检出）——如实显示
      // 实际目标；linked-current 已由槽位状态判定，linked-other 显示原目标。
      rootVersions.push([`B skills 槽位 ${slot.dir}（junction）`, slotVersion ?? "未知"]);
      installLines.push(`skills 槽位 ${slot.dir} 是 junction/symlink → ${escapeControlChars(slot.target ?? "读取失败")}（与该目标同体、天然零拷贝漂移；对照下方"当前检出"行判断是否同一份）。`);
      // 决定 0049 advisory（kimi+opus 会审共同风险项，advisory 不阻断）：junction
      // 换来零漂移的同时丢掉了开发/执行隔离——目标恰为当前检出时，全局入口跑的
      // 就是这份检出的实时状态。如实报告其分支与脏态：非 main 或有未提交改动时
      // 提醒"全局入口正在执行开发中代码"。多槽位同目标只报一次（同一份检出）。
      if (slot.state === "linked-current" && !hotCheckoutReported) {
        hotCheckoutReported = true;
        let branch = "未知";
        let dirtyCount = -1;
        try {
          branch = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: checkoutRoot, encoding: "utf8", windowsHide: true, env: gitChildEnv() }).stdout?.trim() || "未知";
          const st = spawnSync("git", ["--no-optional-locks", "status", "--porcelain"], { cwd: checkoutRoot, encoding: "utf8", windowsHide: true, env: gitChildEnv() }).stdout ?? "";
          dirtyCount = st.split("\n").filter((l) => l.trim().length > 0).length;
        } catch { /* 探测失败如实未知 */ }
        const hot = (branch !== "main" && branch !== "未知") || dirtyCount > 0;
        installLines.push(
          `junction 目标=当前检出：分支 ${escapeControlChars(branch)}${dirtyCount >= 0 ? `、未提交改动 ${dirtyCount} 处` : ""}${hot ? "——全局入口正在执行开发中代码（advisory，不阻断）" : "（开发面干净）"}。`,
        );
      }
    } else if (slot.state === "not-a-link") {
      rootVersions.push([`B skills 拷贝 ${slot.dir}`, slotVersion ?? "未知"]);
      const repoSkillPath = join(checkoutRoot, "SKILL.md");
      let inSync = null;
      try {
        const a = await readFile(repoSkillPath, "utf8");
        const b = await readFile(slotSkillMd, "utf8");
        inSync = a === b;
      } catch { /* 读失败如实报未探测 */
      }
      installLines.push(
        inSync === null
          ? `skills 整仓拷贝在场（${escapeControlChars(slot.slotPath)}；同步性未探测）。`
          : inSync
            ? `skills 整仓拷贝（${escapeControlChars(slot.dir)}）与当前仓同步（SKILL.md 一致；版本 ${escapeControlChars(slotVersion ?? "未知")}）。`
            : `skills 整仓拷贝（${escapeControlChars(slot.dir)}）与当前仓**不同步**（SKILL.md 有差异；版本 ${escapeControlChars(slotVersion ?? "未知")}）——宿主可能加载旧技能。`,
      );
    }
  }
  // C 根（installer 形态，AGENT_ONBOARDING §4a 默认 %USERPROFILE%\wao）
  const installerPkg = join(doctorHome, "wao", "package.json");
  if (existsSync(installerPkg)) {
    let cv = "未知";
    try { cv = JSON.parse(readFileSync(installerPkg, "utf8")).version ?? "未知"; } catch { /* 如实未知 */ }
    rootVersions.push(["C installer 根", cv]);
    installLines.push(`installer 根在场：${escapeControlChars(join(doctorHome, "wao"))}（版本 ${escapeControlChars(cv)}）。`);
  }
  if (shimVersion !== null && shimVersion !== "未知") rootVersions.push(["PATH 全局 shim", shimVersion]);
  // onboarding 毛刺修：resolve 规范化——字符串拼接会带出 "...\src\commands\..\.."
  // 这样的未解析路径，陌生人对照"当前检出"行判断安装形态时会多一道困惑。
  installLines.push(`当前检出（安装权威候选之一）：${escapeControlChars(resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."))}（版本 ${escapeControlChars(WAO_VERSION)}）`);
  rootVersions.push(["A 当前检出", WAO_VERSION]);
  // 一致性裁决报告：在场形态 ≥2 且版本不齐 → 明示漂移与维护义务；只有一份在场
  // 则明示"唯一在册"，避免把单形态机器误报成漂移。rootVersions 存原值（一致性
  // 比对按真值），渲染时逐值转义（版本来自磁盘上的 package.json）。
  const present = new Set(rootVersions.map(([, v]) => v));
  if (rootVersions.length >= 2) {
    installLines.push(
      present.size === 1
        ? `安装形态 ${rootVersions.length} 份在场、版本一致（${escapeControlChars([...present][0])}）——一致性义务满足。`
        : `**安装形态版本漂移**：${rootVersions.map(([n, v]) => `${n}=${escapeControlChars(v)}`).join(" / ")}——多份并存时收敛为唯一一份检出，见 AGENT_ONBOARDING §2。`,
    );
  } else {
    installLines.push("在册安装形态唯一（当前检出）——无一致性义务。");
  }
  checks.push({
    name: "invocation_method",
    pass: true,
    level: "info",
    status: "info",
    severity: "info",
    detail: installLines.join("\n"),
  });

  // 9. TD-95 #11 --strict：JS parse smoke（防注释崩溃漏到运行时，复盘 #3 教训）。
  //    对 src/*.js 跑 node --check。非 strict 模式跳过（保持 doctor 快速）。
  if (options.strict) {
    const parseResult = _doctorParseSmoke();
    pushCheck(checks, {
      name: "parse_smoke",
      pass: parseResult.pass,
      detail: parseResult.detail,
      fix: parseResult.pass ? undefined : "修复解析失败的 .js 文件后重跑 wao doctor --strict",
    });
  }

  // 10. 分级 verdict（advisory 定位：verdict 行自带非门禁标注）。
  const fails = checks.filter((c) => c.status === "fail");
  const warns = checks.filter((c) => c.status === "warn");
  let verdict;
  if (fails.length > 0) {
    verdict = `BROKEN（${fails.length} fail${warns.length > 0 ? `, ${warns.length} warn` : ""}）`;
  } else if (warns.length > 0) {
    verdict = `DEGRADED（${warns.length} warn）`;
  } else {
    verdict = "HEALTHY";
  }
  verdict += "（advisory，非门禁）";
  if (options.warnAsError && warns.length > 0) {
    verdict += "（--warn-as-error）";
  }

  if (options.format === "json") {
    // 加性强化：顶层 schemaVersion/advisory 为新增字段；每个 check 增加 status/severity/fix；
    // name/pass/detail/level 兼容保留（既有消费者不受影响）。
    console.log(JSON.stringify({ schemaVersion: 1, advisory: true, verdict, checks }, null, 2));
  } else {
    console.log(`WAO Doctor: ${verdict}`);
    for (const c of checks) {
      const label = c.level === "warn" ? "WARN" : (c.level === "info" ? "INFO" : (c.pass ? "OK" : "FAIL"));
      // TD-318: name/detail 都可能携带配置来源值（未知 backend、cwd/binary 路径、
      // env 名、dispatchHold）——转义后换行/控制字符无法伪造一行检查结果。唯一
      // 例外 invocation_method：它的 detail 是刻意 join("\n") 的多行排版，动态值
      // 已在拼 installLines 时转义（见步骤 8 的 TD-318 会审修），这里逐段转义
      // 保留程序自己的换行，不破坏排版。
      const name = escapeControlChars(c.name);
      const detail = c.name === "invocation_method"
        ? String(c.detail).split("\n").map(escapeControlChars).join("\n")
        : escapeControlChars(c.detail);
      console.log(`  [${label}] ${name}: ${detail}`);
    }
  }
  if (fails.length > 0 || (options.warnAsError && warns.length > 0)) process.exitCode = 1;
}
