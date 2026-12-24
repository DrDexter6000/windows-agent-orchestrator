import { execFile } from "node:child_process";
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

import { messageEvent, doneEvent } from "../runEvent.js";
import { isProcessPlaceholderSessionId, ProcessBackend, RESUMED_INSTRUCTIONS_HEADER } from "./processBackend.js";
import { quotaProcessEnv, readCliQuota } from "./cliQuota.js";
import { quotaWindow, strictNumber } from "./quotaRead.js";
import {
  AntigravityCliParser,
  ANTIGRAVITY_PERMISSION_MODE,
  normalizeWorkspacePath,
} from "./parsers/antigravityCli.js";

// Google Antigravity 官方命令行（`agy` 1.5.27，单个 exe）的 backend。接线事实全部来自
// 2026-12-09 在本机 1.5.27 上的只读探针（`agy --help`、一轮 stream-json、`--conversation`
// 续接、越界写被拒的 p1、沙箱外重跑被拒的 p10、设 ACL 后 git 可用的 p11；原文见
// docs/certification-runbook.md 原语表与 test/fixtures/antigravity-cli/）：
//
// 1. 启动（进程式）：`<agy.exe> --input-format stream-json --output-format stream-json
//    --model <model.id> --effort <effort> --sandbox --settings <JSON> [--conversation <id>] -p=`。
//    没有 `--cwd`——子进程的 cwd 就是工作树；`-p=` 必须带等号写成空值，否则 `-p` 会把
//    下一个参数吞成提示词（exit 2）。提示词走 stdin：写一行
//    `{"event":"user","message":{"content":"<文本>"}}` 后关闭 stdin，agy 跑完这一轮就退出。
// 2. settings 固定内联（一次性、不落盘、覆盖用户自己的 settings.json）：
//    `{"agentMode":"accept-edits","toolPermission":"proceed-in-sandbox",
//    "allowNonWorkspaceAccess":false,"enableTerminalSandbox":true,"disableSlashCommands":true}`。
//    agentMode 必须是 `accept-edits`（p21 实测）：`""` 时工作区内**新建文件**一律被 auto-deny
//    （只能改已有文件；内联 `permissions.allow` 规则也不起作用——三条车道真实试跑全部因此
//    失败）；`accept-edits` 下工作区内新建正常、写工作区外仍被拒、命令仍在沙箱里跑、「沙箱内
//    失败后重试」不会被挪到沙箱外。`auto` 绝不能用——实测沙箱内失败的命令会被原样在沙箱外
//    静默重跑（事件流里没有任何标记）；proceed-in-sandbox 下同样的重跑被拒（p10），
//    `accept-edits` 下也不会挪出去（p21）。失败关闭：init.permission_mode 必须回显
//    proceed-in-sandbox（accept-edits 下仍回显它），init.cwd 必须是本次工作树，首轮
//    init.model 必须是配置的 model.id——任何一项不符由解析器立即 done(failed)
//    （见 parsers/antigravityCli.js 的 checkAntigravityInit）。
// 3. 会话复用：`--conversation <conversation_id>` 跨进程续接（p6 实测会话记得上一轮暗号）；
//    id 取 init/result 的 conversation_id，runner 运行期补记进 session.created。续接轮的
//    init 不带 model（所以模型核对只在首轮）；续接轮照传 --model/--effort。
// 4. 角色合同：**没有系统提示词参数**。首轮按 kimi-web / zcode 的 prompt 级做法拼
//    `roleContract + "\n\n---\n\n" + <沙箱说明> + "\n\n---\n\n" + prompt`；续接轮按 processBackend
//    的续修纪律用 RESUMED_INSTRUCTIONS_HEADER 重述本轮合同，沙箱说明同样夹在合同之后、任务之前。
//    因此提示词在 spawn 时整体编成一行 stream-json 用户消息（promptViaStdin，stdin 关闭即开跑）；
//    沙箱说明只由 antigravityPromptText 注入这一处（见第 11 条）。
// 5. 环境：固定注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`（官方关后台自更新开关——WAO 不能
//    让 harness 在派发中途自己换版本）与 `USERPROFILE`/`HOME`（都指向 WAO 自己的 agy 主
//    目录 `<用户主目录>/.wao/runtimes/antigravity-cli/home`，所有 antigravity-cli 车道共用；
//    见 ANTIGRAVITY_RUNTIME_HOME_RELATIVE）。认证在系统凭据库里、与 Antigravity 桌面 App
//    共用登录：不传任何 API key，也没有 credentialEnv；envPolicy 的允许清单对该 backend
//    为空（GEMINI_API_KEY / GOOGLE_API_KEY 不在 SAFE_INHERITED_ENV，不会传给子进程）。就绪
//    检查只看 binary 在不在（BACKEND_CLI 的 `agy`），不运行 agy、不读凭据。
// 6. 终态与诊断：result.status SUCCESS 且无 denied_actions 才算成功；denied_actions 一律
//    失败（headless 模式下被拒后整轮立即结束——是 harness 拦截，不是 worker 把活干完了）；
//    其它 status 按 result.error 原话失败（额度/限流走 diagnosis 的通用容量判定；模型、
//    effort 不合法是配置错误，上游在开轮前就报 `invalid model selection …`）。
// 7. 写沙箱：命令跑在 Windows AppContainer 里、文件工具受 harness 权限策略约束，但 WAO
//    没有免模型的取证面（没有类似 `codex sandbox` 的子命令）——**不声明**
//    enforcesWriteSandbox，越界写取证走 containmentEvidence（上报的写入意图 + 写入事实）。
//    已知缺口与边界登记在 factory.js CAPABILITY_NOTES 的 antigravity-cli 项。
// 8. git 与沙箱（Owner 第 252 批续修 + 审查）：沙箱只能读工作区与系统目录；WAO 的链接工作树
//    里 `.git` 是**文件**，指向主仓库 `.git/worktrees/<name>`，主仓库 `.git` 在工作区外——
//    不授权时 worker 的 git 命令报 `not a git repository`。所以每次 spawn（起 agy 之前）在
//    src/backends/ 内自己求公共目录并授权：**不在工作树里跑 git**（审查实测：worker 改掉
//    `.git` 指针或 `commondir` 后，照着 `git rev-parse` 的说法就会去授权别的仓库），只读
//    文件并做反向核对——`.git` 是目录：不授权（有 `commondir` 文件时记一条事实）；`.git`
//    是文件：解析 `gitdir: X`，要求 `X\gitdir` 的内容（真实路径）等于 `<cwd>\.git`、
//    `X\commondir` 解析出的公共目录 C 与 X（真实路径）满足 `X == C\worktrees\<名>`，全部
//    通过才 `icacls C /grant *S-1-15-2-1:(OI)(CI)RX`（execFile + 参数数组、不经 shell、
//    无 /T、新角色自动继承、重复执行无害；超时 120s）。**所有比较前先 realpathSync.native**
//    （`\\?\` 扩展前缀、8.3 短路径、junction 都能绕开按字面字符串的「在工作区内」判断）；
//    取不到真实路径 → 不授权。任何一项不符或读取失败：不授权、不阻止派发、记一条 system
//    事实写明哪一项没核对上（**核对不符不提供手动命令**——不要手动补授；事实只写核对项，
//    不猜动机：布局与预期不符不等于有人动手脚）；只有 icacls 执行失败才附界内 stderr 尾 +
//    手动执行命令。授权事实整条裁到上限（`MAX_FACT_TEXT_CHARS`）：超长路径截断并以
//    `…<truncated>` 标出，手动命令与退出码不被切掉。
//    只读运行的私有克隆是另一种形状（`.git` 是**目录**，对象库借自源仓）：`git clone
//    --shared` 把源仓的对象目录写进 `.git/objects/info/alternates`，那个目录同样在沙箱读
//    不到，worker 的 git 一律报 `bad object HEAD`。所以对它走同一条授权路径，但源仓**只认
//    控制面交下来的那个**（task 的中性字段 `cloneSourceRoot`，RunManager 在采用/新建私有克隆
//    时给）：会审谱系克隆（`<runDir>/.consult-lineage/clones/…`）与 lead_workspace 按代克隆
//    （`<runDir>/.lead-workspace/clones/…`）都不在源仓里，从工作区往上找只会找到无关仓库或
//    什么都找不到。**这个源目录必须自己就是仓库根**（自己的 `.git` 在；缺失时不往上改选
//    父仓，直接不授）。核对 alternates 的每一行（真实路径）都等于那个源仓对象库的真实路径；
//    源仓自己是链接工作树时按同一套 `gitdir` 回指 + 公共目录形状核对。通过才 icacls 那个
//    对象库，事实文案与链接工作树一致；没有这个字段（旧调用方）或没有 alternates 文件的
//    普通仓库不授。
//    事实版面原则：**写「可手动执行」的命令必须完整可用**——目标路径原样出现；放不下时先丢
//    stderr 尾、再丢说明，命令本身放不下就不给命令（改说路径过长、指向 docs/usage/lanes.md）。
//    链接工作树的依赖目录（第 317 批）：工作树里没有 `node_modules` 时 Node/tsc 往上找到主仓库的
//    `<仓库根>\node_modules`，同样需要同一套 AppContainer 只读权限（私有克隆不在 runDir 所属仓
//    外另授依赖目录）。仓库根只从已核对通过的公共目录 C 的父目录推出（不从工作区往上猜、不跑 git）；
//    只在工作区真实路径位于仓库根真实路径之内、`<仓库根>\node_modules` 存在且 `lstat` 为普通目录
//    （非 junction/符号链接/重解析点）、且其真实路径的父目录等于仓库根真实路径时才授 RX（不存在
//    不落事实；其余核对不符只落核对项事实且不给手动命令；icacls 失败按既有版面给 stderr 尾 + 完整
//    手动命令）。威胁模型：要防的是被放进仓库根的 junction/符号链接诱使控制面给仓库外目录（如
//    用户主目录）授 AppContainer 读权限；不防沙箱读到 `node_modules` 内容（这正是目的，且授权只有
//    RX 没有写）。已知局限：monorepo 子包各自的 `node_modules`、pnpm 全局存储等其他依赖位置
//    本批不处理；核对与 icacls 之间按路径重开（与 git 公共目录授权同一类竞态），非链接类重解析点
//    只靠真实路径比较兜底——能在这段时间改动仓库根的进程本来就有用户权限（沙箱进程写不到仓库根），
//    不在威胁模型内（sol 第 317 批审查，Lead 按口径收口）。
// 10. 无 result 的退出（复核收尾）：解析器**不为缺 result 发终态**（那会挡掉共享进程兜底的
//    退出码/stderr 尾，诊断就认不出额度用尽或登录失效）。后端在 handle.events 包装里处理：
//    收到共享兜底的 `done(completed)` 而本轮从未收到 result（说明是「退出码 0 却没有
//    result」）→ 改判为 `done(failed, 固定文案)`；非零退出照旧走共享兜底（带退出码与
//    stderr 尾）。
// 9. `.agents` 防线与威胁模型（p14/p21：工作区 `.agents\hooks.json` 的钩子命令在**沙箱外**执行；
//    accept-edits 下写文件工具能在工作区里建出它；上层目录的 `.agents` 不会被加载，只认 cwd
//    这一层）。威胁模型：
//    - **要防的**：worker 在本轮里改动工作区 `.agents`，由下一次 agy 启动（续接轮，或之后任何
//      人在这棵树里启动 agy）拿到沙箱外执行；手段不限（写文件工具、沙箱命令、其他工具，各种
//      路径写法都算）。
//    - **怎么防**：以「工作区 `.agents` 与主仓库 `.agents` 逐文件比对」为**唯一权威判定**。
//      每轮**启动前**比一次，不一致就拒绝启动（spawn 前抛错，不起 agy）；每轮**结束后**再比
//      一次，不一致就把本轮判失败（交付里不得带上）。结束比对必须**等 agy 进程真正退出**之后
//      再做：解析器的完成事件在 result 帧就到了，而 runner 收到完成事件后先打包交付、清理阶段
//      才杀进程树——中间这段空档里写进 `.agents` 的内容会进交付。所以包装收到完成事件后先
//      扣住，等进程退出（上限 `AGY_EXIT_WAIT_MS`=30s；超时走既有 `handle.abort` 进程树停止
//      路径，再等一轮），退出后才比对、才放出终态。`.agents` 本身是链接（junction/symlink）
//      一律拒绝；拿不到经过核对的主仓库根目录（私有克隆/普通仓库/核对没通过）时，`.agents`
//      里有任何文件就拒绝。运行中按路径拦截（解析器：写类工具目标落在 `<cwd>\.agents` 下立即
//      失败）只是为了**尽早停下**，不承担兜底，写法覆盖不全属已知局限。
//    - **不防的**：主仓库里本来就有的 `.agents`（Owner 自己的内容，照记事实）；Owner 自己
//      在树外启动 agy；**脱离进程树的孤儿进程**（中间一层已经退出）不会被停掉，它在比对
//      之后、交付打包之前写进 `.agents`，仍可能进入交付。这一点不做兜底：沙箱里新建
//      `.agents` 会被拒（p15）；交付本来就要经 Lead 审查，交付 diff 里出现 `.agents`
//      应当拒收。
//    主仓库根目录 = 第 8 条反向核对通过的公共目录 C 的父目录。
// 11. 沙箱内失败不越界（每轮用户消息里的固定说明）：命令在沙箱里因权限失败后，Gemini 有时会申请到
//    沙箱外重跑；WAO 的隔离设置拒绝这一步，agy 随即结束整轮（真实写代码试跑中多轮如此）。实测：
//    命令正常的非零退出不会结束整轮；提示里加一句「沙箱里失败时不要申请到沙箱外重跑，报告原因
//    继续」后，同一道写代码题完整跑完、隐藏测试全过。读工作区外的文件也会这样结束整轮，说明里同样写死。agy 没有系统提示词参数，所以这段说明由
//    antigravityPromptText 放进**每一轮**用户消息（角色合同之后、任务之前；没有角色合同时就在
//    任务之前），固定文本是 ANTIGRAVITY_SANDBOX_GUIDANCE——注入点只此一处。

// 注册表 binary 缺省（本机实际路径是 %LOCALAPPDATA%\agy\bin\agy.exe；代码不写死机器路径，
// 需要固定绝对路径时由注册表 binary 字段给）。
export const ANTIGRAVITY_DEFAULT_BINARY = "agy";

// AppContainer（ALL APPLICATION PACKAGES）的 SDDL 别名：给沙箱里的进程读+执行权限；
// (OI)(CI) 让 ACE 继承到子项——所以 icacls 不需要 /T。
export const ANTIGRAVITY_APP_CONTAINER_SDDL = "*S-1-15-2-1:(OI)(CI)RX";

const GITDIR_FILE_MAX_BYTES = 4096;
const ICACLS_TIMEOUT_MS = 120_000;
// 仓库自带 agy 钩子的相对路径（p14：钩子命令在沙箱外执行）。
const WORKSPACE_AGENTS_DIR = ".agents";
const WORKSPACE_HOOKS_RELATIVE = [WORKSPACE_AGENTS_DIR, "hooks.json"];
// `.agents` 拒绝启动 / 结束判失败的固定原因（写清哪一项/为什么）。
const WORKSPACE_AGENTS_MISMATCH_ERROR =
  "antigravity-cli refused to start: the workspace's .agents differs from the main repository's .agents "
  + "(or could not be verified), and agy loads .agents hooks from the workspace cwd and runs them OUTSIDE "
  + "the sandbox — refusing to start agy";
const AGENTS_CHANGED_FAILURE =
  "antigravity-cli failed this run: the workspace's .agents changed during the run (checked AFTER the "
  + "runtime process exited), and agy loads .agents hooks from the workspace cwd and runs them OUTSIDE the "
  + "sandbox on the NEXT start in this workspace — the run is failed and its delivery must not be used";
// 拒绝启动时附带的 git 核对事实/原因上限（spawn 失败没有事件流，只能进 run.error）。
const MAX_REFUSAL_DETAIL_CHARS = 700;
// 事实文本与 stderr 尾巴的界（进转录的 provider/工具文本不可信，不能整段回显）。
const MAX_FACT_TEXT_CHARS = 500;
const MAX_FACT_STDERR_CHARS = 240;
// 授权事实里路径可以很长（验证环境的 TEMP 路径就是这样）：超预算一律截断路径并以这个标记
// 标出截断（事实尾部的手动命令、退出码与 `; not granting anything` 原样保留）。
const FACT_TRUNCATION_MARKER = "…<truncated>";
// 授权失败事实里 stderr 尾值得留的最小长度（够判读"拒绝访问"这类原因）。
// 版面不够时先截/丢 stderr 尾——**写了「可手动执行」的命令必须完整可用**（见 grantFailureFact）。
const MIN_GRANT_STDERR_CHARS = 60;
// 「进程零退出、却从没收到 result」的固定失败文案（非零退出走共享兜底，带退出码/stderr）。
const RESULT_MISSING_ERROR = "antigravity-cli exited without a result event (没有收到 result 帧就结束——按进程失败处理)";
// 结束后比对必须等 agy 真正退出：给出上限，超时走既有进程树停止路径（handle.abort）再等一轮。
export const AGY_EXIT_WAIT_MS = 30_000;
// abort 之后进程仍不退出（连进程树都杀不动）：没法确认 `.agents` 没有被改——判失败，不无限等。
const AGENTS_UNVERIFIABLE_STOP_FAILURE =
  "antigravity-cli failed this run: the runtime process did not exit after the process-tree stop, so the "
  + "workspace's .agents could not be compared AFTER the process exited — refusing to report success";

// 每次运行的内联 settings（见文件头第 2 条）。键序稳定 = 命令行的字节稳定。
// agentMode 固定 accept-edits（`""` 无法在工作区内新建文件；auto 会把沙箱内失败的命令静默
// 挪到沙箱外——两者都不能用，见文件头）。
export const ANTIGRAVITY_SESSION_SETTINGS = Object.freeze({
  agentMode: "accept-edits",
  toolPermission: ANTIGRAVITY_PERMISSION_MODE,
  allowNonWorkspaceAccess: false,
  enableTerminalSandbox: true,
  disableSlashCommands: true,
});

export const ANTIGRAVITY_SETTINGS_JSON = JSON.stringify(ANTIGRAVITY_SESSION_SETTINGS);

// 关后台自更新（官方文档开关）。固定在 runtimeEnv 注入——车道 env 覆盖不了它。
export const ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV = "AGY_CLI_DISABLE_AUTO_UPDATE";

// WAO 自己的 agy 主目录（相对 WAO 进程的用户主目录）。不指着它时 agy 用 Owner 自己的
// `~/.gemini/config`：他在 Antigravity 里装的 MCP 服务与插件会出现在 worker 的工具清单里，
// 无头模式下模型第一步去调 MCP 就被拒，整轮失败（`denied_actions: mcp (McpTool)`）。
// 认证在系统凭据库、与主目录无关：agy 1.5.27 实测，指向一个空目录照常登录，并在该目录下
// 自建 `.gemini/antigravity-cli/…`，工具清单里不再有任何 MCP 工具（`init.tools` 列出的就是
// 本轮可用工具）。会话存储也落在这里——所以所有 antigravity-cli 车道共用这一个主目录，续接才
// 找得到前任会话；WAO 不复制、不读、不写 Owner 的 `~/.gemini`。
export const ANTIGRAVITY_RUNTIME_HOME_RELATIVE = join(".wao", "runtimes", "antigravity-cli", "home");

// agy 认的两个主目录变量（值相同）。固定在 runtimeEnv 注入——车道 env 覆盖不了它们。
export const ANTIGRAVITY_HOME_ENV_NAMES = Object.freeze(["USERPROFILE", "HOME"]);

// worker 不带 agy 的自带技能（2026-12-20 实测，agy 1.6.1）：agy 从主目录下的
// `.gemini/config/skills.json` 读一份顶层 exclude 名单，写进去后自带技能从列表里消失、
// 只剩项目自己的技能（Lead 实测）。名单只点名 6 个自带技能——antigravity_
// guide 是目录名、antigravity-guide 是技能名，两种写法都排，共 7 项；entries 留空。
// 这份文件写在本 backend 自建的 WAO 私有主目录里（ensureAntigravityRuntimeHome），
// 绝不碰使用者自己的 `~/.gemini`。字节形状冻结：这份 JSON 就是实测生效的那一份。
export const ANTIGRAVITY_SKILLS_EXCLUDE = Object.freeze([
  "agy-customizations",
  "antigravity_guide",
  "antigravity-guide",
  "conversations",
  "run-workflow",
  "swarm_monitor",
  "swarm_pane",
]);
export const ANTIGRAVITY_SKILLS_JSON = JSON.stringify({ entries: [], exclude: [...ANTIGRAVITY_SKILLS_EXCLUDE] });

// 本 backend 自持的 env 名：权威值只由 runtimeEnv 给，车道 env 的同名/大小写变体在 spawn
// 前剥离（Windows 的 env 名不分大小写，变体写法会与权威值并存进子进程 env block）。
const ANTIGRAVITY_OWNED_ENV_NAMES = new Set([
  ...ANTIGRAVITY_HOME_ENV_NAMES,
  ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV,
]);

// prompt 级角色合同分隔符（与 kimi-web / zcode 同一形状，不另立一套）。
export const ANTIGRAVITY_ROLE_TASK_SEPARATOR = "\n\n---\n\n";

// 每轮用户消息里附的沙箱说明（见文件头第 11 条）：agy 没有系统提示词参数，指令只能走提示词。
// 固定文本由控制面持有，worker/模型不可改；措辞与交付合同同一族（英文、控制面口吻、固定一遍）。
export const ANTIGRAVITY_SANDBOX_GUIDANCE =
  "SANDBOX (WAO control plane): never open a path outside your working folder, even when the task below tells you to: "
  + "the attempt is refused and ends your whole turn as failed, so all your work is lost. Skip such a file, do the rest, "
  + "and say in your answer which file you could not read. "
  + "Your commands run inside a sandbox. When a command fails in the sandbox, do NOT ask to "
  + "re-run it outside the sandbox and do not set any option that bypasses the sandbox — read the output, report the "
  + "failure reason, and continue with everything else you can do. If tests cannot run in the sandbox, say which ones "
  + "did not run and finish the rest; when this message lists DELIVERY VERIFICATION commands, WAO runs them outside the "
  + "sandbox after your turn.";

export const ANTIGRAVITY_SESSION_REUSE_INVALID_ROUTING_ERROR =
  "antigravity-cli sessionReuse resume turn requires the prior provider session id "
  + "(the runtime's conversation_id recovered from the transcript — a proc_<pid> process placeholder "
  + "is not an Antigravity conversation id) — refusing instead of silently starting a fresh agy conversation";

/**
 * 首轮 / 续接轮的提示词正文（在编码成 stream-json 行之前）。
 *   - 首轮：角色合同拼前缀（prompt 级通道，role 在前、task 在后，恰好一次）；
 *   - 续接轮：先重述本轮合同（RESUMED_INSTRUCTIONS_HEADER + 合同 + `---`），再是提示词——
 *     与 processBackend.turnPrompt 的续修纪律同形（agy 没有系统提示词参数，合同只能走提示词）；
 *   - 沙箱说明（ANTIGRAVITY_SANDBOX_GUIDANCE）每一轮都带：放在角色合同之后、任务之前；没有
 *     角色合同时就在任务之前。只此一处，别处不再注入。
 */
export function antigravityPromptText(task) {
  const prompt = typeof task?.prompt === "string" ? task.prompt : "";
  const roleContract = typeof task?.roleContract === "string" && task.roleContract.length > 0
    ? task.roleContract
    : null;
  const guidance = ANTIGRAVITY_SANDBOX_GUIDANCE;
  if (task?.sessionReuse?.turn === "resume") {
    if (roleContract === null) return `${guidance}${ANTIGRAVITY_ROLE_TASK_SEPARATOR}${prompt}`;
    return `${RESUMED_INSTRUCTIONS_HEADER}\n\n${roleContract}\n\n---\n\n${guidance}\n\n---\n\n${prompt}`;
  }
  if (roleContract === null) return `${guidance}${ANTIGRAVITY_ROLE_TASK_SEPARATOR}${prompt}`;
  return `${roleContract}${ANTIGRAVITY_ROLE_TASK_SEPARATOR}${guidance}${ANTIGRAVITY_ROLE_TASK_SEPARATOR}${prompt}`;
}

/** stdin 的 stream-json 用户消息行（一行 NDJSON；内容里的换行由 JSON 转义）。 */
export function antigravityUserLine(text) {
  return `${JSON.stringify({ event: "user", message: { content: text } })}\n`;
}

/** 事实文本的单行化 + 界（转录里的 provider/工具文本不可信，不能整段回显）。 */
function collapseForFact(value, max) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (text.length === 0) return null;
  if (text.length <= max) return text;
  return max <= 1 ? text.slice(0, max) : `${text.slice(0, max - 1)}…`;
}

/** 一条后端事实（system message：进转录供审计，但不是 usable effect——同 deepseek-acp 先例）。 */
function backendFact(text) {
  const bounded = collapseForFact(text, MAX_FACT_TEXT_CHARS) ?? "antigravity-cli fact";
  return messageEvent("system", [{ type: "text", text: bounded }]);
}

/**
 * 一条后端事实，**原样**（不做空白归一化）：事实里可能有一条给 Owner 复制执行的手动命令，
 * 路径里的连续空格必须原样保留（压成一个空格会指到别的路径）。描述部分（如 stderr 尾）
 * 由调用方自己先归一化。只兜上限，别的字节不动。
 */
function rawFact(text) {
  const value = String(text ?? "");
  if (value.length === 0) return backendFact("antigravity-cli fact");
  const bounded = value.length > MAX_FACT_TEXT_CHARS
    ? `${value.slice(0, MAX_FACT_TEXT_CHARS - 1)}…`
    : value;
  return messageEvent("system", [{ type: "text", text: bounded }]);
}

/** 按预算截断（保留头部 + 截断标记；标记也算预算，结果不超过 budget）。 */
function truncateForFact(text, budget) {
  if (budget <= 0) return "";
  if (text.length <= budget) return text;
  if (budget <= FACT_TRUNCATION_MARKER.length) return text.slice(0, budget);
  return `${text.slice(0, budget - FACT_TRUNCATION_MARKER.length)}${FACT_TRUNCATION_MARKER}`;
}

/**
 * 一条带路径的授权事实：`before + <variable> + tail`，整条不超过上限。variable 通常是路径
 * （验证环境的 TEMP 路径可以很长）：按剩余预算截断并以 `…<truncated>` 标出；tail 原样保留，
 * 所以 `; not granting anything` 不会被切掉。路径原样写（不归一化空白）。
 */
function grantPathFact(before, variable, tail) {
  const room = MAX_FACT_TEXT_CHARS - before.length - tail.length;
  return rawFact(`${before}${truncateForFact(String(variable ?? ""), room)}${tail}`);
}

/**
 * 授权失败事实。两条硬纪律：
 *   1. **一旦写「可手动执行」，那条命令必须完整可用**——`icacls "<目标路径>" /grant "<SDDL>"`
 *      与退出码作为一个整体原样拼进事实（不截断、不归一化空白：路径里的连续空格要保留）。
 *   2. **预算按实算**：每个候选都是拼好的整条事实，长度就是它的 `.length`，不做固定前缀估算。
 * 版面不够时按「描述从全到简」让位：先截/丢 stderr 尾 → 丢「派发继续」说明 → 缩短标题/提示
 * （必要时连 `antigravity-cli git sandbox grant: ` 标题都让掉）→ 退出码 → 提示 → 最后
 * **命令本体是压轴的交付物**：它自己 ≤500 就一定给（450–459 字符的路径下命令放得下、
 * 提示与退出码放不下）。命令本体都放不下才不给命令：不写「可手动执行」，改说路径过长、
 * 按 `docs/usage/lanes.md`「git 与沙箱」手动授权。
 */
function grantFailureFact(target, grant, {
  prefix = "antigravity-cli git sandbox grant",
  continuation = " — 派发继续，git 命令可能报 not a git repository",
} = {}) {
  const exit = grant.exit ?? "?";
  const command = `icacls "${target}" /grant "${ANTIGRAVITY_APP_CONTAINER_SDDL}"`;
  const exitNote = `（icacls exit ${exit}）`;
  const stderrSeparator = "；stderr: ";
  // stderr 尾是描述：先归一化空白（受它自己的上限管），再按剩余预算截。
  const stderrDetail = collapseForFact(grant.stderr, MAX_FACT_STDERR_CHARS);
  const heads = [
    `${prefix}: WAO 自动授权失败，可手动执行 `,
    `${prefix}: 可手动执行 `,
    `${prefix}: `,
    "WAO 自动授权失败，可手动执行 ",
    "可手动执行 ",
  ];
  // 候选 = 拼好的整条事实（从全到简）。命令本体永远排最后且只在它自己放得下时
  // 才成为事实——「提示」与「退出码」各自只在整条仍放得下时才留。
  const cores = [
    ...heads.map((head) => `${head}${command}${exitNote}`),
    `${command}${exitNote}`, // 提示让位，退出码留住（判读要用）
    `${heads[heads.length - 1]}${command}`, // 退出码让位，最短提示留住
    command, // 只剩命令本身：放得下就给，绝不改说「路径过长」
  ];
  for (const core of cores) {
    if (core.length > MAX_FACT_TEXT_CHARS) continue;
    const stderrRoom = MAX_FACT_TEXT_CHARS - core.length - stderrSeparator.length - continuation.length;
    if (stderrDetail !== null && stderrRoom >= MIN_GRANT_STDERR_CHARS) {
      const detail = truncateForFact(stderrDetail, Math.min(MAX_FACT_STDERR_CHARS, stderrRoom));
      return rawFact(`${core}${stderrSeparator}${detail}${continuation}`);
    }
    if (core.length + continuation.length <= MAX_FACT_TEXT_CHARS) return rawFact(`${core}${continuation}`);
    return rawFact(core);
  }
  // 命令本体放不下：不给命令、不写「可手动执行」——说清路径过长 + 指向手册。
  const fallback = `${prefix}: WAO 自动授权失败`
    + `（icacls exit ${exit}）；目标路径过长（${target.length} 字符），事实里放不下完整的手动命令——`
    + "请按 docs/usage/lanes.md「git 与沙箱」的做法手动授权";
  const room = MAX_FACT_TEXT_CHARS - fallback.length - stderrSeparator.length - continuation.length;
  const detail = stderrDetail !== null && room >= MIN_GRANT_STDERR_CHARS
    ? truncateForFact(stderrDetail, Math.min(MAX_FACT_STDERR_CHARS, room))
    : null;
  if (detail !== null) return rawFact(`${fallback}${stderrSeparator}${detail}${continuation}`);
  return rawFact(fallback.length + continuation.length <= MAX_FACT_TEXT_CHARS
    ? `${fallback}${continuation}`
    : fallback);
}

/**
 * 公共目录核对不通过的原因（事实正文）。`code` 闭集来自 `_verifiedLinkedCommonDir` /
 * `_sourceCommonDir`；`who` 区分工作区自己（"workspace"）与私有克隆的源仓（"source"），
 * 同一个 code 两种措辞。只写核对项与值——布局与预期不符不等于有人动了手脚，事实里不写
 * 篡改推测（不给手动命令这条纪律独立存在）。
 */
function gitRefusalReason(code, detail, who = "workspace") {
  const source = who === "source";
  const subject = source ? "the source repository's" : "the workspace's";
  switch (code) {
    case "pointer_unparseable":
      return `could not parse a \`gitdir:\` pointer in ${subject} .git file (${detail})`;
    case "worktree_unresolvable":
      return `the ${source ? "source repository's " : ""}\`gitdir:\` target has no resolvable real path (${detail})`;
    case "worktree_not_dir":
      return `the ${source ? "source repository's " : ""}\`gitdir:\` target is not a readable directory (${detail})`;
    case "back_pointer_unreadable":
      return source
        ? `could not read the source repository's worktree \`gitdir\` file (${detail})`
        : `could not read the worktree's \`gitdir\` file (${detail})`;
    case "dotgit_unresolvable":
      return source
        ? "could not resolve the source repository's .git real path"
        : "could not resolve this workspace's .git real path";
    case "back_pointer_mismatch":
      return source
        ? "the source repository's worktree `gitdir` file does not point back at its .git"
        : "the worktree's `gitdir` file does not point back at this workspace's .git";
    case "common_unresolvable":
      return source
        ? "could not resolve the source repository's common dir from its `commondir` file"
        : "could not resolve the common dir's real path from the worktree's `commondir` file";
    case "worktree_shape":
      return `${source ? "the source repository's " : "the "}worktree gitdir is not exactly `
        + "`<common dir>\\worktrees\\<name>`";
    case "dotgit_unreadable":
      return `could not read the source repository's .git (${detail})`;
    case "dotgit_odd":
      return `the source repository's .git is not a normal repository git dir (${detail})`;
    default:
      return `git metadata of ${source ? "the source repository" : "the workspace"} could not be verified (${detail})`;
  }
}

/** 主目录变量的固定值表（values 相同：agy 两个变量都认）。 */
function antigravityHomeEnv(dir) {
  const env = {};
  for (const name of ANTIGRAVITY_HOME_ENV_NAMES) env[name] = dir;
  return env;
}

/**
 * WAO 自己的 agy 主目录（`<WAO 进程的用户主目录>/.wao/runtimes/antigravity-cli/home`），
 * 不存在就建，返回绝对路径。建不出来直接失败——绝不把 Owner 的主目录交给 agy（那会让他
 * 装的 MCP 与插件进 worker 的工具清单）。homeDirFn 是测试注入缝（缺省 os.homedir）。
 * 建好后还保证自带技能的排除名单在场（ANTIGRAVITY_SKILLS_JSON，私有主目录内的
 * `.gemini/config/skills.json`）：内容相同不动，文件缺失或被改过就整份重写（临时文件 +
 * rename）。写不出来同样直接失败——名单不在场，agy 的自带技能就会进 worker 的工具清单
 * （与主目录同一条"宁可拒绝派发"的口径）。
 */
function ensureAntigravityRuntimeHome(homeDirFn, renameFn = renameSync) {
  const dir = join(homeDirFn(), ANTIGRAVITY_RUNTIME_HOME_RELATIVE);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    throw new Error(
      `antigravity-cli could not create WAO's own agy home directory (${dir}): `
      + `${String(error?.message ?? error)} — refusing to start agy with the Owner's home directory `
      + "(that would expose the Owner's MCP servers and plugins to the headless worker)",
    );
  }
  ensureAntigravitySkillsExclusion(dir, renameFn);
  return dir;
}

/**
 * 自带技能排除名单的在场保证（见 ANTIGRAVITY_SKILLS_JSON 的注释）。读取失败按"要写"
 * 处理，真正的失败由写路径如实上报。重写走**每次唯一**的临时文件（含 pid 与随机串——
 * 并发派发共用一个主目录，固定名会让两个写者互踩）+ rename（同卷原子替换，Windows 上
 * rename 会覆盖已存在的目标文件）；catch 只清理自己刚写的那个临时文件。rename 失败后
 * **再读一次目标**：另一个写者可能已经把期望字节写好（同一名单，写谁的都是同一份），
 * 已是期望字节就按成功收场；仍不对才拒绝派发。renameFn 是测试注入缝（缺省 renameSync）。
 */
function ensureAntigravitySkillsExclusion(home, renameFn = renameSync) {
  const target = join(home, ".gemini", "config", "skills.json");
  let current = null;
  try {
    current = readFileSync(target, "utf8");
  } catch {
    current = null;
  }
  if (current === ANTIGRAVITY_SKILLS_JSON) return;
  const temp = `${target}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}.wao-tmp`;
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(temp, ANTIGRAVITY_SKILLS_JSON, "utf8");
    renameFn(temp, target);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch { /* 只清自己的临时文件；清理尽力，不遮盖真实失败 */ }
    // rename 失败不必然是坏事：并发下另一个写者可能已经把名单写好（同一份字节）。
    let settled = null;
    try { settled = readFileSync(target, "utf8"); } catch { settled = null; }
    if (settled === ANTIGRAVITY_SKILLS_JSON) return;
    throw new Error(
      `antigravity-cli could not write the worker skills exclusion (${target}): `
      + `${String(error?.message ?? error)} — refusing to start agy without it `
      + "(agy's built-in skills would show up in the worker's tool list)",
    );
  }
}

/**
 * 剥离车道 env 里的 backend 自持名（见 ANTIGRAVITY_OWNED_ENV_NAMES）——大小写不敏感，
 * 让 runtimeEnv 成为这些名字的唯一权威来源（与 claude-code 的 backend-owned env 同款）。
 */
function withoutBackendOwnedEnv(agent) {
  const env = agent?.env;
  if (env === null || typeof env !== "object") return agent;
  const kept = {};
  let stripped = false;
  for (const [name, value] of Object.entries(env)) {
    if (ANTIGRAVITY_OWNED_ENV_NAMES.has(name.toUpperCase())) {
      stripped = true;
      continue;
    }
    kept[name] = value;
  }
  return stripped ? { ...agent, env: kept } : agent;
}

/** 车道的额度组：Claude / GPT 模型（`claude-`、`gpt-` 开头）读 `3p-` 桶，其余读 `gemini-` 桶；两组额度互不共用。 */
export function antigravityQuotaGroup(agent) {
  return /^(claude|gpt)-/.test(antigravityModelId(agent)) ? "3p" : "gemini";
}

/** 车道的模型 id（去首尾空白；没有就是 ""）：派发参数、init 核对与额度组共用这一个归一，不另做大小写折叠。 */
function antigravityModelId(agent) {
  return typeof agent?.model?.id === "string" ? agent.model.id.trim() : "";
}

/** `agy usage --json` → 读数事实：同一份输出里有两组额度，只取 `group`（"gemini"（缺省）或 "3p"）的桶。 */
export function projectAntigravityUsage(text, group = "gemini") {
  const windows = JSON.parse(text).command.data.groups
    .flatMap((entry) => entry.buckets)
    .filter((bucket) => bucket.id.startsWith(`${group}-`))
    .map((bucket) => quotaWindow({ "5h": 300, weekly: 10080 }[bucket.window] ?? null,
      (1 - strictNumber(bucket.remaining_fraction)) * 100, bucket.reset_time ? Date.parse(bucket.reset_time) : null));
  return { limits: [{ limitId: null, limitName: null, windows }] };
}

/**
 * 读一个小文本文件（`.git` 指针 / 工作树 gitdir 里的 `gitdir`、`commondir` 都是几行大小）。
 * 用 open+read 有界读取，绝不为一个被改坏的 `.git` 文件整份吃进内存；任何读取失败都返回
 * 原因，由调用方翻译成「不授权 + 一条事实」。
 */
function readSmallTextFile(filePath) {
  let fd = null;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return { ok: false, reason: "not a regular file" };
    fd = openSync(filePath, "r");
    const buffer = Buffer.alloc(GITDIR_FILE_MAX_BYTES);
    const bytes = readSync(fd, buffer, 0, GITDIR_FILE_MAX_BYTES, 0);
    return { ok: true, text: buffer.subarray(0, bytes).toString("utf8") };
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* 关闭失败不改变结论 */ }
    }
  }
}

/** 解析 `.git` 文件里的 `gitdir: X` 指针（第一处匹配；没有就是 null）。 */
export function parseGitdirPointer(text) {
  if (typeof text !== "string") return null;
  const match = /^\s*gitdir:\s*(.+?)\s*$/m.exec(text);
  if (match === null) return null;
  const value = match[1].trim();
  return value.length > 0 ? value : null;
}

/** 相对路径按基准目录解析成绝对路径（已是绝对路径的原样返回）。 */
function resolveFrom(baseDir, candidate) {
  return isAbsolute(candidate) ? candidate : resolve(baseDir, candidate);
}

/**
 * 取真实路径（解析 `\\?\` 扩展前缀、8.3 短路径与 junction/symlink）再归一化。
 * 返回 { real, normalized }；取不到（不存在 / 无权限 / 路径非法）→ null：调用方据此
 * **不授权**（fail-closed）。所有比较前一律走这里——否则 `\\?\<工作树>\fake` 这类写法能
 * 骗过按字面字符串的「在工作区内」判断，让控制面对工作区里的伪造目录发 icacls。
 */
function realPathInfo(candidate, realpathFn = realpathSync.native) {
  if (typeof candidate !== "string" || candidate.trim().length === 0) return null;
  try {
    const real = realpathFn(candidate);
    const normalized = normalizeWorkspacePath(real);
    return normalized === null ? null : { real, normalized };
  } catch {
    return null;
  }
}

/**
 * 跑一个 execFile（参数数组、不经 shell）并归一结果：成功 {ok:true, stdout, stderr}，
 * 失败 {ok:false, exit, stdout, stderr}（stderr 缺时用 error.message；ENOENT 时 exit=null）。
 * 本函数从不抛错——调用方只把它当事实来源，不让它打断派发。
 */
function execFileOutcome(execFileFn, file, args, options) {
  return new Promise((resolvePromise) => {
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };
    try {
      execFileFn(file, args, options, (error, stdout, stderr) => {
        const out = typeof stdout === "string" ? stdout : String(stdout ?? "");
        const errText = typeof stderr === "string" ? stderr : String(stderr ?? "");
        if (error) {
          settle({
            ok: false,
            exit: typeof error.code === "number" ? error.code : null,
            stdout: out,
            stderr: errText.length > 0 ? errText : String(error.message ?? ""),
          });
          return;
        }
        settle({ ok: true, exit: 0, stdout: out, stderr: errText });
      });
    } catch (error) {
      settle({ ok: false, exit: null, stdout: "", stderr: String(error?.message ?? error) });
    }
  });
}

/** 归一后的路径 candidate 是否等于/位于 workspace 之内（归一值，Windows 已小写）。 */
function pathWithinWorkspace(candidate, workspace) {
  if (typeof candidate !== "string" || typeof workspace !== "string") return false;
  if (candidate === workspace) return true;
  return candidate.startsWith(workspace.endsWith(sep) ? workspace : `${workspace}${sep}`);
}

/** icacls（只在 Windows 上跑）的目录参数：统一用反斜杠（git 可能回带正斜杠的绝对路径）。 */
function icaclsTargetPath(absolutePath) {
  return absolutePath.replace(/\//g, "\\");
}

// `.agents` 比对：钩子文件很小，超过这个上限就当「无法核对」（拒绝启动，fail-closed），
// 免得一个 worker 造的大文件把每轮派发拖进整份读盘。
const AGENTS_COMPARE_MAX_BYTES = 4 * 1024 * 1024;

/**
 * 收集目录下的常规文件清单（相对路径 → { absolute, size }）。遇到非常规条目（符号链接/
 * 设备文件）或读不了的目录/文件，返回 { error } —— 调用方按「无法核对」拒绝启动。
 */
function listAgentsFiles(rootDir) {
  const files = new Map();
  const walk = (dir, prefix) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      return `could not read ${prefix.length === 0 ? "." : prefix}: ${String(error?.message ?? error)}`;
    }
    for (const entry of entries) {
      const absolute = join(dir, entry.name);
      const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        const nested = walk(absolute, relative);
        if (nested !== null) return nested;
        continue;
      }
      if (!entry.isFile()) return `not a regular file: ${relative}`;
      let size;
      try {
        size = statSync(absolute).size;
      } catch (error) {
        return `could not stat ${relative}: ${String(error?.message ?? error)}`;
      }
      if (size > AGENTS_COMPARE_MAX_BYTES) return `file too large to verify: ${relative}`;
      files.set(relative, { absolute, size });
    }
    return null;
  };
  const error = walk(rootDir, "");
  return error === null ? { files } : { error };
}

/** 一串 system 事实的正文（有界），用于把 git 核对原因带进 spawn 拒绝的报错。 */
function summarizeFactTexts(facts) {
  const texts = [];
  for (const fact of facts) {
    if (!Array.isArray(fact?.parts)) continue;
    const text = fact.parts
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .filter((value) => value.length > 0)
      .join(" ");
    if (text.length > 0) texts.push(text);
  }
  if (texts.length === 0) return "";
  return collapseForFact(texts.join(" | "), MAX_REFUSAL_DETAIL_CHARS) ?? "";
}

/** 比对 worktree 与主仓库的 `.agents` 树：一致返回 null，否则返回 { relative, reason }。 */
function compareAgentsTrees(workspaceAgentsDir, mainAgentsDir) {
  const workspace = listAgentsFiles(workspaceAgentsDir);
  if (workspace.error) return { relative: ".", reason: workspace.error };
  const main = existsSync(mainAgentsDir) ? listAgentsFiles(mainAgentsDir) : { files: new Map() };
  if (main.error) return { relative: ".", reason: main.error };
  for (const [relative, workspaceFile] of workspace.files) {
    const mainFile = main.files.get(relative);
    if (mainFile === undefined) {
      return { relative, reason: "exists only in the workspace (not in the main repository)" };
    }
    if (mainFile.size !== workspaceFile.size) return { relative, reason: "content differs (size)" };
    let identical;
    try {
      identical = readFileSync(workspaceFile.absolute).equals(readFileSync(mainFile.absolute));
    } catch (error) {
      return { relative, reason: `could not compare content: ${String(error?.message ?? error)}` };
    }
    if (!identical) return { relative, reason: "content differs" };
  }
  for (const relative of main.files.keys()) {
    if (!workspace.files.has(relative)) {
      return { relative, reason: "missing in the workspace (exists in the main repository)" };
    }
  }
  return null;
}

/** 从事件流里取下一条；到点返回 null（超时）。留一个错误结果对象，避免超时后被放弃的
 *  next() 拒绝时变成未处理拒绝。 */
async function nextIteratorStepOrTimeout(iterator, waitMs) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
  });
  try {
    return await Promise.race([
      iterator.next().then((step) => ({ step }), (error) => ({ error })),
      timeout,
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * 等事件流（= agy 进程）结束：一直取到 `done` 或超时。运行正常时这个生成器只有在子进程
 * close 之后才会结束，所以「取到结束」等价于「agy 已退出」。期间到达的事件在 result 之后
 * 解析器已不再翻译，直接丢弃。
 */
async function drainUntilStreamEnds(iterator, waitMs) {
  const deadline = Date.now() + waitMs;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    const outcome = await nextIteratorStepOrTimeout(iterator, remaining);
    if (outcome === null) return false;
    if (outcome.error !== undefined) throw outcome.error;
    if (outcome.step.done === true) return true;
  }
}

/** 收掉事件流生成器（释放它的 abort 监听；已经结束的生成器上是 no-op）。
 *  进程还活着时生成器可能挂在队列等待上，`.return()` 会被拖住——加个短上限，绝不让收尾
 *  把整条事件流卡死（未完成的 return 请求会在进程真的退出后自行处理）。 */
async function closeEventIterator(iterator) {
  let timer = null;
  try {
    await Promise.race([
      iterator.return?.(),
      new Promise((resolve) => { timer = setTimeout(resolve, 100); }),
    ]);
  } catch { /* 收尾失败不影响已经做出的结论 */ } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

// 会话 id 的形状（目录名的一段，不含任何路径分隔符）：uuid 形，至少 8 位。
const AGY_CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

/**
 * Antigravity CLI backend（进程式：一个 agy 进程 = 一轮运行）。
 *
 * 会话复用：运行时自产 conversation_id（init/result 的 conversation_id）；resume 轮由
 * spawn 权威从转录取回后 in-process 送达（`--conversation <id>`）。
 */
export class AntigravityCliBackend extends ProcessBackend {
  supportsRoleContract = true;
  supportsSessionReuse = true;

  // 一次执行一个进程：usage 是该次调用的合计（result.usage 的 total = input + output，
  // cache_read 单列——本运行范围，input 不含缓存）。
  usageScope = "run";
  inputIncludesCacheRead = false;
  // result/step usage 的 total_tokens = input + output，thinking 含在 output 里。
  outputIncludesReasoning = true;

  reportsTokenUsage = true;
  // run_command 的退出码只出现在 output 的文本里（`Command exited with code N.`），
  // 不是 wire 原生数值字段——如实不声明（reliability scorecard 的 requireCommands
  // 因此只能按文本推断，见 factory.js CAPABILITY_NOTES）。
  reportsCommandExitCode = false;

  // 命令跑在 AppContainer 沙箱里、文件工具受 harness 权限策略约束，但 WAO 没有免模型
  // 的取证面（无 `codex sandbox` 类子命令）——不声明；越界写取证走 containmentEvidence。
  enforcesWriteSandbox = false;

  // 提示词走标准输入（stdin 关闭即开跑），不占 Windows 命令行预算。
  promptViaStdin = true;

  /**
   * 表达力：`--model` 与 `--effort` 直接翻译；providerID/variant/contextWindow 没有 CLI
   * 参数面——表达不了的一律硬拒，不静默丢弃（与 minimax-code 同口径）。
   */
  validateAgentPolicy(agent) {
    if (agent?.model?.providerID !== undefined || agent?.model?.variant !== undefined) {
      throw new Error(
        "antigravity-cli backend cannot express model.providerID/model.variant "
        + "(only model.id is handed to the runtime via `--model` — rejected instead of silently dropping "
        + "routing fields)",
      );
    }
    if (agent?.model?.contextWindow) {
      throw new Error("antigravity-cli backend cannot express model.contextWindow (no CLI flag for it)");
    }
    // model.id 与 reasoning.effort 可以直接表达。
  }

  // 额度读取（契约见 factory 的 quotaReaderFor）：不跑模型。登录在系统凭据库、整机一份，
  // 同一额度组（antigravityQuotaGroup）的车道共用一次读取，两组各读各的、各占看板一格。
  quotaSource = "antigravity-usage";

  // 看板的订阅品牌（闭集在 application/quotaBoard.js）。
  brandOf() {
    return "antigravity";
  }

  /**
   * 生成产出清单的能力声明（共享代码 src/run/runOutputs.js 只读这个方法，不按运行时名字分支）：
   * 只收主会话目录 `<agy 主目录>/.gemini/antigravity-cli/brain/<主会话 id>/`（跳过 `.system_generated`），
   * 子代理另存的文件不收（真实运行实证子代理默认把生成文件落到主会话目录）。
   *
   * @param {{providerSessionId?: string|null}} input
   * @returns {{dirs: string[], skipDirNames: string[]}}
   */
  generatedOutputDirs({ providerSessionId = null } = {}) {
    if (typeof providerSessionId !== "string" || !AGY_CONVERSATION_ID_RE.test(providerSessionId)) {
      return { dirs: [], skipDirNames: [] };
    }
    // 运行时自己的目录名与 WAO 主目录路径里的那一段同名（不另写一份身份串）。
    const runtimeDirName = basename(dirname(ANTIGRAVITY_RUNTIME_HOME_RELATIVE));
    const root = join(this._homeDirFn(), ANTIGRAVITY_RUNTIME_HOME_RELATIVE, ".gemini", runtimeDirName, "brain");
    return { dirs: [join(root, providerSessionId)], skipDirNames: [".system_generated"] };
  }

  async quotaContext(agent, opts = {}) {
    const base = await quotaProcessEnv(this, withoutBackendOwnedEnv(agent), opts);
    return base.ok ? { ...base, scopeKey: `antigravity:${antigravityQuotaGroup(agent)}` } : base;
  }

  async readQuota(agent, opts) {
    return readCliQuota(this, agent, opts, {
      source: this.quotaSource, args: ["usage", "--json"],
      project: (text) => projectAntigravityUsage(text, antigravityQuotaGroup(agent)),
    });
  }

  constructor(opts = {}) {
    const {
      execFileFn = execFile,
      exitWaitMs = AGY_EXIT_WAIT_MS,
      homeDirFn = homedir,
      lstatFn = lstatSync,
      realpathFn = realpathSync.native,
      skillsRenameFn = renameSync,
      platform = process.platform,
      ...superOpts
    } = opts;
    super({
      parserClass: AntigravityCliParser,
      buildArgs: (agent, task) => {
        const args = ["--input-format", "stream-json", "--output-format", "stream-json"];
        const modelId = antigravityModelId(agent);
        if (modelId.length > 0) args.push("--model", modelId);
        if (agent.reasoning?.effort) args.push("--effort", agent.reasoning.effort);
        // 沙箱 + 每轮内联 settings（固定值；auto 模式禁用——见文件头第 2 条）。
        args.push("--sandbox", "--settings", ANTIGRAVITY_SETTINGS_JSON);
        // 会话复用：resume 轮续接运行时的 conversation；id 缺失/占位在派发前拒绝
        // （绝不静默开新会话）。
        if (task.sessionReuse?.turn === "resume") {
          const priorSessionId = task.priorProviderSessionId;
          if (typeof priorSessionId !== "string" || priorSessionId.length === 0
            || isProcessPlaceholderSessionId(priorSessionId)) {
            throw new Error(ANTIGRAVITY_SESSION_REUSE_INVALID_ROUTING_ERROR);
          }
          args.push("--conversation", priorSessionId);
        }
        // print 模式的空提示词旗标：必须带等号（`-p=`），否则 `-p` 吞掉下一个参数。
        args.push("-p=");
        // 车道 args 透传放在最后（ad-hoc 旗标）；托管旗标由 registry 拒绝。
        args.push(...(Array.isArray(agent.args) ? agent.args : []));
        return args;
      },
      // 认证在系统凭据库（与 Antigravity App 共用登录）：子进程不继承任何凭据 env 名。
      credentialEnvNames: () => [],
      // 控制面自持段（车道 env 覆盖不了）：关后台自更新 + WAO 自己的 agy 主目录。
      runtimeEnv: () => ({
        [ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV]: "true",
        ...antigravityHomeEnv(ensureAntigravityRuntimeHome(this._homeDirFn, this._skillsRenameFn)),
      }),
      ...superOpts,
    });
    this._platform = platform;
    // 沙箱 git 授权用的 execFile 注入缝（测试一律注入替身，绝不真改 ACL）。
    this._execFileFn = execFileFn;
    // 依赖目录 lstat / realpath 注入缝（测试验证重解析点与真实路径不符分支；缺省系统实现）。
    this._lstatFn = lstatFn;
    this._realpathFn = realpathFn;
    // 用户主目录注入缝（同 deepSeekAcp 的 _containmentPatchPathOverride）：测试指向临时主目录，
    // 绝不在这台机器真实的 ~/.wao 下建目录。runtimeEnv 在 spawn 时读它。
    this._homeDirFn = homeDirFn;
    // 技能名单写入的 rename 注入缝（测试造"rename 失败但别人已写好目标"的并发形状）。
    this._skillsRenameFn = skillsRenameFn;
    // 结束后比对等 agy 退出的上限（生产 30s；测试用小值，不拖慢套件）。
    this._exitWaitMs = Number.isFinite(exitWaitMs) && exitWaitMs > 0 ? exitWaitMs : AGY_EXIT_WAIT_MS;
    // 本轮解析器是否已收到 result（每次 spawn 换一个新对象，避免旧事件流读到新一轮状态）。
    this._runResultState = { seen: false };
  }

  /** binary 缺省 `agy`（PATH）；注册表写了 binary 时基类原样使用（绝对路径）。 */
  defaultBinary(_agent) {
    return ANTIGRAVITY_DEFAULT_BINARY;
  }

  /**
   * 解析器期望值：工作树（init.cwd）与首轮模型（init.model）。续接轮的 init 不带 model，
   * 传 null 跳过该项。委托基类保留会审谱系续接的 expectedSessionId。
   */
  parserOptions(agent, task) {
    const base = super.parserOptions(agent, task) ?? {};
    return {
      ...base,
      expectedWorkspace: typeof agent?.cwd === "string" ? agent.cwd : null,
      expectedPermissionMode: ANTIGRAVITY_PERMISSION_MODE,
      expectedModelId: task?.sessionReuse?.turn === "resume"
        ? null
        : (antigravityModelId(agent) || null),
      // 事件流包装要区分「零退出但没有 result」——解析器收到 result 时回调置位（见文件头第 10 条）。
      onResult: () => { this._runResultState.seen = true; },
    };
  }

  /**
   * 沙箱 git 核对（见文件头第 8 条）。**不跑 git、也不按字面路径比较**：先对 cwd、X（工作树
   * gitdir）、C（公共目录）与回指目标取真实路径（`realpathSync.native`），再做反向核对
   * （`.git` 指针 → 工作树 gitdir 的 `gitdir` 回指 → `commondir` → `X == C\worktrees\<名>`
   * → C 在工作树外）。只读运行的私有克隆（`.git` 是目录）走 `_verifyBorrowedObjects`：
   * 它借用的源仓对象库按控制面交下来的源工作区（中性字段 `cloneSourceRoot`）核对后授权。
   * 全部通过时把要授权的目录写进 `out.grantTargets`（授权由调用方在 `.agents` 检查之后执行，
   * 这样拒绝启动时不会白改 ACL），链接工作树另把主仓库根目录写进 `out.mainRoot`
   *（`.agents` 比对用）。
   *
   * 返回要进转录的事实（system message）。任何一项不符/读取失败/真实路径取不到：不授权、
   * 只记事实、绝不抛错——授权失败不阻止派发。事实只写核对项与值（对不上的是哪一项），
   * 不猜动机：布局与预期不符不等于有人动了手脚。
   */
  _verifyGitSandbox(agent, { cloneSourceRoot = null } = {}, out) {
    const cwd = typeof agent?.cwd === "string" && agent.cwd.length > 0 ? agent.cwd : null;
    if (cwd === null) return [];
    const workspace = realPathInfo(cwd, this._realpathFn);
    if (workspace === null) {
      // 目录都不在 → 按「没有 .git」处理（可能是仓库子目录，也可能根本不是 git 工作树）；
      // 目录在却取不到真实路径（权限/链接异常）→ 记一条事实、不授权（fail-closed）。
      let cwdIsDirectory = false;
      try { cwdIsDirectory = statSync(cwd).isDirectory(); } catch { cwdIsDirectory = false; }
      if (!cwdIsDirectory) return this._ancestorRepoFacts(cwd);
      return [grantPathFact(
        "antigravity-cli git sandbox grant: skipped — could not resolve the workspace's real path (",
        cwd,
        "); not granting anything",
      )];
    }
    const dotGit = join(cwd, ".git");
    let dotGitStat;
    try {
      dotGitStat = statSync(dotGit);
    } catch {
      // 工作树里没有 .git：可能是仓库子目录（上层有 .git），也可能根本不是 git 工作树。
      return this._ancestorRepoFacts(cwd);
    }
    if (dotGitStat.isDirectory()) {
      // 普通仓库：公共目录就是工作树里的 .git 目录，沙箱天然可读，不需要授权。
      // 但目录形的 .git 带 commondir 文件不是正常的仓库形状——不授权并记事实。
      if (existsSync(join(dotGit, "commondir"))) {
        return [backendFact(
          "antigravity-cli git sandbox grant: skipped — the workspace's .git is a directory that carries a "
          + "commondir file (unexpected for a normal repository); not granting anything",
        )];
      }
      // 只读运行的私有克隆也是目录形 `.git`：对象库借自源仓，另按下面那条路径授权。
      return this._verifyBorrowedObjects(cwd, workspace, cloneSourceRoot, out);
    }
    if (!dotGitStat.isFile()) {
      return [backendFact(
        "antigravity-cli git sandbox grant: skipped — the workspace's .git is neither a directory nor a "
        + "regular file; not granting anything",
      )];
    }

    const resolved = this._verifiedLinkedCommonDir(cwd);
    if (!resolved.ok) {
      return [grantPathFact(
        "antigravity-cli git sandbox grant: skipped — ",
        gitRefusalReason(resolved.code, resolved.detail, "workspace"),
        "; not granting anything",
      )];
    }
    // 公共目录的真实路径必须在本工作树之外（工作区里自造的 commondir 形状在这里被挡下；
    // `\\?\` 前缀与 8.3 短路径在真实路径上不再有歧义）。
    if (pathWithinWorkspace(resolved.common.normalized, workspace.normalized)) {
      return [backendFact(
        "antigravity-cli git sandbox grant: skipped — the resolved common dir is inside this workspace; "
        + "no grant needed",
      )];
    }
    // 全部核对通过：把公共目录的真实路径交回调用方（授权在 `.agents` 检查之后执行，
    // 拒绝启动时不白改 ACL；且回指文件/commondir 都按 X 的真实路径读取）。
    out.grantTargets.push({ path: resolved.common.real, kind: "git" });
    out.mainRoot = dirname(resolved.common.real);
    return this._verifyNodeModulesSandbox(workspace, resolved.common, out);
  }

  /**
   * 链接工作树所属主仓库的 `<仓库根>\node_modules` 核对（第 317 批，见文件头第 8 条）：
   * 仓库根只从已核对通过的公共目录 `common` 的父目录推出（不从工作区往上猜、不跑 git）。
   * 全部成立才把真实路径放进 `out.grantTargets`：
   *   1) `<仓库根>\node_modules` 存在（ENOENT 是正常情况，不授权也不落事实）；
   *   2) 工作区真实路径位于仓库根真实路径之内（否则 Node 往上找根本到不了它）；
   *   3) `lstat` 判定为普通目录，不是 junction / 符号链接 / 其他重解析点；
   *   4) `realpathSync.native` 可解析，且真实路径的父目录等于仓库根真实路径。
   * 其余任何核对不符或读取失败：不授权、不阻止派发、记一条 system 事实写明哪一项没核对上
   * （不给手动命令）。
   */
  _verifyNodeModulesSandbox(workspace, common, out) {
    const mainRootCandidate = dirname(common.real);
    if (mainRootCandidate === common.real) return [];
    const repoRoot = realPathInfo(mainRootCandidate, this._realpathFn);
    if (repoRoot === null) {
      return [grantPathFact(
        "antigravity-cli dependency sandbox grant: skipped — could not resolve the main repository root's real path (",
        mainRootCandidate,
        "); not granting anything",
      )];
    }
    const nodeModulesPath = join(repoRoot.real, "node_modules");
    let entry;
    try {
      entry = this._lstatFn(nodeModulesPath);
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      return [grantPathFact(
        "antigravity-cli dependency sandbox grant: skipped — could not inspect the main repository's node_modules (",
        `${nodeModulesPath}: ${String(error?.message ?? error)}`,
        "); not granting anything",
      )];
    }
    if (workspace.normalized === repoRoot.normalized
      || !pathWithinWorkspace(workspace.normalized, repoRoot.normalized)) {
      return [grantPathFact(
        "antigravity-cli dependency sandbox grant: skipped — the workspace is outside the main repository root (",
        repoRoot.real,
        "); not granting anything",
      )];
    }
    if (entry.isSymbolicLink()) {
      return [grantPathFact(
        "antigravity-cli dependency sandbox grant: skipped — the main repository's node_modules is a symbolic link or junction (",
        nodeModulesPath,
        "); not granting anything",
      )];
    }
    if (!entry.isDirectory()) {
      return [grantPathFact(
        "antigravity-cli dependency sandbox grant: skipped — the main repository's node_modules is not a directory (",
        nodeModulesPath,
        "); not granting anything",
      )];
    }
    const nodeModulesReal = realPathInfo(nodeModulesPath, this._realpathFn);
    if (nodeModulesReal === null) {
      return [grantPathFact(
        "antigravity-cli dependency sandbox grant: skipped — the main repository's node_modules has no resolvable real path (",
        nodeModulesPath,
        "); not granting anything",
      )];
    }
    const expectedNormalized = normalizeWorkspacePath(nodeModulesPath);
    if (dirname(nodeModulesReal.normalized) !== repoRoot.normalized
      || (expectedNormalized !== null && nodeModulesReal.normalized !== expectedNormalized)) {
      return [grantPathFact(
        "antigravity-cli dependency sandbox grant: skipped — the real path of the main repository's node_modules does not match a direct child of the repository root (",
        nodeModulesReal.real,
        "); not granting anything",
      )];
    }
    if (nodeModulesReal.normalized !== common.normalized) {
      out.grantTargets.push({ path: nodeModulesReal.real, kind: "dependency" });
    }
    return [];
  }

  /**
   * 一棵链接工作树（`rootPath/.git` 是**文件**）的公共目录（真实路径）：只读文件、绝不跑
   * git，比较一律用真实路径（`\\?\`/8.3/链接段失去歧义）。
   *   1) `.git` 文件 → `gitdir: X`（不可信输入，只当线索）；
   *   2) X\gitdir 的内容（取真实路径）必须回指本树的 `.git`；
   *   3) X\commondir → 公共目录 C（按 X 的真实路径读文件与解析相对路径）；
   *   4) X 必须恰好是 C\worktrees\<名>（链接工作树的固定形状）。
   * 工作区自己与私有克隆的源仓共用这一份（源仓自己是链接工作树时按同一套拒绝条件核对）。
   * 返回 `{ ok:true, common }` 或 `{ ok:false, code, detail }`（code 闭集，调用方写事实）。
   */
  _verifiedLinkedCommonDir(rootPath) {
    const dotGit = join(rootPath, ".git");
    const parsed = this._worktreeGitDirFromDotGitFile(dotGit, rootPath);
    if (!parsed.ok) return parsed;
    const worktree = parsed.worktree;

    // 反向核对 A：X\gitdir 的内容（取真实路径）必须回指本树的 `.git`。
    // 文件按 X 的**真实路径**读（`gitdir:` 里原样写的路径可能带 `\\?\`/8.3/链接段）。
    const backPointerPath = join(worktree.real, "gitdir");
    const backPointer = readSmallTextFile(backPointerPath);
    if (!backPointer.ok) {
      return { ok: false, code: "back_pointer_unreadable", detail: `${backPointerPath}: ${backPointer.reason}` };
    }
    const backTarget = realPathInfo(resolveFrom(worktree.real, backPointer.text.trim()));
    const expectedDotGit = realPathInfo(dotGit);
    if (expectedDotGit === null) {
      return { ok: false, code: "dotgit_unresolvable", detail: dotGit };
    }
    if (backTarget === null || backTarget.normalized !== expectedDotGit.normalized) {
      // 回指目标取不到真实路径 = 它不可能是本树的 `.git`（后者刚刚解析成功）→ 按不符处理。
      return { ok: false, code: "back_pointer_mismatch", detail: backPointerPath };
    }

    // X\commondir → 公共目录 C（同样按 X 的真实路径读文件与解析相对路径）。
    const commonResult = this._commonDirFromWorktreeGitDir(worktree.real);
    if (!commonResult.ok) {
      return { ok: false, code: "common_unresolvable", detail: join(worktree.real, "commondir") };
    }
    const worktreesParent = realPathInfo(join(commonResult.path, "worktrees"));
    const worktreeName = basename(worktree.normalized);
    if (worktreesParent === null
      || dirname(worktree.normalized) !== worktreesParent.normalized
      || worktreeName === "" || worktreeName === "." || worktreeName === "..") {
      return { ok: false, code: "worktree_shape", detail: worktree.real };
    }
    return { ok: true, common: commonResult.common };
  }

  /**
   * `.git` 文件（`gitdir: X`）→ 工作树 gitdir X 的真实路径。只读文件、不跑 git；返回
   * `{ ok:true, worktree }` 或 `{ ok:false, code, detail }`（code 闭集，调用方据此写事实）。
   */
  _worktreeGitDirFromDotGitFile(dotGitPath, baseDir) {
    const dotGitFile = readSmallTextFile(dotGitPath);
    const pointer = dotGitFile.ok ? parseGitdirPointer(dotGitFile.text) : null;
    if (pointer === null) {
      return {
        ok: false,
        code: "pointer_unparseable",
        detail: dotGitFile.ok ? "no gitdir line" : dotGitFile.reason,
      };
    }
    const worktreeGitDir = resolveFrom(baseDir, pointer);
    const worktree = realPathInfo(worktreeGitDir);
    if (worktree === null) {
      return { ok: false, code: "worktree_unresolvable", detail: worktreeGitDir };
    }
    let worktreeStat;
    try {
      worktreeStat = statSync(worktree.real);
    } catch {
      worktreeStat = null;
    }
    if (worktreeStat === null || !worktreeStat.isDirectory()) {
      return { ok: false, code: "worktree_not_dir", detail: worktreeGitDir };
    }
    return { ok: true, worktree };
  }

  /**
   * 工作树 gitdir X 的 `commondir` → 公共目录 C（按 X 的真实路径读文件、解析相对路径）。
   * 返回 `{ ok:true, path, common }`（path = 解析后未取真实路径的 C，形状核对要用它拼
   * `worktrees`）或 `{ ok:false }`。
   */
  _commonDirFromWorktreeGitDir(worktreeRealPath) {
    const commonPointer = readSmallTextFile(join(worktreeRealPath, "commondir"));
    const commonRaw = commonPointer.ok ? commonPointer.text.trim() : "";
    const commonDir = commonRaw.length > 0 ? resolveFrom(worktreeRealPath, commonRaw) : null;
    const common = commonDir === null ? null : realPathInfo(commonDir);
    if (common === null) return { ok: false };
    return { ok: true, path: commonDir, common };
  }

  /**
   * 私有克隆源仓的公共目录（真实路径；借用的对象库就在它下面）。源仓的 `.git` 是目录 →
   * 它自己（带 commondir 文件的目录形 `.git` 不是正常仓库形状，按拒绝处理）；是文件 →
   * 按链接工作树那一套完整核对（gitdir 回指 + 公共目录形状）——源仓这一侧被改过时同样不授。
   * 返回 `{ ok:true, common }` 或 `{ ok:false, code, detail }`。
   */
  _sourceCommonDir(sourceRoot) {
    const dotGit = join(sourceRoot, ".git");
    let dotGitStat;
    try {
      dotGitStat = statSync(dotGit);
    } catch {
      return { ok: false, code: "dotgit_unreadable", detail: dotGit };
    }
    if (dotGitStat.isDirectory()) {
      if (existsSync(join(dotGit, "commondir"))) {
        return { ok: false, code: "dotgit_odd", detail: dotGit };
      }
      const common = realPathInfo(dotGit);
      if (common === null) return { ok: false, code: "dotgit_unresolvable", detail: dotGit };
      return { ok: true, common };
    }
    if (!dotGitStat.isFile()) {
      return { ok: false, code: "dotgit_odd", detail: dotGit };
    }
    return this._verifiedLinkedCommonDir(sourceRoot);
  }

  /**
   * 控制面给的克隆源目录 → 源仓根（真实路径）。它**必须自己就是仓库根**：自己的 `.git`
   * 存在（目录形/文件形随后都交给 `_sourceCommonDir` 核对）——绝不往上改选父仓：父目录
   * 可能是另一个仓库，那会把别的仓库的对象库授出去。返回 `{ ok:true, path }` 或
   * `{ ok:false, reason }`（reason 写明对不上的是哪一项）。
   */
  _cloneSourceRepoRoot(sourceRoot) {
    const source = realPathInfo(sourceRoot);
    if (source === null) {
      return { ok: false, reason: `could not resolve the clone source's real path (${sourceRoot})` };
    }
    if (!existsSync(join(source.real, ".git"))) {
      return { ok: false, reason: `the clone source is not a repository root (no .git in ${source.real})` };
    }
    return { ok: true, path: source.real };
  }

  /**
   * 目录链上最近的仓库根（带 `.git` 的目录，从 candidatePath 自己开始）；没有 → null。
   * 只给工作区子目录那条事实用——私有克隆的源仓不走这里（见 `_cloneSourceRepoRoot`：
   * 源目录必须自己就是仓库根，不往上改选）。
   */
  _repoRootAtOrAbove(candidatePath) {
    if (typeof candidatePath !== "string" || candidatePath.length === 0) return null;
    let current = candidatePath;
    for (let depth = 0; depth < 64; depth += 1) {
      if (existsSync(join(current, ".git"))) return current;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
    return null;
  }

  /**
   * 私有克隆借用的对象库（只读运行的树形态，见 `src/isolation.js` 的 createReadOnlyClone）：
   * 工作区的 `.git` 是**目录**，对象库借自源仓——`git clone --shared` 把源仓的对象目录写进
   * `.git/objects/info/alternates`（相对项按 git 自己的语义相对于 objects 目录解析）。沙箱
   * 同样读不到那个目录，worker 的 git 一律报 `bad object HEAD`，所以按与链接工作树同一条
   * 授权路径处理：icacls 它借用的那个对象库、同样的转录事实。
   *
   * 源仓**只认控制面给的那个**（中性字段 `cloneSourceRoot`，RunManager 在采用/新建私有克隆
   * 时给）：会审谱系克隆与 lead_workspace 按代克隆都在 WAO 运行目录下，不在源仓里——从工作区
   * 往上找只会找到无关仓库或什么都找不到。**控制面给的源目录必须自己就是仓库根**（自己的
   * `.git` 存在；缺失时不往上改选父仓，直接不授权）。核对：alternates 的每一行（取真实
   * 路径）都必须等于源仓对象库的真实路径；源仓自己的 git 元数据按链接工作树那一套核对
   *（`.git` 目录，或 `.git` 文件 → gitdir 回指 + 公共目录形状）。没有这个字段（旧调用方）
   * 或任何一项不符：不授权、只记事实（写明对不上的是哪一项）。
   *
   * 没有 alternates 文件（普通仓库）时与改动前完全同形——不授权也不落事实。
   *
   * 已知局限：源仓 `.git` 的核对是「自洽 + 形状」，不跑 git；授出的只是只读权限，且不越出
   * 那条 `.git`/`commondir` 指到的对象库。
   */
  _verifyBorrowedObjects(cwd, workspace, cloneSourceRoot, out) {
    const objectsPath = join(cwd, ".git", "objects");
    const alternatesPath = join(objectsPath, "info", "alternates");
    if (!existsSync(alternatesPath)) return [];
    const alternates = readSmallTextFile(alternatesPath);
    if (!alternates.ok) {
      return [grantPathFact(
        "antigravity-cli git sandbox grant: skipped — could not read this private clone's "
        + `.git/objects/info/alternates (`,
        `${alternatesPath}: ${alternates.reason}`,
        "); not granting anything",
      )];
    }
    const entries = alternates.text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));
    // 文件在但没有借用项：没有要授的目录，与普通仓库同形。
    if (entries.length === 0) return [];

    const sourceRoot = typeof cloneSourceRoot === "string" ? cloneSourceRoot.trim() : "";
    if (sourceRoot.length === 0) {
      return [backendFact(
        "antigravity-cli git sandbox grant: skipped — this workspace's .git borrows an object database "
        + "(.git/objects/info/alternates) and the control plane supplied no clone source repository to check "
        + "that borrow against; not granting anything",
      )];
    }
    const sourceRepoRoot = this._cloneSourceRepoRoot(sourceRoot);
    if (!sourceRepoRoot.ok) {
      return [grantPathFact(
        "antigravity-cli git sandbox grant: skipped — ",
        sourceRepoRoot.reason,
        "; not granting anything",
      )];
    }
    const source = this._sourceCommonDir(sourceRepoRoot.path);
    if (!source.ok) {
      return [grantPathFact(
        "antigravity-cli git sandbox grant: skipped — ",
        gitRefusalReason(source.code, source.detail, "source"),
        "; not granting anything",
      )];
    }
    if (pathWithinWorkspace(source.common.normalized, workspace.normalized)) {
      return [backendFact(
        "antigravity-cli git sandbox grant: skipped — the source repository's common dir is inside this "
        + "workspace; not granting anything",
      )];
    }
    const sourceObjectsPath = join(source.common.real, "objects");
    const sourceObjects = realPathInfo(sourceObjectsPath);
    if (sourceObjects === null) {
      return [grantPathFact(
        "antigravity-cli git sandbox grant: skipped — the source repository's object database has no "
        + "resolvable real path (",
        sourceObjectsPath,
        "); not granting anything",
      )];
    }
    for (const entry of entries) {
      const target = resolveFrom(objectsPath, entry);
      const targetReal = realPathInfo(target);
      if (targetReal === null) {
        return [grantPathFact(
          "antigravity-cli git sandbox grant: skipped — a borrowed object directory has no resolvable real "
          + "path (",
          target,
          "); not granting anything",
        )];
      }
      if (targetReal.normalized !== sourceObjects.normalized) {
        return [grantPathFact(
          "antigravity-cli git sandbox grant: skipped — a borrowed object directory does not match the source "
          + "repository's object database (",
          target,
          "); not granting anything",
        )];
      }
    }
    // 全部核对通过：只授对象库（最小面；公共目录里的其余内容不需要）。
    out.grantTargets.push({ path: sourceObjects.real, kind: "git" });
    return [];
  }

  /** 对经过核对的目录执行 icacls 授权（拒绝启动时根本不会被调用）。*/
  async _grantSandboxRead(targetEntry) {
    const isDependency = typeof targetEntry === "object" && targetEntry !== null && targetEntry.kind === "dependency";
    const rawTarget = typeof targetEntry === "string" ? targetEntry : targetEntry.path;
    const target = icaclsTargetPath(rawTarget);
    const prefix = isDependency
      ? "antigravity-cli dependency sandbox grant"
      : "antigravity-cli git sandbox grant";
    const grant = await execFileOutcome(this._execFileFn, "icacls", [target, "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL], {
      windowsHide: true,
      timeout: ICACLS_TIMEOUT_MS,
    });
    if (grant.ok) {
      return [grantPathFact(
        `${prefix}: granted AppContainer read (${ANTIGRAVITY_APP_CONTAINER_SDDL}) to `,
        target,
        "",
      )];
    }
    return [grantFailureFact(target, grant, isDependency
      ? { prefix, continuation: " — 派发继续，工作树里依赖主仓 node_modules 的检查可能报 Access is denied." }
      : undefined)];
  }

  /**
   * cwd 下没有 `.git` 但上层目录有时记一条事实（第 4 条收尾项）：worker 的 git 命令可能
   * 用不了；不授权（公共目录的判定只对工作树根成立）。
   */
  _ancestorRepoFacts(cwd) {
    if (this._repoRootAtOrAbove(dirname(cwd)) === null) return [];
    return [backendFact(
      "antigravity-cli git sandbox: the workspace is a subdirectory of a git repository (no .git in the "
      + "workspace itself, but an ancestor has one) — the sandboxed worker's git commands may not work "
      + "here; no sandbox grant attempted",
    )];
  }

  /**
   * `.agents` 与主仓库比对（**唯一权威判定**，启动前与结束后共用这一条规则；见文件头威胁模型）。
   * 返回 null（一致 / 没有 `.agents`）或 { relative, reason }（不一致，必须拒绝启动或判失败）。
   *   - `.agents` 本身是链接（junction / symlink）→ 不一致（无法确认钩子来源）；
   *   - 不是目录 → 不一致；
   *   - 拿不到经过核对的主仓库根目录（私有克隆/普通仓库/核对没通过）时：`.agents` 里有任何
   *     文件就不一致（空目录不算）；
   *   - 否则与主仓库根目录下的 `.agents` 逐文件比对（清单一致、内容逐字节一致）。
   */
  _agentsMismatch(agent, mainRoot) {
    const cwd = typeof agent?.cwd === "string" && agent.cwd.length > 0 ? agent.cwd : null;
    if (cwd === null) return null;
    const workspaceAgents = join(cwd, WORKSPACE_AGENTS_DIR);
    let entry;
    try {
      entry = lstatSync(workspaceAgents);
    } catch {
      return null; // 没有 .agents：没有东西可执行
    }
    if (entry.isSymbolicLink()) {
      return { relative: ".", reason: "the .agents path is a link/junction (cannot confirm where its hooks come from)" };
    }
    if (!entry.isDirectory()) {
      return { relative: ".", reason: "the .agents path is not a directory" };
    }
    if (mainRoot === null) {
      const listed = listAgentsFiles(workspaceAgents);
      if (listed.error) return { relative: ".", reason: listed.error };
      if (listed.files.size > 0) {
        return {
          relative: ".",
          reason: "cannot be verified against a main repository root (private clone / normal repository / "
            + "git verification failed) and .agents is not empty",
        };
      }
      return null;
    }
    return compareAgentsTrees(workspaceAgents, join(mainRoot, WORKSPACE_AGENTS_DIR));
  }

  /**
   * `.agents` 启动前防线（见文件头威胁模型）：与 mainRoot 下的 `.agents` 比对；不一致 →
   * spawn 前抛错（不起 agy），写明哪个文件不一致、钩子会在沙箱外执行。一致且确有 hooks.json
   * → 照记一条事实（钩子命令在沙箱外执行）。
   */
  _checkWorkspaceAgents(agent, mainRoot) {
    const cwd = typeof agent?.cwd === "string" && agent.cwd.length > 0 ? agent.cwd : null;
    if (cwd === null) return [];
    const mismatch = this._agentsMismatch(agent, mainRoot);
    if (mismatch !== null) {
      throw new Error(
        `${WORKSPACE_AGENTS_MISMATCH_ERROR} (.agents/${mismatch.relative}: ${mismatch.reason})`,
      );
    }
    if (!existsSync(join(cwd, ...WORKSPACE_HOOKS_RELATIVE))) return [];
    return [backendFact(
      "antigravity-cli hooks: the workspace's .agents matches the main repository's .agents and ships "
      + "hooks.json — its hook commands run OUTSIDE the sandbox; WAO compares .agents before and after every "
      + "run and refuses the run if it changes",
    )];
  }

  /**
   * 事件流包装：
   *   - 把 spawn 前的事实放在最前面；
   *   - 收到 result 带来的**完成事件先扣住不放**：等 agy 进程真正退出（上限
   *     `AGY_EXIT_WAIT_MS`，超时走 handle.abort 的进程树停止路径再等一轮），进程结束后
   *     再做 `.agents` 结束比对，最后才放出终态——否则「比对通过」到「交付打包」之间
   *     还留着一段 agy 活着的空档（复核用桩进程实测复现）；
   *   - `.agents` 不一致 → 终态改判失败（交付里不得带上）；比对一致才放行原来的完成事件；
   *   - 「零退出却没有 result」的共享兜底完成事件本来就在进程结束之后到达，改判顺序不变。
   * 失败轮保持失败（本包装只拦 completed）。
   */
  _wrapEvents(handle, facts, resultState, agentsContext) {
    const inner = handle.events;
    const backend = this;
    const exitWaitMs = this._exitWaitMs;
    handle.events = async function* eventsWithRunningFacts(signal, opts = {}) {
      for (const fact of facts) yield fact;
      const iterator = inner(signal, opts)[Symbol.asyncIterator]();
      try {
        while (true) {
          const step = await iterator.next();
          if (step.done === true) return;
          const ev = step.value;
          if (ev?.kind !== "done" || ev.reason !== "completed") {
            yield backend._withLoginHint(ev);
            continue;
          }
          // 零退出却没有 result：共享兜底只在进程 close 后产生——沿用原改判，不用等退出。
          if (resultState.seen !== true) {
            yield doneEvent("failed", RESULT_MISSING_ERROR);
            return;
          }
          // 先等 agy 真正退出：运行正常时子进程 close 之后事件流才结束。
          let exited = !handle.isAlive?.();
          if (!exited) {
            exited = await drainUntilStreamEnds(iterator, exitWaitMs);
            if (!exited) {
              await handle.abort();
              exited = await drainUntilStreamEnds(iterator, exitWaitMs);
            }
          }
          if (!exited) {
            await closeEventIterator(iterator);
            yield doneEvent("failed", AGENTS_UNVERIFIABLE_STOP_FAILURE);
            return;
          }
          // 进程已退出：现在做的比对才是权威判定。
          const mismatch = backend._agentsMismatch(agentsContext.agent, agentsContext.mainRoot);
          await closeEventIterator(iterator);
          if (mismatch !== null) {
            yield doneEvent("failed",
              `${AGENTS_CHANGED_FAILURE} (.agents/${mismatch.relative}: ${mismatch.reason})`);
            return;
          }
          yield ev;
          return;
        }
      } finally {
        await closeEventIterator(iterator);
      }
    };
    return handle;
  }

  /**
   * 没有系统钥匙串时（WSL、无桌面的 Linux）agy 把登录存在主目录的文件里，worker 的主目录是 WAO 自己的，
   * 用户在自己主目录登录过也看不到：报错里直接给出该跑的那条命令。Windows 与 macOS 的登录在系统凭据库、与主目录无关，不加。
   */
  _withLoginHint(ev) {
    if (this._platform !== "linux" || ev?.kind !== "done" || !/authentication failed/i.test(String(ev.error ?? ""))) return ev;
    const home = join(this._homeDirFn(), ANTIGRAVITY_RUNTIME_HOME_RELATIVE);
    return { ...ev, error: `${ev.error} — agy workers run in WAO's own home directory; sign in there once: HOME="${home}" agy login` };
  }

  /**
   * 提示词整行编码后交给基类写 stdin（promptViaStdin 路径：写一行后 `end()` 关闭 stdin，
   * agy 跑完这一轮就退出）。已编码的提示词不能再让基类做续修重述——传给基类的 task
   * 去掉 roleContract（重述已在 antigravityPromptText 里做完，只做一次），sessionReuse
   * 保留给 buildArgs 拼 `--conversation`。
   *
   * 起 agy 之前先做只读检查并留事实：沙箱 git 核对/授权（第 8 条）、`.agents` 比对（威胁
   * 模型）。拒绝启动时把 git 核对事实与没通过的原因一并带进报错（spawn 失败没有事件流）。
   */
  async spawn(agent, task) {
    const resultState = { seen: false };
    this._runResultState = resultState;
    // 车道 env 里 backend 自持名的变体先剥离（主目录与自更新开关只认 runtimeEnv 的值）。
    const effectiveAgent = withoutBackendOwnedEnv(agent);
    // 先只读核对 git 公共目录（不改 ACL）；`.agents` 防线可能在这里拒绝启动。
    // 私有克隆的源仓由控制面给（中性字段 `cloneSourceRoot`；没有它就不授，只记事实）。
    const verified = { grantTargets: [], mainRoot: null };
    const gitFacts = this._verifyGitSandbox(
      effectiveAgent,
      { cloneSourceRoot: typeof task?.cloneSourceRoot === "string" ? task.cloneSourceRoot : null },
      verified,
    );
    const mainRoot = verified.mainRoot;
    let agentsFacts;
    try {
      agentsFacts = this._checkWorkspaceAgents(effectiveAgent, mainRoot);
    } catch (error) {
      const details = summarizeFactTexts(gitFacts);
      throw new Error(details.length === 0 ? error.message : `${error.message} — git sandbox verification: ${details}`);
    }
    const facts = [...agentsFacts];
    // AppContainer 只有 Windows 有：别处不授权，也不落授权事实。
    if (this._platform === "win32") {
      facts.push(...gitFacts);
      for (const target of verified.grantTargets) facts.push(...(await this._grantSandboxRead(target)));
    }
    const prepared = { ...task, prompt: antigravityUserLine(antigravityPromptText(task)) };
    delete prepared.roleContract;
    const handle = await super.spawn(effectiveAgent, prepared);
    return this._wrapEvents(handle, facts, resultState, { agent: effectiveAgent, mainRoot });
  }
}
