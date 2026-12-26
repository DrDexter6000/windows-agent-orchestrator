// src/cliHelp.js
//
// The CLI help text as a named, importable constant.
//
// WHY a separate module: the docs/surface generator (scripts/gen-surface.mjs) and
// any other consumer import HELP_TEXT from here without loading the whole CLI.
//
// 帮助页是给用户的速查：每条命令一行语法，需要说明的同行一句短话；内部
// 编号（决定号/TD 号/批次号）不进帮助页，长解释归使用手册（wao manual）。run
// 的用法行与 RUN_USAGE_TEXT 列出 src/commands/run.js 读取的面向用户的参数；
// 程序内部穿线/高级覆盖用的旗标（--run-id、--state-dir 等）统一收在 Notes 的
// 内部旗标一行，不逐条写进命令行（test/isolation-infra/cliHelpCoverage.test.js
// 双向守卫子命令与旗标：已实现 ⊆ 帮助）。

export const SPAWN_RETIRED_MESSAGE = 'Command "spawn" was retired. Use "run" for foreground waiting ("spawn --wait") or "run --background" for one background agent; for multiple agents, dispatch one "run --background" per agent, then use "runs wait <id1> <id2> ... --until-settled".';
export const WAO_ASK_RETIRED_MESSAGE = 'Command "wao ask" was retired. Use "run" instead; for read-only tasks, use "run --read-only".';
export const RUNS_DASHBOARD_WEB_RETIRED_MESSAGE = 'Command "runs dashboard --web" was retired. Use "wao dashboard" instead.';

export const HELP_TEXT = `Agent Union (wao)

Commands:
  version   # print the WAO version (bare semver from package.json; --version also works)
  consult run <briefFile> --seats a,b [--perspective <agentId>=<file>]... [--fields Q1=A,B]... [--reviewed-run <runId>] [--follows <consultId>] [--fresh] [--why TEXT] [--wait-timeout MS] [--format json|text] [--cwd DIR] [--registry FILE] [--run-dir DIR]   # 多席只读会审：扇出+收集，各席原文并列呈现，不做语义合成；默认续接各席上一轮的 provider 会话，--fresh 开新支
  consult show <consultId> [--seat <agentId> [--out FILE] | --out-dir DIR] [--format json|text] [--cwd DIR] [--run-dir DIR]   # 重渲染一场会审；--seat 取一席完整原文（--out 写进文件）；--out-dir 每席写 DIR/<agentId>.md
  consult wait <consultId> [--wait-ms MS | --until-settled] [--format json|text] [--cwd DIR] [--run-dir DIR]   # 继续等一场已扇出的会审（各席到终态或观察窗到期即返回，可反复调用）；--until-settled 等到每席收口才退出（互斥旗标）
  serve status [--url SERVEURL] [--kimi-home DIR] [--registry FILE]   # kimi-web worker serve 观察面：实例元数据/荚规模/会话计数（零副作用）
  serve sweep [--url SERVEURL] [--kimi-home DIR] [--registry FILE] [--run-dir DIR] [--apply]   # 清扫 WAO 认领且 worktree 已亡的 kimi 会话（默认 dry-run；--apply 才删）
  serve recycle [--workspace-dir <dir>] [--kimi-home DIR] [--registry FILE] [--url SERVEURL] [--kimi-exe PATH] [--soak-ms N] [--run-dir DIR]   # 闲置回收 worker serve：双门判定后优雅 shutdown 并显式重启；--workspace-dir 缺省取车道声明值
  registry list [--registry FILE] [--run-dir DIR] [--format json] [--cert-evidence]   # 车道清单与各车道的认证状态；--cert-evidence 附只读认证证据详情
  registry validate [--registry FILE] [--format json] [--run-dir DIR]  # 静态 schema 校验，不改任何文件
  run <agentId>|--lane <lane> --role <role> --prompt "..." [--prompt-file FILE] [--explain] [--cwd DIR] [--registry FILE] [--run-dir DIR] [--poll-interval MS] [--wait-timeout MS] [--format json|text] [--isolate|--no-isolate] [--require-certified] [--background] [--tag key=value] [--scorecard-rules JSON] [--scorecard-rules-file FILE] [--scorecard-mode warn|hard|off] [--delivery-spec-file FILE] [--read-only] [--input FILE] [--model ID] [--reasoning EFFORT] [--purpose worker|frontend-design|image] [--why TEXT]
  status <runId> [--format json|line] [--run-dir DIR]   # 缺省多行 JSON（--format json 同缺省）；line 打单行（自由文本带引号，null/缺失=unknown）
  tail <runId> [--limit N] [--follow] [--run-dir DIR]
  collect <runId> [--limit N] [--cursor TOKEN] [--mode full|compact] [--final [--out FILE]] [--format json] [--run-dir DIR]   # --final --out 把最终回答完整写进文件（多长都写）
  stop <runId> --observed-seq N --reason TEXT [--run-dir DIR] [--registry FILE]   # N = status 输出的 observedSeq；先看最新状态再停
  retry <runId> [--wait] [--run-dir DIR] [--registry FILE] [--tag key=value] [--cwd DIR] [--isolate|--no-isolate] [--wait-timeout MS] [--poll-interval MS] [--model ID] [--reasoning EFFORT]
  resume <runId> [--wait] [--run-dir DIR] [--registry FILE] [--wait-timeout MS] [--poll-interval MS]   # 不带 --wait = detached runner 托管续跑；--wait = 前台等待（本进程退出时 Job Object 连坐杀 worker）
  runs list [--run-dir DIR] [--agent AGENT_ID] [--latest N] [--active] [--state <state>] [--since <duration>] [--project <path|name|@sandbox|@scratch|@unattributed>] [--format json]
  runs summary [--run-dir DIR] [--format json]
  runs prune --older-than <duration> [--archive] [--run-dir DIR]   # --archive 把超龄 run 移到 runs-archive/（不删除，冲突不覆盖）
  runs migrate-projects [--apply|--verify] [--run-dir DIR]   # 存量分桶迁移：默认 dry-run 预览；--apply 实迁（幂等可续跑）；--verify 迁后核对
  runs grep <pattern> [--run-dir DIR] [--format json]
  runs lineage-close --run-id <runId> --reason-file <FILE> [--apply] [--run-dir DIR]   # 显式放弃一条交付线系：按门释放保留 worktree（本命令不删分支；默认 dry-run）
  runs settle [--run-dir DIR]   # 列出可结算的 runner 已死非终态运行（只读；各给闭集拒绝理由）
  runs settle --run-id <runId> --reason-file <FILE> [--apply] [--run-dir DIR]   # 结算 runner 已死的非终态运行为 failed/process_missing（逐门事实 dry-run；--apply 才写）
  runs metrics <runId>|--summary [--lineage] [--run-dir DIR] [--format json]   # --lineage 列整条续修谱系各轮与自身用量合计；--summary 按自身用量相加（会话累计不重复计）
  runs scorecard <runId> [--run-dir DIR] [--format json]
  runs dashboard [--watch N] [--agent ID] [--latest N] [--format json] [--run-dir DIR]
  dashboard [--cwd DIR] [--port N] [--run-dir DIR] [--no-open] [--local-only] [--lan-host IP]  # Owner 看板：找/拉起本运行目录的常驻实例（自动开浏览器，落在"车道"页；本机地址 http://127.0.0.1:<port>/v2/ 免密直接打开、可存书签，同时开局域网 http://<局域网IP>:<port>/v2/ 带访问口令锁并把地址与口令打到终端；--local-only 只监听本机，--lan-host 多网卡手动指定；--cwd 保留兼容，不再起作用）
  dashboard status [--run-dir DIR]   # 看板实例状态（pid/端口/启动时间/协议/build/健康/监听模式与局域网地址；不打印口令）
  dashboard stop [--run-dir DIR]   # 优雅停掉本运行目录的看板实例（超时不强杀、不删记录，如实报错）
  dashboard restart [--cwd DIR] [--port N] [--run-dir DIR] [--no-open] [--local-only] [--lan-host IP]   # 先 stop，确认旧实例退出后才拉起；stop 失败即中止
  runs diagnose <runId> [--run-dir DIR] [--format json]
  runs delivery <runId> [--run-dir DIR] [--cwd DIR] [--format json] [--wait-ms N]   # 交付状态查询（只读，--wait-ms 为有界等待）；--cwd 指定仓库根（缺省 WAO_TARGET_CWD，再当前目录）供主分支 WAO-Adopted-From 采纳查询
  runs delivery <runId> --accept|--reject --reason-file FILE [--run-dir DIR] [--format json]
  runs delivery review <runId> (--file-index N [--cursor TOKEN] [--format json] | --all [--since-parent] [--out FILE]) [--cwd DIR] [--run-dir DIR]   # 逐文件读交付 diff 片段（≤16KiB/页，--cursor 翻页）；--all 一次读全交付，续修子运行加 --since-parent 只看本轮（文本输出，--out 写文件）；未验证/不可用给闭集原因
  runs delivery reverify <runId> --reason <code> [--attempt 1|2] [--setup-commands-file FILE] [--timeout-ms N] [--run-dir DIR] [--cwd DIR] [--format json]   # 未变工件审计式重验证；--attempt 2 为第二次（也是最后一次）机会，仅当第一次因环境/工具码失败
  runs continue <parentRunId> --prompt-file FILE [--delivery-spec-file FILE] [--cwd DIR] [--format json] [--run-dir DIR] [--registry FILE]   # 对终态的可续运行（交付或只读）续一个回合（同 MCP run_continue）：回到同一 worker 会话；省略 --delivery-spec-file 即继承父运行合同（只读的必须省略）；拒绝给闭集原因、退出码 1
  runs correct <runId> --correction-id ID --prompt-file FILE [--stop-then-continue --observed-seq N] [--cwd DIR] [--format json] [--run-dir DIR] [--registry FILE]   # 给在跑的可纠正运行排一条纠正（同 MCP run_correct）；有在途通道时 queued 只证明已落盘，不证明已执行；无通道时用 --stop-then-continue 先停再续（须给 --observed-seq，预检不过不停）
  runs delivery repackage <runId> --allowed-path P [--allowed-path P]... [--cwd DIR] [--format json] [--run-dir DIR]   # 重打包保留的交付候选，在本进程等到验证结束（同 MCP run_delivery_repackage）；验证可能很久，宿主有后台命令行时放后台跑；--allowed-path 须含原范围并覆盖全部实际改动
  runs wait <runId> [<runId>...] [--wait-ms N | --until-settled] [--format json|text] [--run-dir DIR] [--ack ID[,ID...]] [--check-in-minutes N]   # 阻塞等待终态或观察窗口到期（到期 exit 0）；--until-settled 轮询到收口才退出（互斥旗标；看到可数苗头或定时叫醒 exit 6，照输出的重挂命令继续等）；--ack 已确认的 attentionId、--check-in-minutes 10–240 改定时叫醒（缺省 30 分钟；都只配 --until-settled）；多个 runId 去重后 2–16 个、先到先返回并给重挂行（见 wao manual supervise "等待到收口"）
  runs gate [--format json|text] [--release] | --run -- <命令> [参数…]   # 同机验证串行化闸：查 free/held/corrupt/unreadable；--release 人工破锁（破除失败 fail-closed）；--run 持同一锁运行宿主命令并透传退出码（推荐总写 --run -- <命令>，-- 只写在 --run 之后：PowerShell 吃掉第一个 --、保留命令自己的 --；其他 shell 由 WAO 去掉紧跟 --run 的那个 --）
  runs verify-commit <runId> --commit <sha> --commands-file FILE [--timeout-ms N] [--run-dir DIR] [--cwd DIR] [--format json]   # 临时 worktree 检出该提交→执行命令→落证→清理（Lead 侧自检）
  playbook list [--format json]   # 列出内置 Lead playbook 摘要（只读）
  playbook show <id> [--format json]   # 展示一个完整 Lead playbook（只读）
  manual [<页> [<节>]] [--all]   # 读使用手册（安装根 docs/usage，任何目录可读）：裸调用列各页；<页>列节；<页> <节>读一节；<页> --all 读整页
  feedback submit --file <md> [--title <text>] [--inbox-dir DIR] [--format json]   # 宿主 Lead 报 WAO 缺陷/别扭到本机收件箱（只写本机，不联网、不调用模型）
  feedback list [--all] [--inbox-dir DIR] [--format json]   # 列出未处理反馈；--all 含已处理
  feedback show <id> [--inbox-dir DIR] [--format json]   # 打印一条反馈全文（先找未处理，再找已处理）
  feedback close <id> --note <text> [--inbox-dir DIR] [--format json]   # 标为已处理并写明怎么处理（不改写已有处理说明）
  worktree list [--cwd DIR]
  worktree remove <path>   # 只删 git 登记在册、没上锁的链接工作树；删后目录仍在就报错退出
  worktree reclaim [--cwd DIR] [--include <runId>]... [--ref-root <dir>]... --out <plan.json> [--run-dir DIR]   # 只读普查分类写清退计划，打印计划 sha256（--apply 须带同一值）；--ref-root 把该目录的 .md 也纳入短 SHA 引用面（记进计划）
  worktree reclaim --apply <plan.json> --expect-sha256 <hex> [--run-dir DIR]   # 执行已批准计划：分支先全量进 bundle，复核后摘树删分支，记录落 runs-archive/

MCP host registration (the MCP tool surface is host-neutral; hosts: claude-code, codex, zcode, kimi-code, opencode, claude-desktop, antigravity, dsh):
  mcp status [--host <host>] [--cwd <git-root>]   # read-only: is WAO's MCP registered on this harness? no --host = every known host
  mcp bind --host <host> [--cwd <git-root>]   # codex: writes the project's .codex/config.toml (target: --cwd, else WAO_TARGET_CWD, else the current directory; pass --cwd); every other host: prints the exact registration command/snippet (WAO never writes their config)
  mcp unbind --host codex --cwd <git-root>

Skill slot (junction hosts: claude-code, codex, zcode, kimi-code; antigravity skips directory links — skill link prints the exact entry for its skills.json; other hosts print manual guidance; host config files are never written):
  skill link --host <host> [--apply]   # default preview: slot, link target, current state; --apply creates the junction to this checkout
  skill unlink (--host <host> | --all) [--apply]   # removes only the link that targets this checkout (non-recursive rmdir; unlink on Linux/macOS); --all for uninstall

Project state (.wao/) — wao-namespace subcommands; write them bare (wao doctor), namespaced (wao wao doctor), or npm form (npm run cli -- wao doctor):
  wao init [--cwd DIR]
  wao decision add --title T [--body B | --body-file F] [--context C] [--cwd DIR]
  wao decision list [--format json] [--cwd DIR]
  wao decision show <id> [--cwd DIR]
  wao stage <n> --task T [--artifacts a,b] [--note N] [--panel-seats id[,id] [--reviewed-run <runId>[,<runId>]] | --panel-skip-reason <code>] [--registry FILE] [--run-dir DIR] [--cwd DIR]  # 阶段声明（n: 1=spec 2=plan 3=派发 4=验收 5=汇总 6=总结；panel 字段只在 2/4 登记）；裸 wao stage 列出进度与缺口
  wao handoff write --from R --to R --summary S [--artifacts a,b] [--cwd DIR]
  wao handoff read <role> [--format json] [--cwd DIR]   # 最新一份写给该角色的 handoff
  wao doctor [--cwd DIR] [--registry FILE] [--format json] [--warn-as-error] [--strict]   # 环境体检（车道/凭据/工具链）
  wao key set <变量名>   # Windows 用户级保存 API key/令牌：只接受交互终端，输入不回显，值不进命令行或子进程参数；已有值默认不覆盖
  wao onboarding [--agent <id>] [--apply] [--endorse-worker <id>] [--host <id>] [--json] [--registry FILE]  # 在本机启用车道：--apply 写 config/agents.json 的 laneOverrides，只写核实过的本机值；--host 给该宿主的注册指引；不带 --agent = 预览出口
  wao accept --run <runId> (--show | --decision <accepted|rejected> --reason <text>) [--evidence-digest <sha256hex>] [--evidence-summary <text>] [--run-dir DIR]  # 验收落盘（只对终态 run）；--show 只读列出既有记录
  wao sweep-claude-config [--apply]  # 清扫 claude-code OAuth 临时配置目录（默认 dry-run，--apply 才删）
  wao lanes [<车道>] [--json] [--evidence] [--run-dir DIR] [--registry FILE]  # 缺省一屏：此刻+派工路线+准则+各车道额度表（额度经快照读，30 分钟内的读数直接用，读不到的显示未知）；wao lanes <车道> 看一条车道的全部细节：四轴+默认接线+画像+认证简表+就绪探测+额度读数与状态+在路线里的位置，--evidence 附出处（都是只读查询；两处有动作：claude-code 的额度只随模型调用返回，所以发一条约 900 token 的 haiku；kimi 的 serve 没在跑会按派发的办法拉起。zcode 用 ZHIPU_API_KEY，假定与 zcode 登录是同一账号；codex 需要时会照平常刷新自己的登录）

Notes:
  - 完整用法与场景说明见使用手册（wao manual 列各页；wao manual <页> <节> 按节读；没有全局 wao 时在安装根 npm run cli -- manual）。
  - run 的逐 flag 说明：run --help（--help 必须紧跟 run 之后）。
  - runId 内嵌时间戳为 UTC；本地时间需自行换算。
  - 内部旗标（程序穿线/高级覆盖/测试缝；下列用法不写进上方命令行）：--run-id 预先指定 runId（run 前后台；后台派发时由父进程穿给 detached runner）；--state-dir 覆盖 .wao 状态目录（wao init/decision/stage/handoff/doctor 与 runs dashboard；缺省在链接工作树里重定向到主工作树的 .wao、decisions/ 留在工作树；显式给了就按 cwd 解析不重定向）；--state-root 覆盖 dashboard 常驻实例的状态根（缺省 %LOCALAPPDATA%\\wao\\dashboard，非 Windows 为 ~/.wao-machine/dashboard；测试/内部穿线用）；--generation/--deadline 只属于内部入口 dashboard serve；--route-no-rotation 只属于 run：照常核对路线并记 run.started.route，但受理后不记派工轮换（认证派发用）；--install-root / --example-registry / --reliability-summary 是 wao onboarding 的高级覆盖/测试缝。
`;

// TD-494：子命令 --help/-h 拦截的两个纯函数（cli.js main 入口统一调用）。
// 本模块是 shared 叶子：不 import 任何东西，WAO 子命令闭集由调用方传参进来
// （commands/wao.js 是 adapter——shared 不得上向 import）。

// 自由文本值旗标：紧邻值恰好是 "--help"/"-h" 时是参数不是帮助请求
//（如 --title "--help"、--prompt "-h"）。闭集与 parseOptions 的语义对齐：
// 这些旗标的值是给人读的文本，不是路径/枚举。
const HELP_FLAG_VALUE_FLAGS = new Set([
  "--prompt", "--reason", "--note", "--title", "--summary", "--why",
  "--task", "--body", "--context",
]);

/**
 * TD-494：argv 里是否带帮助请求（--help / -h）。
 * 规则：遇到 "--" 停（分隔符之后全是宿主命令参数，如 runs gate --run -- node --help）；
 * 自由文本值旗标跳过其紧邻值；其余位置的 "--help"/"-h" 即帮助请求。
 */
export function hasHelpFlag(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--") return false;
    if (token === "--help" || token === "-h") return true;
    if (HELP_FLAG_VALUE_FLAGS.has(token)) index += 1;
  }
  return false;
}

// scoped help 的收尾提示行：指向完整帮助。
const SCOPED_HELP_FOOTER = "完整帮助：wao --help";

/**
 * TD-494：按命令前缀从 HELP_TEXT 提取 scoped 帮助。
 * 归一：裸 wao 命名空间子命令（init → wao init；wao wao init → wao init）；
 * 匹配：最长前缀优先（runs delivery review 优先于 runs delivery 优先于 runs），
 * 词边界对齐（"  <key> " 起始或整行恰为 "  <key>"）。
 * 回退：没有任何更窄匹配行（未知命令带 --help）→ 完整 HELP_TEXT。
 */
export function formatScopedHelp(argv, waoSubcommands) {
  const words = [];
  for (const token of argv) {
    if (token.startsWith("-")) break;
    words.push(token);
  }
  // "wao wao init" 这类名字空间重复写法收拢一个（argv ["wao","wao","init"] 的
  // 首个 wao 是命名空间派遣器，第二个是同一个命名空间词）。
  if (words[0] === "wao" && words[1] === "wao") words.shift();
  // 裸子命令归一到命名空间形：init --help 与 wao init --help 同页。
  if (words.length > 0 && words[0] !== "wao" && waoSubcommands.includes(words[0])) {
    words.unshift("wao");
  }
  for (let end = words.length; end >= 1; end -= 1) {
    const key = words.slice(0, end).join(" ");
    const lines = HELP_TEXT.split("\n").filter(
      (line) => line === `  ${key}` || line.startsWith(`  ${key} `),
    );
    if (lines.length > 0) {
      return `${lines.join("\n")}\n\n${SCOPED_HELP_FOOTER}\n`;
    }
  }
  return HELP_TEXT;
}

// A-1（friction 2026-08-15 #1）：run <agentId> 的 agentId 位置误填顶层命令名时
// （如 `run status ...`）做 did-you-mean 提示。与 HELP_TEXT 的关系是双向守卫
// （HELP_TEXT 每个两空格命令行首词必须在闭集内，闭集每个成员在 HELP_TEXT
// 有行锚定条目）；不含 help（HELP_TEXT 无 help 命令行）。
export const COMMAND_NAMES = Object.freeze([
  "version", "consult", "registry", "retry", "resume", "run", "status", "tail", "collect",
  "stop", "runs", "dashboard", "worktree", "wao", "mcp", "playbook", "serve",
  "feedback", "skill", "manual",
]);

// A-2（friction 2026-08-15 #2）：`run --help` 用法页。顶层 HELP_TEXT 字节冻结
// （docsSurface 生成层把 docs/surface/cli.md 与 generate() 输出做字节对比），
// run 的详细用法放在这里由 `run --help` 打印（--help 必须是 run 之后的第一个参数）。
export const RUN_USAGE_TEXT = `run <agentId>|--lane <lane> --role <role> --prompt "..." [options]

Run one agent to completion and print a summary (default text format).

Flags:
  --prompt TEXT                  the task prompt (required unless --prompt-file is given)
  --prompt-file FILE             read the task prompt from FILE (multi-line safe)
  --lane LANE --role ROLE        dispatch by lane and role instead of an agent id (always together)
  --explain                      print what the agent id or lane/role resolves to, then exit without dispatching
  --cwd DIR                      target project directory (required for --background delivery runs) — must be an existing directory; a missing or non-directory path is refused at dispatch/start before any side effect
  --registry FILE                agent registry file (default config/agents.json)
  --run-dir DIR                  transcript directory (default runs/)
  --poll-interval MS             status poll interval in ms
  --wait-timeout MS              bounded observation deadline in ms (1000-600000); on expiry WAO records
                                 run.observation_deadline_reached and keeps waiting for the natural terminal —
                                 it NEVER stops the worker. Bounded observation window:
                                 runs wait <runId>; dispatcher-independent survival: --background
  --format json|text             output format (default text)
  --isolate                      run in an isolated worktree
  --no-isolate                   run in the target directory even when the config isolates by default
  --require-certified            dispatch only certified workers
  --background                   fork a detached runner and return immediately
  --scorecard-rules-file FILE    load scorecard rules from FILE (JSON)
  --scorecard-rules JSON         inline scorecard rules (JSON string)
  --scorecard-mode warn|hard|off default evidence check when no rules are given: warn (default) records, hard fails a run without evidence, off skips it
  --tag key=value                tag the run
  --delivery-spec-file FILE      delivery mode spec (requires --isolate; a --background delivery run also requires --cwd)
  --read-only                    declare a read-only run (advisory observation; forces --isolate; mutually exclusive with --delivery-spec-file and --no-isolate)
  --input FILE                   hand a repo file (any type, e.g. a gitignored reference file) to a --read-only run: copied into the private clone's .wao-inputs/ (repeatable; at most 16 files / 32 MB; refused before any side effect when missing, outside the repo, too big, or combined with --delivery-spec-file)
  --model ID                     per-dispatch model override (one dispatch only, never written to the registry; replaces only the registry model's id — contextWindow/providerID/variant are preserved)
  --reasoning EFFORT             per-dispatch reasoning effort override (one dispatch only, never written to the registry; replaces only the registry reasoning's effort — minimal/low/medium/high/xhigh/max; composable with --model)
  --purpose worker|frontend-design|image  dispatch purpose for the dispatch-route check. Default: worker for new dispatches; --read-only dispatches are not checked. An off-route lane on a firm route is refused (lane_off_route) unless --why is given; the receipt carries route.
  --why TEXT                     reason that lets this dispatch insist on an off-route lane (or off-route consult seats). Redacted and length-capped, then recorded on the run (run.started.route.why) — e.g. --why "用户指定"

Notes:
  - The file given to --delivery-spec-file must contain the INNER delivery object
    itself ({"allowedPaths":[...],...}; "mode" is optional and defaults to
    "git_commit_v1"), WITHOUT an outer {"delivery": ...} wrapper.
  - A --background delivery run additionally requires an explicit --cwd: the
    delivery ownership record (run.background_submitted.cwd) is built from it,
    and the dispatch is refused before any side effect when it is missing.
  - --read-only declares advisory observation, never a gate: WAO observes
    tool-reported file writes (run_activity readOnlyObservation) but never
    auto-stops or fails the run on observed writes; final judgment is the Lead's.
  - --model VALUE must be a non-empty string of at most 128 characters, not
    starting with "--", with no whitespace or control characters (the
    background runner's flag parser would split a "--"-prefixed value). It is
    mutually exclusive with --require-certified (the certification matrix is
    recorded per provider+model, so any override voids the certified
    combination) and with provider-session reuse agents (a resumed
    conversation must run one model). A mistyped model id is only reported by
    the provider when the worker starts — the echoed "effective model" in the
    dispatch output is advisory: it shows what WAO threaded, not that the
    provider accepts the id. --model exists only on run and retry; a
    persistent model change belongs in the registry model policy.
  - --reasoning VALUE must be one of the closed effort set
    minimal/low/medium/high/xhigh/max; anything else is refused with a fixed
    text (never echoing the value). It may be combined with --model (the
    per-dispatch "model + effort" pairing). It is mutually exclusive with
    --require-certified (any override voids the certified-combination claim)
    and with provider-session reuse agents (a resumed conversation must run
    one reasoning effort); when combined with --model against a reuse agent,
    the refusal names the override actually at fault. A backend that cannot
    express the effort or only a conditional subset
    (e.g. deepseek-acp: low|high|max only)
    refuses the dispatch
    through its existing policy gate with a hint naming --reasoning. The
    echoed "effective reasoning" is advisory in the same sense as the model
    echo. --reasoning exists only on run and retry; a persistent
    reasoning change belongs in the registry reasoning policy.
  - --help must be the FIRST argument after run: npm run cli -- run --help
`;
