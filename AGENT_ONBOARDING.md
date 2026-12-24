# Agent Onboarding — WAO 安装与上手指南

> 你是一个 agent runtime / MCP 宿主（在册宿主与验证态见 §4e；任意宿主均可走 host-neutral 片段），被要求把 WAO（Windows Agent Orchestrator）当作技能安装并使用。
> 本文档是你的入职手册。读完它，你就知道：WAO 是什么、怎么装、怎么自检、怎么安全地开始调度 worker。
>
> **如果你已经是 WAO 主控（已装好）**：跳到 §4 开始用。本文档是首次安装时读的。

---

## 1. WAO 是什么

WAO 是一个 **Windows 原生、headless 的 agent 编排控制平面**。它不自己推理，而是调度其它 agent runtime（如 claude-code / codex / zcode——支持的 backend 适配器闭集见生成的 `docs/surface/certification.md`）作为 worker 干活，自己负责：dispatch、transcript 记录、worktree 隔离、resume、metrics、scorecard 门控、项目记录（`.wao/`）。

**你的角色**：你是主控（lead）。你用 WAO 的命令派发任务给 worker，监控、验收、整合。你不直接干全程——你编排。

**核心原则**（不可违反，详见 `SKILL.md`）：
1. 编排逻辑不灌进 worker 的 system prompt（worker 只看到干净任务 prompt）
2. transcript 是事实来源（不是 session context）
3. 状态外化到 `.wao/` 文件（不依赖 session 活着）

---

## 2. 部署模型（必读，避免装错位置）

WAO 是**"装一次，开发多个项目"**的工具。有两件不同的事，不要混淆（本文的 `<目标项目>` 都指你要开发的项目根）：

| 事 | 做几次 | 装在哪 | 是什么 |
|---|---|---|---|
| **装 WAO skill** | 一次 | **runtime 的 skill 目录**——用 `skill link --host <host>` 建立指向本检出的 junction（先预览再 `--apply`）；哪些宿主有核实槽位见 §4b | 让 runtime 知道 WAO 这个技能存在 |
| **初始化目标项目的 .wao/** | 每个被开发项目一次 | **目标项目根目录**（如 `<目标项目>` 仓） | 该项目的状态/决策/交接记录 |

**关键区分**：
- WAO skill 本身**装在 runtime 目录，不装在被开发项目里**。装到项目目录会污染项目（owner 明确要求不污染）。
- `.wao/` 建在**被开发的目标项目里**（因为它记的是那个项目的开发状态）。
- worker 的 `cwd` 怎么解析、agents.json 为什么不写死派发目标：见 §4c（cwd 语义）与 §4e（CLI `--cwd` 与 MCP `expectedWorkspaceRoot` 的分工）。

**安装形态与"我实际用的是哪份 WAO"**：执行权威=**唯一一份物理检出**。技能发现路径与全局入口应以目录链接（junction）指向它——链接同体，不存在同步义务；任一入口若是物理拷贝而非链接，它就是漂移源（`wao doctor` 如实报告），收敛方式=改为链接或删除，**不维护拷贝同步**。installer 根是**没有开发仓的机器**上的安装形态，不与开发仓在同一台机器上并存。`wao doctor` 的 `invocation_method` 检查项**只报事实不裁决**：PATH 上有无全局 `wao`、版本是否漂移、skills 槽位是链接还是拷贝（链接显示目标）、当前检出根在哪；链接目标恰为当前检出时附报分支与未提交改动数（advisory，不阻断）。多份并存时收敛为一份属 Owner 机器裁定；判断"刚才那条命令用了哪份"以 doctor 报告的检出根 + 实际调用形态为准。

## 3. 前置条件检查

在安装前，确认环境满足（不满足的项先跑 §4d 的 doctor 报告给 owner——doctor 是建议性报告，不是使用门禁）：

- **Node.js v22 或 v24（≥24.23.0）**（其余版本被版本守卫拒绝；见 `docs/usage/install.md`「Node 版本」）——WAO 是 Node ESM，生产依赖仅 `@modelcontextprotocol/sdk` + `zod`（限 `src/mcp/**`），用 `npm ci` 安装（`npm install` 作放宽回退）
- **git**：WAO 以 git clone 分发，且 worktree 隔离/交付封装都依赖 git（缺失时装 WAO 的第一步 clone 就会失败；可用 `winget install Git.Git` 或官网安装器补装）
- **worker 可执行面**：**一条你能认证的车道就够**，不需要装齐。按车道形态分三类：进程 CLI 需在 PATH（claude-code 车道要 `claude`、codex 车道要 `codex`、deepseek-acp 车道要 `dsh`、minimax 车道要 npm 包 `@minimax-ai/code`——WAO 用 node 起包内 `cli.js`，不走 `mcode.cmd`、antigravity 车道要官方 CLI `agy`——也可在注册表写它的绝对路径）；zcode 车道用桌面捆绑的 `zcode.cjs` **绝对路径**（registry `binary` 字段，不依赖 PATH）；kimi-web 车道要 kimi 2.6 或更新、本地 serve 已启动（启动/端口见 `docs/usage/lanes.md`「kimi 车道的 worker serve」）；各 runtime 怎么装见 `docs/usage/install.md`「可选的 agent runtime」
- **认证任选其一**（各认证对应哪些车道见 §4c 选择表）：zcode 桌面登录态、官方 Claude OAuth `claude login`、`codex login`、`KIMI_WEB_TOKEN`（kimi-web 通道）、DeepSeek key `DEEPSEEK_API_KEY`（ACP 通道）、MiniMax key `MINIMAX_API_KEY`（minimax 车道；一次性启用见 `docs/usage/lanes.md`「minimax 车道的一次性启用」）、或 Antigravity 登录态（全部 antigravity 车道：与 Antigravity 桌面 App 共用系统凭据库，**不需要设任何 API key**；一次性启用见 `docs/usage/lanes.md`「antigravity 车道的一次性启用」）
- **WAO 项目目录**：owner 会告诉你 WAO 装在哪。**这个目录是 WAO 的源码 + 配置所在，不是被开发项目。**
- **Claude OAuth 隔离**：claude-code worker 用独立 `CLAUDE_CONFIG_DIR`，用户 `~/.claude` 不进 worker；机制见 `docs/certification-runbook.md`，现象与处置见 `docs/troubleshooting.md` §7.12。

---

## 4. 安装步骤

> **怎么调用 WAO 命令（必读）**：本文档所有命令都用 `npm run cli -- <command>`，它经 Node 启动器选受支持的版本；**默认 `node` 不受支持时，直接 `node <WAO>/src/cli.js` 会被 version guard 拒绝**（见 `docs/usage/install.md`「Node 版本」）。
> 下面命令里的 `<WAO目录>` 指 WAO 仓的根路径。
>
> 第一次必读：**`SKILL.md`**（Lead 操作纪律）和本文 **§6 安全边界**；命令参考用 `npm run cli -- --help`（生成副本 `docs/surface/cli.md`）。不读懂不要派发任务。
>
> 机器消费提示：脚本/agent 解析 WAO 输出时用 `npm run cli --silent -- <command>`——不带 `--silent` 时 npm 会把脚本 banner 打进 stdout，污染 `--format json` 的解析。

### 4a. 装 WAO 本体（一次性）

**一条命令（可选，只用于 Windows，等价自动执行下列步骤）**：`install.ps1` 是下面手动步骤的机械执行薄壳（不是第二套流程）——默认装到 `%USERPROFILE%\wao`、克隆最新 stable tag（仓库尚无 `vX.Y.Z` tag 时自动回退 `main` 并明示）、只检测不安装 Node 与 git、不改 PATH、不执行 npm link：

```powershell
powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/DrDexter6000/windows-agent-orchestrator/main/install.ps1 | iex"
# 带参数形态（装到别处 / 钉 ref / 卸载）：
powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -Dest D:\wao -Ref main
powershell -NoProfile -File install.ps1 -Uninstall   # runs/ .wao/ agents.json 先备份再删仓；-Purge 跳过备份
```

`-Ref` 只在目标目录**尚不存在**（首次 clone）时决定检出；已存在的干净检出只做 `git pull --ff-only`、从不 checkout 到 `-Ref`，tag 检出（detached HEAD）连 pull 也跳过——已装检出要换 ref 走下面的「升级与回滚」。

手动步骤（Linux、macOS 用这一条，命令相同；升级见下面的手工等价）：

```powershell
git clone https://github.com/DrDexter6000/windows-agent-orchestrator.git <WAO目录>
cd <WAO目录>
npm ci             # 按入库的 package-lock 精确安装；`npm install` 只在需要放宽版本时作回退
npm link           # 可选，每台机器一次：暴露全局 `wao` 命令（如 `wao dashboard`）
```

`npm link` 之后可以从任意目录用全局 `wao <command>` 代替 `npm run cli -- <command>`（如 `wao dashboard`、`wao doctor`），写法见 `docs/usage/dispatch.md`。不 link 时全部命令都用 `npm run cli -- <command>`。

预期内的安装期告警（不是装坏了）：`npm ci` 尾部可能显示 `N vulnerabilities`——全部来自 `@modelcontextprotocol/sdk` 的传递依赖（hono/fast-uri/ip-address 等 HTTP 库）；WAO 以 stdio server 运行、不暴露这些库的网络面，不阻塞上手。若你的默认 node 不在支持区间（见 `docs/usage/install.md`「Node 版本」），`npm ci` 还会先给一条 `EBADENGINE` 警告（npm 默认只警告不阻断）——随后所有 WAO 命令经 `npm run` 走 Node 启动器，不受影响。

#### 升级与回滚

升级与回滚没有专门命令，就是 git 检出 + 注册表迁移 + `npm ci` + 自检。从仍带 `daemon` 的版本（v0.12.0 及以前）升级，不论下面走哪条路，都先在换代码之前用**旧版**命令收尾：`wao daemon supervisor stop`（停 supervisor，不杀 daemon），再 `wao daemon stop`——新版本里 `wao daemon` 已按未知命令报错。`install.ps1` 对已装检出先查本安装下还在跑的 WAO 进程（有就停下、不拉取），再按这个顺序做：

- **升级（分支检出，如 `main`）**：重跑 `install.ps1`（对干净检出它做 `git pull --ff-only` → 注册表迁移 → `npm ci` → advisory `wao doctor`），或先停掉 WAO 进程再手工等价：
  ```powershell
  git pull --ff-only
  node scripts/wao-node.cjs scripts/migration/registry-lane-overrides.mjs           # 预览
  node scripts/wao-node.cjs scripts/migration/registry-lane-overrides.mjs --apply   # 已是新格式时什么都不做
  npm ci
  npm run cli -- registry validate
  npm run cli -- wao doctor --cwd <目标项目>
  ```
  检出有未提交改动时 `install.ps1` 直接拒绝——先自行 commit / stash / discard 再跑。
- **升级（tag 检出，detached HEAD）**：`install.ps1` 对 tag 快照跳过 pull（无 ff 可拉），换 ref 要手工 checkout：
  ```powershell
  git fetch --tags
  git checkout <新 tag>
  node scripts/wao-node.cjs scripts/migration/registry-lane-overrides.mjs --apply
  npm ci
  npm run cli -- registry validate
  npm run cli -- wao doctor --cwd <目标项目>
  ```
  （checkout 后重跑 `install.ps1` 也行：它跳过 pull，照样查进程、迁移注册表、`npm ci` + doctor。）
- **回滚**：`git checkout <上一个 tag 或提交>`（目标不在本地就先 `git fetch --tags`），之后同样 `npm ci` 再 doctor——依赖随版本变，`node_modules/` 虽不入库也要重装。
- **升级或回滚之后重启已打开的 MCP 宿主和看板（`npm run cli -- dashboard restart`）**：MCP 服务进程只在启动时加载代码（见 `docs/usage/host.md`），只换检出不会改变已在运行的服务。
- **从 v0.17.x 及以前升级，先抄出派活规矩**：私有注册表里的 `ownerRules` 与 `lanePolicy` 的成本档、评分已退役（读到不报错、不生效，`registry validate` 各提示一行），派活规矩改写成 `routes`；不写 `routes` 时 `wao lanes` 没有派工路线、派发也不核对。从 v0.16.0 及以前升级的，另外把写在 `config/lanes.json` 的 `dispatchHold` 搬进 `config/agents.json`（不会自动搬）。写法见 `docs/usage/lanes.md`「Owner 的个人设定」。
- **升级换了车道表里的型号、effort 或默认接线，不用改私有注册表**：这些只写在 `config/lanes.json`。旧格式注册表由升级时的自动迁移转换（见 `docs/usage/lanes.md`「旧格式迁移」）；迁移把原文件逐字节备份成同目录的 `agents.json.bak-<时间>`。回滚到注册表改成只放本机差异之前的版本时，先停掉 WAO 进程，再用这份备份换回 `config/agents.json`——旧代码读不了新格式。升级后跑过可靠性测试的，认证台账 `runs/reliability-summary.json` 的 caseId 也换了形状：升级前自己备份一份，回滚时一并换回。有意自己改车道，按 `docs/certification-runbook.md` 的「改一条车道」改。
- **数据目录不受 checkout 影响**：`runs/`（transcript）与 `config/agents.json`（你的私人 registry）都在 `.gitignore` 里，pull / checkout 不碰它们；`.wao/` 同样被忽略。只有 `-Uninstall` 才动它们（默认先备份到同级 `<Dest>-backup-<时间戳>` 再删仓）。

### 4b. 装 WAO skill 到 runtime 目录（一次性）

WAO 的 `SKILL.md` 符合 anthropic skill-creator 规范。**每个有核实技能槽位的宿主跑一次 `skill link --host <host>`：先预览（槽位、链接目标、当前状态），再 `--apply` 建立指向唯一物理检出的 junction**：

```
npm run cli -- skill link --host <host>          # 预览，零写入
npm run cli -- skill link --host <host> --apply  # 创建 junction
```

- 各宿主的槽位路径与核实证据的家是**宿主表**（`src/hostAdapters/hostDescriptors.js` 的 `skillSlot` 字段）——本文档不再逐个列路径，`--apply` 会建在核实过的槽位里；不读目录链接的宿主（如 antigravity）命令会给出要并入它技能配置的条目，其余没有核实槽位的宿主**按该宿主的文档安装**；WAO 不写宿主配置文件。
- 共享槽位（如 codex、zcode 与 kimi-code 都读的用户级目录）只链接一次，读同一槽位的宿主同时受益——`wao doctor` 的逐槽位报告会列出每个槽位被哪些宿主读。
- 摘链接用 `npm run cli -- skill unlink --host <host> --apply`：只删链接本身（非递归 rmdir），目标检出不动；物理拷贝（把整仓复制进槽位）是漂移源，`wao doctor` 会如实报告，收敛方式=改为链接或删除，**不维护拷贝同步**。
- "链接在"不等于"宿主已加载"：槽位读不读以宿主表的核实证据为准。

**不要把 WAO skill 装到被开发项目目录**（如 `<目标项目>`）——那是目标项目，不是 runtime 目录。装错位置会污染项目。

### 4c. 配置 worker registry：一条车道就够

先分清两份文件的作用域，不要混淆：

- **`config/lanes.json`（入库、git 跟踪、无密钥）**：每条车道的仓库事实，你不需要编辑它。
- **`config/agents.json`（你的机器差异，gitignored 不入库）**：这台机器的差异（`laneOverrides`，写 `{}` 即启用一条车道）、自包含试验条目（`agents`）与 Owner 的个人设定。

两份文件各写什么、覆盖怎么合并，见 `docs/usage/lanes.md`「registry 配置详解」。

**一个 runtime 就够用 WAO**（推荐保留两条不同族系的车道，会审才配得齐）。按你手上有的认证选一条：

| 你有的 runtime/认证 | 推荐车道 | 认证方式 |
|---|---|---|
| zcode 桌面版（已登录） | glm-pro / glm-flash | 无需 API key（登录态与桌面共享）；需在本机设好 `binary`（见 `docs/usage/lanes.md`） |
| codex | sol / astra | `codex login` |
| claude-code + 官方 Claude OAuth | opus / fable / sonnet | `claude login`（原生 OAuth）；fable 需 CLI 2.1.321+ |
| Kimi web 通道 | kimi、kimi-flash | `KIMI_WEB_TOKEN`（本地 serve bearer；token 来源/注入/引号纪律与 serve 启动见 `docs/usage/lanes.md`「kimi 车道的 worker serve」） |
| DeepSeek key | deepseek-flash / deepseek-pro | `DEEPSEEK_API_KEY`（deepseek-acp 通道，Windows User 环境变量）；另需 `dsh` 在 PATH 与 containment 资产（见 `docs/certification-runbook.md`） |
| MiniMax Code（`mcode`） | minimax | `MINIMAX_API_KEY`；一次性启用（装包、私有数据目录、`set-minimax-key`、注册表覆盖）见 `docs/usage/lanes.md`「minimax 车道的一次性启用」 |
| Google Antigravity CLI（`agy`） | 全部 antigravity 车道（`carbon`、`neon`、`helium`、`sonnet-agy`、`opus-agy`） | 与 Antigravity 桌面 App 共用的系统登录态（**不需要也不接受 API key env**）；一次性启用（装 CLI、登录、可选 `binary`）见 `docs/usage/lanes.md`「antigravity 车道的一次性启用」。git 的沙箱读权限由 WAO 派发时自动授予，也见该节 |

**写配置前，先问用户三件事**。每一问都能跳过；只问服务名和登录状态，不要 key 的值，用户主动给也别写进配置、别复述：

1. 你登录过哪些 agent 工具，有哪些订阅或 key？——对照上表先启用一条，有两家再配第二条。没答就按裸跑 `wao onboarding` 的探测结果选**一条**，用 key 的车道多按量计费，要告诉用户；一条能用的都没有，就告诉用户怎么按上表补一个（登录或设 key 都由用户自己做：设 key 请用户在自己的终端跑 `npm run cli -- wao key set <变量名>`，你不经手值）。
2. 哪些额度宽裕、哪些要省着用，默认谁写代码、谁做审查、一直不用谁？——据此写 `routes`：每个用途的 `order` 先便宜后贵，贵的放 `escalate`，长期不用的车道不放进路线（`notes` 只供阅读、不参与计算）；用户没偏好时，每个用途从已启用的车道里选一条最便宜、硬能力够的，说明“未经实测，可随时改”；只有一家模型时，交付审查找不到别家，同家审查要带理由才放行，照实告诉用户。用户点头再写。
3. 有没有暂时别用的车道？——按用户原话写 `dispatchHold`。

跳过的留空，别猜、别编：没写 `routes` 就没有派工路线与派发核对，由 Lead 自己选车道。

**启用车道**：`npm run cli -- wao onboarding --agent <车道 id>` 预览，加 `--apply` 写进 `config/agents.json`。它只写本机核实过的值，缺了就拒绝并点名；怎么补、kimi / minimax / antigravity 的一次性启用，见 `docs/usage/lanes.md`「本机值」。不带 `--agent` 只探测并列出各车道，不写配置、不替你选。

**个人设定**：后两问用户确认的路线与暂停说明由你直接写进 `config/agents.json`，形状见 `docs/usage/lanes.md`「Owner 的个人设定」。写完按 §4d 校验，再跑 `npm run cli -- wao lanes`，确认每个写了路线的用途都算得出车道，把启用的车道和个人设定念给用户确认。

`cwd` 缺省 `"."`：CLI 派发时取发起进程的当前目录（`--cwd` 可覆盖），MCP 派发只看本次调用的 `expectedWorkspaceRoot`。

接入新模型 / 新运行时见 `docs/certification-runbook.md`「接入新模型 / 新运行时」。

### 4d. 自检 registry 与环境（必做）

验证 registry 并自检环境（在 WAO 仓根目录下执行）：

```
npm run cli -- registry list --registry config/agents.json
npm run cli -- registry validate --registry config/agents.json
npm run cli -- wao doctor --cwd <目标项目>   # 用户还没说做哪个项目，就先用 WAO 仓自身
```

各命令的作用见 `npm run cli -- --help`（生成副本：`docs/surface/cli.md`）。


**doctor 是建议性（advisory）自检报告，不是使用门禁**：它按 registry 里保留的 worker 收窄检查（scoped）——Node 版本、保留 worker 需要的 CLI 在 PATH、保留 worker 声明的凭据 env 名、agents.json 配置、目标项目的 `.wao/` 是否初始化。verdict 分三级：`HEALTHY`（无 FAIL 无 WARN）/ `DEGRADED（N warn）`（仅 WARN）/ `BROKEN（N fail）`（有 FAIL）——HEALTHY/DEGRADED 可直接继续；BROKEN 项按各条 `run:` 提示处理后由 owner 裁决是否继续，不自动阻断。

**（可选）`.wao init` 项目规划记录**：`npm run cli -- wao init --cwd <目标项目>` 会在目标项目根建 `.wao/`（6 个槽位：project.md/decisions/pipeline/handoff/runs/migration；`decisions/` 可以缺席），用于记录项目的计划/状态/决策/交接——它不是 MCP workspace 绑定或 `run_dispatch` 的前提，没有 `.wao/` 照样能派发任务；需要项目级记录时再补。inbox 与 state 是可选槽位（init 不预建，已存在的历史 state/ 布局放行）。另：WAO 仓自身不带 `.wao/`，把它当目标项目用时先跑一次 `wao init`。目标项目是链接工作树（`git worktree add`）时，除 `decisions/` 外的本地状态默认落到主工作树的 `.wao/`（`decisions/` 若随分支提交，就留在工作树）。

### 4e. 连接 MCP Host（主控通道）

在 MCP host（Claude Desktop / Codex CLI / OpenCode / 任意 MCP client）里把 WAO 注册为 stdio server。正式注册走 `mcp bind`：codex 由它直接写入目标项目的 `.codex/config.toml`（带 `--cwd <目标项目>`，不带则依次取 `WAO_TARGET_CWD`、当前目录；写入后重启或新开 Codex 任务才生效）；其余宿主由它打印宿主形态的注册片段——Node 启动器 `scripts/wao-node.cjs`、`src/mcp/stdio.js`、registry 与 runDir 都是绝对路径（宿主启动 cwd 不保证在 WAO 仓内），由你并入宿主自己的配置：

```
npm run cli -- mcp bind --host <host> --cwd <目标项目>
```

`npm run mcp -- --registry config/agents.json --run-dir runs` 不是注册命令：它只用于在 WAO 安装根目录里手工 smoke。

- 逐宿主的注册方式、`mcp status`、`wao onboarding --host <id>`、未验证宿主入表、zcode 插件接入：见 `docs/usage/host.md`「项目级 Workspace Activation」。
- **CLI `--cwd` 指定派发目标项目**（run 族：worker 的工作目录，须是已存在目录；workspace 观察/过滤面随之）。
- **MCP 派发的 workspace 来自本次调用**：会动工作区的工具必传 `expectedWorkspaceRoot`（本项目 Git 顶层）；`--workspace-root` / `roots/list` 只定只读工具的缺省范围（读类工具也可按调用带 `expectedWorkspaceRoot`，带了只认它），与 CLI `--cwd` 是两回事，别混。

### 4f. 首次只读 canary

用一个**进程式 worker**（车道表里 zcode / codex / claude-code / deepseek-acp / minimax / antigravity 车道都是进程式——deepseek 需 `dsh` 与 containment 资产，见 §4c；minimax 与 antigravity 车道的前提见 §4c；kimi-web 车道需先起 serve，见 §4c）跑一个最小只读任务，验证端到端。`<agentId>` 填你在 §4c 保留的那个 worker——从 `registry list` 的输出里挑它的 id 复制过来：

```
npm run cli -- run <agentId> --prompt "Read package.json and report the package name. One sentence." --cwd <目标项目> --registry <WAO目录>/config/agents.json --format json --read-only
```

如果这个跑通返回 `completed: true` + assistant 文本，说明 WAO 调度链路通了。`--read-only` 声明只读观察 run（advisory、强制隔离、注入只读执行合同、不带 delivery）。`--cwd <目标项目>` 指定被开发项目，`--registry <WAO目录>/config/agents.json` 指定 WAO worker registry；首次上手不要省略这三个参数。新机器上还没有别的项目时，可以暂时用 WAO 仓自身作 `<目标项目>`（上面带 `--read-only` 的 canary 在隔离目录里跑）。

---

## 5. 开始用：最小闭环

### 派发第一个任务

```
npm run cli -- run glm-flash --prompt-file <任务书> --delivery-spec-file <交付规格> --isolate --background --cwd <目标项目> --registry <WAO目录>/config/agents.json --format json
```

改文件的活一定带 `--isolate` 和交付规格，不带就直接改你的检出；规格怎么写见 `npm run cli -- wao manual delivery "场景 4b"`。命令里的 `glm-flash` 换成你接好的车道；各车道的限制与注意事项看 `npm run cli -- wao lanes <车道>`。

### 记录状态

用 `.wao/` 命令记录，**不要自己新建文档文件**（会导致文档熵增）：

```
# 记录一个决策
npm run cli -- wao decision add --cwd <目标项目> --title "为什么选 X" --body "理由"

# 写交接卡（给下游 worker）
npm run cli -- wao handoff write --cwd <目标项目> --from lead --to coder --summary "任务描述"
```

---

## 6. 安全边界（绝对不可违反）

无人值守或对停止敏感的工作开始前先读本节。worker 看不到这些约束，由 Lead 负责：

1. **默认用进程式车道（车道表里的 zcode / codex / claude-code / deepseek-acp / minimax / antigravity）。** 停止仍要按第 2 条核验。
2. **`stop` 之后看回执的 `verified`（MCP 是 `stopVerified`），不只看命令返回。** abort 请求成功 ≠ 后台停了。任何模型在某些任务上都可能一直跑下去，别假设它会自己停。
3. **任务结束后检查残余进程**（按所用 backend）：kimi-web 车道的会话进程群（kimi.exe 及子进程）用 `wao serve status` 检查、必要时按 `docs/usage/lanes.md` 的 serve 维护配方处置——进程名在场本身不等于泄漏；进程式车道用 `tasklist` 查残留。
4. **无人值守时盯 `ALERTS.log`**（在该运行转录旁边）：停止没核实、超预算（运行随即失败并清理）、交付运行空完成被拦下时，WAO 写到这里并尝试弹窗。
5. **用 `.wao/` 记录，不新建文档，不把上下文塞 session。**

**核心**：token 拿来用是投资，可接受；无人值守的无用循环 + 不清理残余，绝对不可接受。

---

## 7. 进阶：多步任务

多步任务用现有原语组合：并行研究与核验用 `run_consult`（CLI `consult run`），实现加验证用带交付规格的派发（`run --delivery-spec-file` / `run_dispatch`），续接与纠偏用 `run_continue` / `run_correct`。WAO 不提供预先声明的多步计划。

---

## 8. 遇到问题

- **worker 401**：凭据 env 没配（`wao doctor` 会查出 FAIL 并给 `run:` 修复提示）
- **run 失控（烧 token）**：先 `npm run cli -- status <runId>` 看它在做什么（记下输出里的 `observedSeq`），再 `npm run cli -- stop <runId> --observed-seq <n> --reason "<为什么要停>"`，看回执的 `verified`；未验证时按 run 实际 backend 查证残余进程再定点处置（排障见 `docs/troubleshooting.md`）
- **不确定环境**：跑 `wao doctor`（advisory——HEALTHY/DEGRADED 可直接继续，BROKEN 项按 `run:` 提示处理后由 owner 裁决）

详细排障：`docs/troubleshooting.md`。

---

## 9. 正式验收与认证（MCP-native）

§4f 的 CLI 只读 canary 是**诊断工具**，不是正式验收。**正式验收只能走 MCP-native 链**，且 worker 须先带一个就绪信号。

**就绪信号二选一**（helper 本身不产生就绪，只指路/写手册式放行）：
- **认证（推荐）**：`npm run reliability -- --agent <agentId>` 写真实状态（certified/conditional/...）进 `runs/reliability-summary.json`；`delta` 档的车道最高到 `conditional`，要 `certified` 加 `--profile strict`。helper 只报告这条命令，不替你跑。
- **手册式放行**：`npm run cli -- wao onboarding --agent <agentId> --endorse-worker <agentId>` 仅写 `manualOverride: "cleared"`（既有 Owner 信号），不动 status、不捏造就绪。`--endorse-worker` 必须与 `--agent` 完全一致；可单独或配合 `--apply` 使用。

**正式验收链**（三个 MCP 工具，按序）：

```
lead_preflight  →  run_dispatch（只读、no-delivery canary）  →  run_await_result
```

1. `lead_preflight`：确认 registry/环境可派发（advisory，非硬门）。
2. `run_dispatch` 发一个**只读、不带 delivery** 的 canary（如"读某文件，一句话汇报"），只验证 dispatch/transcript/worker 链路通，不产出交付。
3. `run_await_result`：等终态 + assistant 文本。

**PASS 判据**（三者同时成立）：**clean terminal**（transcript 无 `run.error`/失败事件）+ **终态 `completed`** + **非空 assistant 文本**。缺一不可。

**`run_dispatch` accepted ≠ PASS**：返回 `runId` 只表示派发被接受、开了 transcript，不等于 worker 成功。只有 `run_await_result` 到 `completed` + 非空 assistant 文本 + clean terminal 才算 PASS。

**非 PASS 的四个诊断分支**（映射控制平面 closed-set `DIAGNOSIS_CATEGORIES`，只给事实不给处方）：
1. **provider / 认证**（`provider_auth` / `config_conflict`）：401、key 缺失/无效、登录态失效。
2. **worker 空停**（`crash` / `no_effect` / `provider_disconnect`）：进程非零退出、有活动无产出、或静默≥120s 后死。
3. **超时 / 传输窗口到期**（`timeout` / 等待窗口 / MCP 传输断）：**传输或窗口到期 ≠ worker 停止**——是控制器不再等/stdio 断了，worker 进程可能还活着，别当成 crash，先查进程/重新 await。
4. **PASS**：clean terminal + `completed` + 非空 assistant 文本。

**host-neutral MCP 片段**：`wao onboarding --json` 给出通用 `mcpServers.wao` stdio 片段（入口是 Node 启动器 `scripts/wao-node.cjs`）；各宿主的形状见 `docs/usage/host.md`。

**`wao onboarding` 结果携带 bounded acceptance projection**：`wao onboarding --json` 附一段 bounded **acceptance projection**——**advisory**、**host-neutral**，列出三个 MCP 步骤（`lead_preflight` → `run_dispatch` → `run_await_result`，canary 只读、no-delivery）、PASS 判据与 accepted ≠ PASS 的区分，以及四个 closed recovery 分支：`host-not-invoked`（Host 在调用前被证取消，不是一次 WAO run）、`transport-unknown`（结果缺失/传输丢失是 unknown、非证明 worker 未启动——任何重试前必先查最近运行（`lead_preflight` `recentRuns`）/ point-in-time 事实：unknown ⇒ no blind redispatch，无自动重试、不盲目重新派发）、`workspace/preflight`（workspace 绑定或 preflight 问题阻断派发就绪）、`provider/runtime`（provider/runtime 失败是 post-run 分支，只在 runId 绑定的 WAO run 存在后诊断）。它只给事实不给处方、不点名 Host、不带绝对路径/凭证/prompt/argv/PID/session，也不触发任何自动重试或 mutation。本节是这段投影的权威说明；命令输出只是它的载体，不复制 `docs/usage/host.md` 全量配置。

---

## 10. 贡献者路径（给 WAO 本身写代码）

> 本节给想改 WAO 仓库本身的开发者；只是用 WAO 不需要读。

- **从哪读起**：先读 `AGENTS.md`，再按 `docs/ssot.md` §0.1 行动面阅读表里 `repo-change` 那一行读——那张表是唯一的阅读清单。
- **src 分层与依赖方向**：见 `docs/02-architecture.md` §1.1（由 `test/isolation-infra/layering.test.js` 机器强制）；目录与模块边界见同文 §7。
- **测试按领域分目录**，改哪块就先看对应目录的既有测试：

| 目录 | 覆盖 |
|---|---|
| `delivery/` | 交付投影、验证、审查 |
| `run-lifecycle/` | run 生命周期、续谱、sessionReuse |
| `mcp-surface/` | 17-tool 冻结工具面与 MCP wire 契约 |
| `transcript/` | 事件解析、summary、collect 投影 |
| `registry-roles/` | registry schema、角色与车道 |
| `backends/` | 各 backend 适配 |
| `isolation-infra/` | worktree 隔离、canonical runner、**docs-consistency 文档漂移守卫** |
| `parsers/` | backend 输出解析 |

  此外还有 `application/`、`commands/`、`process/` 等域目录。新测试文件必须同批登记进 `test/manifest.json`；怎么跑、何时跑全量、失败怎么判读见 `docs/testing.md`。改 delivery、解析或分类逻辑时绿测试不够，要对照真实转录冒烟（`AGENTS.md`）。
- **测试必要性四问**：触碰某测试文件时顺带过一遍——可证伪吗（哪种错误实现会红）/ 独有覆盖吗（是否已被更强断言覆盖）/ 是值指纹吗（硬编码计数/ID/文案——优先改为从权威源派生）/ 测的是行为还是自家夹具。删测试走三级规程：Owner 冻结契约须 Owner 明示；值指纹测试退役在提交说明里写明；为防同一事故复发的同类测试，删到只留一条。
- **别顺手修无关问题**：改动中发现的无关问题写进 PR 正文或另开 issue。

**首次贡献**：找到要改的源码与测试目录；按 `docs/testing.md` 定向跑相关测试确认起点全绿；写测试、改实现（新测试文件登记 manifest）；按 `docs/testing.md` 决定最终候选上跑哪些测试（改代码要跑一次全量）；提 PR，正文写清改了什么与验证证据。

---

## 给 owner 的话

这份文档是给 agent runtime 读的。如果你（owner）要让一个新 runtime 上手 WAO：
1. 把 WAO 目录路径告诉它
2. 让它读本文件
3. 让它跑 `registry list` / `registry validate` + `wao doctor`
4. doctor 报告无阻点（或你裁决可继续）后，让它跑 §4f 的只读 canary
