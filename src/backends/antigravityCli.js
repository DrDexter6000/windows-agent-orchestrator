import { execFile } from "node:child_process";
import {
  closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

import { messageEvent, doneEvent } from "../runEvent.js";
import { isProcessPlaceholderSessionId, ProcessBackend, RESUMED_INSTRUCTIONS_HEADER } from "./processBackend.js";
import { AntigravityCliParser, ANTIGRAVITY_PERMISSION_MODE, normalizeWorkspacePath } from "./parsers/antigravityCli.js";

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
//    `roleContract + "\n\n---\n\n" + prompt`；续接轮按 processBackend 的续修纪律用
//    RESUMED_INSTRUCTIONS_HEADER 重述本轮合同。因此提示词在 spawn 时整体编成一行
//    stream-json 用户消息（promptViaStdin，stdin 关闭即开跑）。
// 5. 环境：固定注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`（官方关后台自更新开关——WAO 不能
//    让 harness 在派发中途自己换版本）。认证在系统凭据库里、与 Antigravity 桌面 App 共用
//    登录：不传任何 API key，也没有 credentialEnv；envPolicy 的允许清单对该 backend 为空
//    （GEMINI_API_KEY / GOOGLE_API_KEY 不在 SAFE_INHERITED_ENV，不会传给子进程）。就绪检查
//    只看 binary 在不在（BACKEND_CLI 的 `agy`），不运行 agy、不读凭据。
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
//    事实写明哪一项没核对上（**核对不符不提供手动命令**——可能有人篡改，不要手动补授）；
//    只有 icacls 执行失败才附界内 stderr 尾 + 手动执行命令。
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

// prompt 级角色合同分隔符（与 kimi-web / zcode 同一形状，不另立一套）。
export const ANTIGRAVITY_ROLE_TASK_SEPARATOR = "\n\n---\n\n";

export const ANTIGRAVITY_SESSION_REUSE_INVALID_ROUTING_ERROR =
  "antigravity-cli sessionReuse resume turn requires the prior provider session id "
  + "(the runtime's conversation_id recovered from the transcript — a proc_<pid> process placeholder "
  + "is not an Antigravity conversation id) — refusing instead of silently starting a fresh agy conversation";

/**
 * 首轮 / 续接轮的提示词正文（在编码成 stream-json 行之前）。
 *   - 首轮：角色合同拼前缀（prompt 级通道，role 在前、task 在后，恰好一次）；
 *   - 续接轮：先重述本轮合同（RESUMED_INSTRUCTIONS_HEADER + 合同 + `---`），再是提示词——
 *     与 processBackend.turnPrompt 的续修纪律同形（agy 没有系统提示词参数，合同只能走提示词）。
 */
export function antigravityPromptText(task) {
  const prompt = typeof task?.prompt === "string" ? task.prompt : "";
  const roleContract = typeof task?.roleContract === "string" && task.roleContract.length > 0
    ? task.roleContract
    : null;
  if (task?.sessionReuse?.turn === "resume") {
    if (roleContract === null) return prompt;
    return `${RESUMED_INSTRUCTIONS_HEADER}\n\n${roleContract}\n\n---\n\n${prompt}`;
  }
  if (roleContract === null) return prompt;
  return `${roleContract}${ANTIGRAVITY_ROLE_TASK_SEPARATOR}${prompt}`;
}

/** stdin 的 stream-json 用户消息行（一行 NDJSON；内容里的换行由 JSON 转义）。 */
export function antigravityUserLine(text) {
  return `${JSON.stringify({ event: "user", message: { content: text } })}\n`;
}

/** 事实文本的单行化 + 界（转录里的 provider/工具文本不可信，不能整段回显）。 */
function collapseForFact(value, max) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (text.length === 0) return null;
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 一条后端事实（system message：进转录供审计，但不是 usable effect——同 deepseek-acp 先例）。 */
function backendFact(text) {
  const bounded = collapseForFact(text, MAX_FACT_TEXT_CHARS) ?? "antigravity-cli fact";
  return messageEvent("system", [{ type: "text", text: bounded }]);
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
function realPathInfo(candidate) {
  if (typeof candidate !== "string" || candidate.trim().length === 0) return null;
  try {
    const real = realpathSync.native(candidate);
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

/** icacls 的目录参数：Windows 上统一用反斜杠（git 可能回带正斜杠的绝对路径）。 */
function icaclsTargetPath(absolutePath) {
  return process.platform === "win32" ? absolutePath.replace(/\//g, "\\") : absolutePath;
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

  constructor(opts = {}) {
    const { execFileFn = execFile, exitWaitMs = AGY_EXIT_WAIT_MS, ...superOpts } = opts;
    super({
      parserClass: AntigravityCliParser,
      buildArgs: (agent, task) => {
        const args = ["--input-format", "stream-json", "--output-format", "stream-json"];
        const modelId = typeof agent.model?.id === "string" ? agent.model.id.trim() : "";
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
      // 关后台自更新：控制面自持段（车道 env 覆盖不了）。
      runtimeEnv: () => ({ [ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV]: "true" }),
      ...superOpts,
    });
    // 沙箱 git 授权用的 execFile 注入缝（测试一律注入替身，绝不真改 ACL）。
    this._execFileFn = execFileFn;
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
        : (typeof agent?.model?.id === "string" && agent.model.id.trim().length > 0
          ? agent.model.id.trim()
          : null),
      // 事件流包装要区分「零退出但没有 result」——解析器收到 result 时回调置位（见文件头第 10 条）。
      onResult: () => { this._runResultState.seen = true; },
    };
  }

  /**
   * 沙箱 git 核对（见文件头第 8 条）。**不跑 git、也不按字面路径比较**：先对 cwd、X（工作树
   * gitdir）、C（公共目录）与回指目标取真实路径（`realpathSync.native`），再做反向核对
   * （`.git` 指针 → 工作树 gitdir 的 `gitdir` 回指 → `commondir` → `X == C\worktrees\<名>`
   * → C 在工作树外）。全部通过时把 C 的真实路径写进 `out.commonDir`（授权由调用方在 `.agents`
   * 检查之后执行，这样拒绝启动时不会白改 ACL）。
   *
   * 返回要进转录的事实（system message）。任何一项不符/读取失败/真实路径取不到：不授权、
   * 只记事实、绝不抛错——授权失败不阻止派发。核对不符时**不给手动命令**（可能有人篡改，
   * 不要手动补授）。
   */
  _verifyGitSandbox(agent, out) {
    const cwd = typeof agent?.cwd === "string" && agent.cwd.length > 0 ? agent.cwd : null;
    if (cwd === null) return [];
    const workspace = realPathInfo(cwd);
    if (workspace === null) {
      // 目录都不在 → 按「没有 .git」处理（可能是仓库子目录，也可能根本不是 git 工作树）；
      // 目录在却取不到真实路径（权限/链接异常）→ 记一条事实、不授权（fail-closed）。
      let cwdIsDirectory = false;
      try { cwdIsDirectory = statSync(cwd).isDirectory(); } catch { cwdIsDirectory = false; }
      if (!cwdIsDirectory) return this._ancestorRepoFacts(cwd);
      return [backendFact(
        "antigravity-cli git sandbox grant: skipped — could not resolve the workspace's real path "
        + `(${cwd}); not granting anything`,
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
      return [];
    }
    if (!dotGitStat.isFile()) {
      return [backendFact(
        "antigravity-cli git sandbox grant: skipped — the workspace's .git is neither a directory nor a "
        + "regular file; not granting anything",
      )];
    }

    // 1) 工作树里的 `.git` 文件 → `gitdir: X`（不可信输入，只当线索）。
    const dotGitFile = readSmallTextFile(dotGit);
    const pointer = dotGitFile.ok ? parseGitdirPointer(dotGitFile.text) : null;
    if (pointer === null) {
      return [backendFact(
        "antigravity-cli git sandbox grant: skipped — could not parse a `gitdir:` pointer in the workspace's "
        + `.git file (${dotGitFile.ok ? "no gitdir line" : dotGitFile.reason}); not granting anything`,
      )];
    }
    const worktreeGitDir = resolveFrom(cwd, pointer);
    const worktree = realPathInfo(worktreeGitDir);
    if (worktree === null) {
      return [backendFact(
        "antigravity-cli git sandbox grant: skipped — the `gitdir:` target has no resolvable real path "
        + `(${worktreeGitDir}); not granting anything`,
      )];
    }
    let worktreeStat;
    try {
      worktreeStat = statSync(worktree.real);
    } catch {
      worktreeStat = null;
    }
    if (worktreeStat === null || !worktreeStat.isDirectory()) {
      return [backendFact(
        "antigravity-cli git sandbox grant: skipped — the `gitdir:` target is not a readable directory "
        + `(${worktreeGitDir}); not granting anything`,
      )];
    }

    // 2) 反向核对 A：X\gitdir 的内容（取真实路径）必须回指本工作树的 `.git`。
    //    文件按 X 的**真实路径**读（`gitdir:` 里原样写的路径可能带 `\\?\`/8.3/链接段）。
    const backPointer = readSmallTextFile(join(worktree.real, "gitdir"));
    if (!backPointer.ok) {
      return [backendFact(
        "antigravity-cli git sandbox grant: skipped — could not read the worktree's `gitdir` file "
        + `(${join(worktree.real, "gitdir")}: ${backPointer.reason}); not granting anything`,
      )];
    }
    const backTarget = realPathInfo(resolveFrom(worktree.real, backPointer.text.trim()));
    const expectedDotGit = realPathInfo(dotGit);
    if (expectedDotGit === null) {
      return [backendFact(
        "antigravity-cli git sandbox grant: skipped — could not resolve this workspace's .git real path; "
        + "not granting anything",
      )];
    }
    if (backTarget === null || backTarget.normalized !== expectedDotGit.normalized) {
      // 回指目标取不到真实路径 = 它不可能是本工作树的 `.git`（后者刚刚解析成功）→ 按不符处理。
      return [backendFact(
        "antigravity-cli git sandbox grant: skipped — the worktree's `gitdir` file does not point back at "
        + "this workspace's .git (the .git pointer may have been tampered with); not granting anything",
      )];
    }

    // 3) X\commondir → 公共目录 C（同样按 X 的真实路径读文件与解析相对路径）。
    const commonPointer = readSmallTextFile(join(worktree.real, "commondir"));
    const commonRaw = commonPointer.ok ? commonPointer.text.trim() : "";
    const commonDir = commonRaw.length > 0 ? resolveFrom(worktree.real, commonRaw) : null;
    const common = commonDir === null ? null : realPathInfo(commonDir);
    if (common === null) {
      return [backendFact(
        "antigravity-cli git sandbox grant: skipped — could not resolve the common dir's real path from the "
        + "worktree's `commondir` file; not granting anything",
      )];
    }

    // 4) X 必须恰好是 C\worktrees\<名>（链接工作树的固定形状；比较真实路径）。
    const worktreesParent = realPathInfo(join(commonDir, "worktrees"));
    const worktreeName = basename(worktree.normalized);
    if (worktreesParent === null
      || dirname(worktree.normalized) !== worktreesParent.normalized
      || worktreeName === "" || worktreeName === "." || worktreeName === "..") {
      return [backendFact(
        "antigravity-cli git sandbox grant: skipped — the worktree gitdir is not exactly "
        + "`<common dir>\\worktrees\\<name>`; not granting anything",
      )];
    }

    // 5) 公共目录的真实路径必须在本工作树之外（工作区里自造的 commondir 形状在这里被挡下；
    //    `\\?\` 前缀与 8.3 短路径在真实路径上不再有歧义）。
    if (pathWithinWorkspace(common.normalized, workspace.normalized)) {
      return [backendFact(
        "antigravity-cli git sandbox grant: skipped — the resolved common dir is inside this workspace; "
        + "no grant needed",
      )];
    }

    // 全部核对通过：把公共目录的真实路径交回调用方（授权在 `.agents` 检查之后执行，
    // 拒绝启动时不白改 ACL；且回指文件/commondir 都按 X 的真实路径读取）。
    out.commonDir = common.real;
    return [];
  }

  /** 对经过核对的公共目录执行 icacls 授权（拒绝启动时根本不会被调用）。 */
  async _grantSandboxRead(commonDir) {
    const target = icaclsTargetPath(commonDir);
    const grant = await execFileOutcome(this._execFileFn, "icacls", [target, "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL], {
      windowsHide: true,
      timeout: ICACLS_TIMEOUT_MS,
    });
    if (grant.ok) {
      return [backendFact(
        "antigravity-cli git sandbox grant: granted AppContainer read "
        + `(${ANTIGRAVITY_APP_CONTAINER_SDDL}) to ${target}`,
      )];
    }
    const detail = collapseForFact(grant.stderr, MAX_FACT_STDERR_CHARS) ?? "(no stderr)";
    return [backendFact(
      `antigravity-cli git sandbox grant: WAO 自动授权失败，可手动执行 `
      + `icacls "${target}" /grant "${ANTIGRAVITY_APP_CONTAINER_SDDL}"`
      + `（icacls exit ${grant.exit ?? "?"}）；stderr: ${detail} — 派发继续，git 命令可能报 not a git repository`,
    )];
  }

  /**
   * cwd 下没有 `.git` 但上层目录有时记一条事实（第 4 条收尾项）：worker 的 git 命令可能
   * 用不了；不授权（公共目录的判定只对工作树根成立）。
   */
  _ancestorRepoFacts(cwd) {
    let dir = dirname(cwd);
    for (let depth = 0; depth < 64; depth += 1) {
      if (existsSync(join(dir, ".git"))) {
        return [backendFact(
          "antigravity-cli git sandbox: the workspace is a subdirectory of a git repository (no .git in the "
          + "workspace itself, but an ancestor has one) — the sandboxed worker's git commands may not work "
          + "here; no sandbox grant attempted",
        )];
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return [];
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
            yield ev;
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
    // 先只读核对 git 公共目录（不改 ACL）；`.agents` 防线可能在这里拒绝启动。
    const verified = { commonDir: null };
    const gitFacts = this._verifyGitSandbox(agent, verified);
    const mainRoot = verified.commonDir === null ? null : dirname(verified.commonDir);
    let agentsFacts;
    try {
      agentsFacts = this._checkWorkspaceAgents(agent, mainRoot);
    } catch (error) {
      const details = summarizeFactTexts(gitFacts);
      throw new Error(details.length === 0 ? error.message : `${error.message} — git sandbox verification: ${details}`);
    }
    const facts = [...agentsFacts, ...gitFacts];
    if (verified.commonDir !== null) facts.push(...(await this._grantSandboxRead(verified.commonDir)));
    const prepared = { ...task, prompt: antigravityUserLine(antigravityPromptText(task)) };
    delete prepared.roleContract;
    const handle = await super.spawn(agent, prepared);
    return this._wrapEvents(handle, facts, resultState, { agent, mainRoot });
  }
}
