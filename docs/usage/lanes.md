---
read_when: 配置一条车道、写 Owner 的个人设定、kimi / deepseek / minimax / antigravity 车道的前提与一次性启用、维护 kimi 车道的 serve、认证入口
---
# 车道配置与维护

> [使用手册](../usage.md)

## 先看这里

| 要做的事 | 最常用的写法 | 细节在 |
|---|---|---|
| 看有哪些车道、能不能用 | `wao lanes`（一屏：派工路线与各车道额度，额度缺省就读）；一条车道的画像、认证、就绪与额度看 `wao lanes <车道>`（出处加 `--evidence`）；`wao doctor` 做环境体检 | 「registry 配置详解」 |
| 在本机启用一条车道 | `wao onboarding --agent <车道>` 预览，加 `--apply` 写进 `config/agents.json` 的 `laneOverrides`。zcode 要找得到本机 `binary`；kimi 不能只靠 onboarding——先拉起 serve，再在覆盖里写 `serveUrl` 等本机值 | 「本机值（覆盖里写什么）」 |
| 报 `registry_migration_required` | 旧格式（没有 `laneOverrides`，车道键还在 `agents` 里）：先预览、再加 `--apply` 跑 `scripts/migration/registry-lane-overrides.mjs`（自定义注册表带报错给出的 `--registry FILE`）。新格式（已有 `laneOverrides`）里 `agents` 的试验条目与车道同名：给试验条目和认证矩阵里对应的 `agentId` 改名 | 「旧格式迁移」 |
| deepseek 车道报目录权限错（`SetNamedSecurityInfoW failed`） | 车道默认接线已关掉 harness 的写入沙箱（`DSH_PERMISSION_MODE=danger-full-access`），通常碰不到；想保留沙箱就在 `laneOverrides.<车道>` 写 `"env": {}`，并对每个项目目录跑 harness 自带的修复脚本（它会改目录权限，影响见该节） | 「deepseek 车道的目录权限前提」 |
| kimi 车道要的 serve 没在跑 | 车道写了 `serveWorkspaceDir` 时，派发在本机端点明确拒绝连接时会自动拉起（超时或端口上已有别的 HTTP 应答都不会）；手动用 `pwsh -File scripts/kimi-serve.ps1 -KimiHome <主目录> -Port <车道 serveUrl 的端口> -WorkspaceDir <工作区>` | 「拉起 worker serve」 |
| kimi serve 的日常维护 | `wao serve status` 看规模与会话数；`wao serve sweep` 先干跑再 `--apply`，只清 WAO 认领且工作树已不在的会话；`wao serve recycle` 闲置时重启（车道没写 `serveWorkspaceDir` 时要带 `--workspace-dir <工作区>`） | 「进程荚与维护命令」 |
| 认证一条车道、接入新模型 | 认证操作都在认证 runbook | 「认证正文总落点（certification runbook）」「接入新模型 / 新运行时」 |
| minimax 车道报 key / 数据目录未就绪 | 按「minimax 车道的一次性启用」做完那几步（同一个 PowerShell 窗口里设好数据目录、区域与 key，再用装包时的 node 记 key） | 「minimax 车道的一次性启用」 |
| antigravity 车道里 worker 的 git 报 `not a git repository` 或依赖检查报 `Access is denied.` | WAO 在派发时自动给主仓库 git 公共目录与 `<仓库根>\node_modules` 授 AppContainer 读权限；先看转录里那条授权事实：授权命令失败时按它给出的手动命令执行（`icacls …`）；核对不符时不给命令、也不要手动补授（见下文「git 与沙箱」） | 「antigravity 车道的一次性启用」 |

## registry 配置详解

车道配置分两份文件：

- **`config/lanes.json`（仓库跟踪、无密钥）**：每条车道的全部仓库事实——四轴、默认接线 `wiring`、认证档位 `certification.profile`。改型号、effort、默认参数只改这里。
- **`config/agents.json`（gitignored）**：这台机器的差异与 Owner 的个人设定——
  - `laneOverrides`：键=车道 id（`{}` 即启用；zcode、kimi 另需本机值）；值的顶层键**整键替换**车道默认值（`"args": []` 清空默认参数，`"env": {}` 同理）；不能写四轴与档位；WAO 不读的键 `registry validate` 会提示。
  - `agents`：自包含试验条目，永不与车道表合并；键不能与车道 id 撞名。
  - `routes`、`lanePolicy`（可选）：见「Owner 的个人设定：潮汐派工（Tide Routing）路线与车道政策」。

任何路径的 `--registry` 都这样与本安装车道表合成。默认接线有两项放宽权限：claude-code 的 `--dangerously-skip-permissions`、deepseek-acp 的 `DSH_PERMISSION_MODE=danger-full-access`（worker 无人值守，答不了权限提示）。某台机器要保留权限提示或沙箱，就用 `[]`/`{}` 覆盖（deepseek 先看下文「deepseek 车道的目录权限前提」）。

```jsonc
{
  "laneOverrides": {
    "sol": {},
    "opus": { "args": [] },
    "glm-flash": { "binary": "C:/Users/<you>/AppData/Local/Programs/ZCode/resources/glm/zcode.cjs" },
    "kimi": { "serveUrl": "http://127.0.0.1:58628", "kimiHome": "C:/Users/<you>/.wao/kimi-home" }
  },
  "agents": {
    // ── claude-code（官方 OAuth 原生通道，无 provider wrapper 块）──
    "my_claude_exp": { "backend": "claude-code", "model": { "id": "<modelId>" }, "reasoning": { "effort": "<effort>" }, "cwd": "." },
    // ── zcode ──
    "my_zcode_exp": { "backend": "zcode", "binary": "C:/path/to/zcode.cjs", "model": { "id": "bigmodel-api/<modelId>" }, "cwd": "." }
  }
}
```

### 本机值（覆盖里写什么）

只写本机才知道的值，车道表里的默认值不要抄。`wao onboarding --agent <车道> --apply` 只写核实过的值，找不到就拒绝并点名缺的键，不写占位：

- **zcode**：`binary` = 桌面捆绑 `zcode.cjs` 的绝对路径，标准位置 `%LOCALAPPDATA%\Programs\ZCode\resources\glm\zcode.cjs`（Linux 为 `/opt/ZCode/resources/glm/zcode.cjs`；装在别处就手写；桌面更新会漂移）。
  - 承重环境桥 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`、`ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 须解析到真实文件，顺序与子进程一致：覆盖的 `env` → 进程环境 → Windows User 作用域。能解析到就别在覆盖里写（会盖掉有效值）；解析不到也别写占位，就绪面会点名缺哪个。文件在 `%USERPROFILE%\.zcode\v2\`（`provider_config.json`；`runtime\provider\windows-x86_64\<桌面版本>\...\zcode-builtin.json`，桌面装新版后要先启动一次才会生成）。
  - 桌面端应用内更新在安装前会结束所有跑 `zcode.cjs` 的进程，包括 WAO worker（运行以 `zcode app-server transport closed` 失败）：有 worker 在跑时别点更新。
- **kimi**：`serveUrl` 须是你自己拉起的本地回环端点（见下文「kimi 车道的 worker serve」），`kimiHome`、`serveWorkspaceDir` 同属本机值。没有可信端点就显示未启用，onboarding 也不替你编端口，kimi 要手工启用：拉起 serve，在 `laneOverrides.<kimi 车道>`（`kimi` 或 `kimi-flash`，两条共用同一个 serve）写 `serveUrl`，再跑 `npm run cli -- registry validate`。
- **deepseek-acp**：凭据名 `DEEPSEEK_API_KEY` 在车道表，值设在 Windows User 环境变量，不写进覆盖。覆盖里写 `env` 会整键替换默认的 `DSH_PERMISSION_MODE`，要保留就一并写上。
- **minimax**：`env` 里写 `MINIMAX_DATA_DIR`（私有数据目录的绝对路径）与 `MCODE_REGION`（如 `cn`）；`binary` 可选，写"装包时用的那个 node"的绝对路径（没写用 PATH 上的 `node`）。一次性启用（装包、建目录、`set-minimax-key`）见下文「minimax 车道的一次性启用」。
- **antigravity**：`binary` 可选，写 `agy.exe` 的绝对路径（没写用 PATH 上的 `agy`）；认证与 Antigravity 桌面 App 共用登录态，没有凭据 env，覆盖里不需要写 `env`。一次性启用（装 CLI、登录）见下文「antigravity 车道的一次性启用」。
- **`sessionReuse`**：按角色派发时以 `config/roles.json` 的角色政策为准；车道上的值（`null` 即每次开新会话）只管不按角色派发的情形。

会审席位怎么判定见[会审](consult.md)。

`npm run cli -- wao lanes` 一屏给派工路线与各车道额度；一条车道的画像、认证简表、就绪探测与额度看 `wao lanes <车道>`，出处加 `--evidence`；开工时 `lead_preflight` 带同一份 `lanePlan`。额度缺省就读，30 分钟内的读数直接用快照；真读时有两处动作：读 Claude 会发一条约 900 token 的 haiku，配了 `serveWorkspaceDir` 的 kimi 会拉起没在跑的 serve（GLM 要有 `ZHIPU_API_KEY`）。`--quota` 只为旧脚本保留，不改变行为。

worker 不带你的个人技能、插件与连接器，你自己的 harness 配置不动：codex 按次关掉个人技能说明、插件与连接器；antigravity 在私有主目录里排除自带技能，写不进就拒派；zcode 按次拒掉 Skill 工具，连项目自己的 `.agents/skills` 也看不到（`AGENTS.md` 照常带进来）；kimi、minimax 的做法见下面各自一节。

### Owner 的个人设定：潮汐派工（Tide Routing）路线与车道政策

```jsonc
"routes": { // 派工路线：用途 worker、frontend-design、image、plan-review、delivery-review
  "worker": { "order": ["glm-flash", ["deepseek-flash", "kimi"]], "mode": "first", "escalate": ["sonnet"] }, // 数组=同组；mode first|rotate；可加 fallback
  "notes": ["选车道准则，至多 5 句、每句 ≤200 字"]
},
"lanePolicy": {
  "<车道>": {
    "dispatchHold": "暂停原话", // ≤200 字
    "hideOnDashboard": true,
    "use": "只做会审", // ≤24 字
  }
}
```

都可不写（没启用的车道也能写）。`routes` 就是潮汐派工的路线，驱动 `wao lanes`、预检 `lanePlan` 与派发核对（见[派发](dispatch.md)）；`escalate` 里的车道额度富余（带重置时刻的订阅：最长那档（周或月）的 剩余额度% ÷ 剩余时间% > 1.2；任一周、月档 < 0.8 或剩不到 5%，或 5 小时额度剩不到 20%，算紧张）时自动进候选、排最前，进了当前首选格就免理由；候选都紧张时取剩得最多的，会审名单标“紧张，剩 X%”；`lanePolicy` 不进派发解析/运行记录，`dispatchHold`/`use` 在 `wao lanes`、`lead_preflight` 里提示，CLI 派发时 `dispatchHold` 另打一行；会审写了该用途路线时，暂停的席位要 `--why` 才放行。旧键 `ownerRules` 与 `lanePolicy` 的 `costTier`、`ratings`、`ratedAgainst` 已退役：不生效，`wao registry validate` 提示可删。认证跳过 `dispatchHold` 车道；看板读额度两者都跳过：`hideOnDashboard` 车道照常可派，车道页无卡；历史页「按订阅」的 WAO token 小计不含它（同一订阅全藏时整行不列），「按车道」「按项目」照常算它。写错只作废那一处，`wao registry validate` 指出位置；写进 `laneOverrides` 整表报错。

### 车道画像的维护

画像在 `config/lane-traits.json`，只放硬事实（成本说明、额度池、高峰、上下文、注意事项）；旧文件里的 `ratings`、`ratedAgainst`、`scale`、`costTierScale` 已退役，读到每类只给一条可删观察；在役实测看 `npm run lane-stats`。Owner 口头给的选车道规矩当场写进 `routes`（顺序、加码车道或 `notes`）；被事实推翻时可改，动手前向 Owner 确认。

### 旧格式迁移

车道键还在 `agents` 里的旧注册表会被以 `registry_migration_required` 拒绝。先预览再加 `--apply` 运行 `scripts/migration/registry-lane-overrides.mjs`（升级时 `install.ps1` 自动执行）。新格式也报这个码时，见本页开头的表。

## 认证正文总落点（certification runbook）

认证操作正文都在 `docs/certification-runbook.md`（唯一权威；收录哪些见 `docs/ssot.md` §1.3），本页不重复。backend 能力对照表的权威投影是生成层 `docs/surface/certification.md`（`npm run gen:certification` 再生成，禁止手改）。

## 接入新模型 / 新运行时

见 `docs/certification-runbook.md` §接入新模型 / 新运行时（lane 内操作 vs Owner 决策）。

## 上游 harness 原语对照

见 `docs/certification-runbook.md` §上游 harness 原语对照（实测）（含基线日）。

## delta 认证规程

见 `docs/certification-runbook.md` §delta 认证规程。

## 认证检查结果五态与能力轴分层

见 `docs/certification-runbook.md` §认证检查结果五态与能力轴分层。

## deepseek 车道的目录权限前提

> **deepseek 车道的目录权限前提（deepseek lane prerequisites）**：DeepSeek Harness 缺省给命令套一层 Windows 沙箱（`workspace-write`），它要求工作目录**由当前用户拥有并且有完全控制**。只有"修改"权限的目录上（非系统盘的项目目录常见），沙箱内的命令在执行之前就以 `SetNamedSecurityInfoW failed (Win32 5): grantWrite(...)` 失败。车道表的默认接线已绕开它：`env` 带 `DSH_PERMISSION_MODE=danger-full-access`（取值只能是 `read-only` / `workspace-write` / `danger-full-access`，拼错即拒）。代价是少了 harness 的写入沙箱（命令可以写到工作目录之外）和审批请求；WAO 的工作树隔离与交付范围审计还在，但它们是事后检测，拦不住 shell 的副作用。
>
> 要保留沙箱，就在 `laneOverrides.<车道>` 写 `"env": {}`，再由操作者对每个项目目录执行 harness 自带的修复脚本。它会改权限：给目录链上缺权限的目录补上当前用户的完全控制项，并扫描项目目录的子树、**移除其中应用包（AppContainer）的显式允许项**（那些应用会失去对这些对象的访问）；文件内容与所有者不变，每处改动先备份并打印恢复命令。`pwsh -NoProfile -File "<npm 全局目录>\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\dsh-sandbox-windows-acl\assets\diagnose-windows-sandbox-acl\scripts\diagnose-windows-sandbox-acl.ps1" -Path "<项目目录>" -AllowRoot "<项目目录>" -Out "<存放恢复文件的目录>"`；不要用管理员身份运行。结果以末尾的 `nextAction` 为准：`verify_original_confined_operation` 才算修好，`stop` / `restore_pending_then_stop` 就停下按它打印的恢复命令处理。

## minimax 车道的一次性启用

minimax 车道驱动 MiniMax 官方 CLI「MiniMax Code」（npm 包 `@minimax-ai/code`）。MiniMax CLI 从车道数据目录认证，WAO 不把 key 传给它、也不写进数据目录——下面是一次性动作，**全部在同一个 PowerShell 窗口里做完**（`wao key set` 不改变当前窗口；`set-minimax-key` 只认当前窗口的变量，key 会写进 `MINIMAX_DATA_DIR` 那个目录）：

1. 用**以后派发时用的那个 node** 装包：`npm i -g @minimax-ai/code`（Node 22.19+ 或 24–26）。包里的原生模块按这个 node 的 ABI 编译——换一个 node 起 `cli.js` 会报 `NODE_MODULE_VERSION` 不匹配。
2. 在同一个窗口设好数据目录与区域（值与写进注册表覆盖的完全一致），并建目录：
   ```powershell
   $env:MINIMAX_DATA_DIR = "C:/Users/<you>/.wao/minimax-data"
   $env:MCODE_REGION = "cn"
   New-Item -ItemType Directory -Force $env:MINIMAX_DATA_DIR | Out-Null
   ```
3. 先把 key 存进**用户级**环境变量：`npm run cli -- wao key set MINIMAX_API_KEY`（输入不回显）。这一步对已经打开的窗口不生效，所以下一步是从用户级环境变量读 key，不是从当前窗口读。
4. 把 key 从用户级环境变量读进当前窗口（不回显），再用同一个 node 记进车道数据目录：
   ```powershell
   $env:MINIMAX_API_KEY = [Environment]::GetEnvironmentVariable('MINIMAX_API_KEY','User')
   & (Get-Command node).Source "$(npm root -g)\@minimax-ai\code\cli.js" provider set-minimax-key --api-key-env MINIMAX_API_KEY
   ```
   之后 WAO 只查 `MINIMAX_API_KEY` 有没有值（`wao doctor` 的 `key_*` 检查），不打印、不复制、不传给子进程，`config.yaml` 只由 `wao doctor` 读第 6 步那三项技能开关，其余内容不读出、不回显。派发在 npm 标准全局目录（Linux、macOS 看 PATH 上的 `mcode`）里找 `cli.js`；自定义了 npm 前缀时，在 `laneOverrides.minimax` 写 `prependArgs` = `["<cli.js 的绝对路径>"]`，否则就绪检查通过也可能派发失败。
5. 在 `laneOverrides.minimax` 写本机值（`env` 是整键替换）；派发时 PATH 上的 `node` 与第 1 步不是同一个版本时，再写 `binary` = 那个 node 的绝对路径：
   ```jsonc
   "minimax": {
     "env": { "MINIMAX_DATA_DIR": "C:/Users/<you>/.wao/minimax-data", "MCODE_REGION": "cn" },
     "binary": "C:/Program Files/nodejs/node.exe"
   }
   ```
6. 让 worker 不带你的个人技能：在数据目录的 `config.yaml` 里加下面几行，已有顶层 `skills:` 就并到它下面（只关 `~/.claude`、`~/.codex`、`~/.agents` 三处用户级技能，MiniMax 自带的与项目自己的保留；MiniMax Code 0.8.7 实测）：
   ```yaml
   skills:
     external:
       sources:
         user-cc: { enabled: false }
         user-codex: { enabled: false }
         user-agents: { enabled: false }
   ```
7. `npm run cli -- registry validate`，再看 `wao lanes minimax` 是否就绪。这里的就绪只看 PATH 上有没有 `mcode` 与 `MINIMAX_API_KEY` 在不在；数据目录由 onboarding 与 `wao doctor` 查。只存这个变量不会让 MiniMax 认证成功，key 要按第 4 步记进数据目录。

权限档位固定 `--permission smart`：工作目录外的写入被运行时自己的权限门拒绝（`full` 会放行树外写入，WAO 不用）。这不是 OS 级沙箱——交付运行时 WAO 仍按上报的写入与写入意图做事后越界判定。

## antigravity 车道的一次性启用

antigravity 车道（`carbon`/`neon`/`helium` 用 Gemini 额度，`sonnet-agy`/`opus-agy` 用 Claude 额度，两组互不共用，也不占 Claude 订阅或 codex 订阅的额度，看板与 `wao lanes` 各占一格）驱动官方 CLI `agy`（单个 exe）。Windows 上认证在系统凭据库里、与 Antigravity 桌面 App 共用登录：WAO 不读、也不传任何 API key，不需要设置凭据 env。worker 用 WAO 自己的主目录（`~/.wao/runtimes/antigravity-cli/home`），看不到你在 Antigravity 里装的 MCP 与插件。

1. 装官方 CLI（PowerShell）：`irm https://antigravity.google/cli/install.ps1 | iex`（也可先下载、读过再执行）；再用 Antigravity 桌面 App 或 `agy` 交互式登录一次（WAO 从不替你登录，也不读凭据）。没有系统钥匙串的 Linux（含 WSL）把登录存在主目录里，要在 worker 的主目录登录：`HOME=~/.wao/runtimes/antigravity-cli/home agy login`。
2. 要固定可执行文件时，在 `laneOverrides.<车道>` 写 `binary` = `agy.exe` 的绝对路径（安装器默认装在 `%LOCALAPPDATA%\agy\bin`；在 Claude 桌面这类 MSIX 打包应用里装，可能落进应用包、后台 runner 看不见——判读与做法见[排障](../troubleshooting.md) §3.2 判读二）；不写就用 PATH 上的 `agy`（官方安装器之后另需把安装目录加进 PATH）。
3. `npm run cli -- registry validate`，再看 `wao lanes <车道>` 是否就绪。WAO 的就绪检查只看 `agy` 在不在（缺省按 PATH 名探测；注册表写了绝对 `binary` 时派发直接用它），不运行它、不读凭据。

**git 与沙箱（Windows）**：命令跑在 AppContainer 里，只能读工作区与系统目录，**没有网络**（模型自带的网页搜索工具 `search_web` 不走 shell，不受影响，Lead 实测可用）。WAO 在派发前自动给主仓库的 git 公共目录与合格的依赖目录 `<仓库根>\node_modules` 授沙箱读权限（链接工作树时在工作区外，工作区真实路径须在仓库根内且依赖目录非链接/重解析点；只读私有克隆只授借用的对象库 `<公共目录>\objects`；只读文件、按真实路径反向核对，不信工作树自己的说法）；**授权失败**时转录里的事实附手动执行命令，照抄即可（命令太长没写进转录时，对上面说的那个目录跑 `icacls "<目录>" /grant "*S-1-15-2-1:(OI)(CI)RX"`），**核对不符**时只记事实、不授权、也不给手动命令（事实里写明对不上的是哪一项；不要手动补授）；两种情况都不阻止派发。曾见从 Antigravity 桌面应用的内置终端里起认证时，agy 的沙箱子进程以 0xC0000142 起不来（车道被认证成 draft-only）；认证与派发请从普通终端或别的宿主起。授权对象是全部 AppContainer 应用（`S-1-15-2-1`），一直保留，WAO 不撤回。确认这个 SID 的允许条目都是 WAO 加的，才用 `icacls "<当时授的目录，见转录>" /remove:g "*S-1-15-2-1"` 撤回（`/remove` 不带 `:g` 会连拒绝条目一起删）；之后 agy 车道在链接工作树里读不了主仓 git 与 `node_modules`，下一次派发还会重新授权。`.agents` 的钩子在沙箱外运行；WAO 每轮启动前和结束后都把工作区 `.agents` 与主仓库比对，不一致就拒绝启动或判本轮失败；交付里出现 `.agents` 改动时不要采纳（见[交付](delivery.md)「MCP `run_delivery_review`」）。

## kimi 车道的 worker serve

### 拉起 worker serve

kimi 车道指向独立 serve：

```powershell
pwsh -File scripts/kimi-serve.ps1 -KimiHome <主目录> -Port 58628 -WorkspaceDir <工作区>
```

- 主目录 = 车道的 `kimiHome`，缺省 `~/.kimi-code`。
- 工作区 = 稳定目录（例如 `<你的项目根>\.kimi-serve-worker-ws`）。不要用可删的临时目录。
- serve 的环境剔除与注入（密钥类、`WAO_*`、Lead 宿主的 `CLAUDE*`/`ANTHROPIC*`——一律不分大小写，且 WAO 拉起与手动脚本同一套规则——不进 serve 环境；`KIMI_CODE_HOME` 与 `WAO_IN_WORKER=1` 注入；机制见[架构](../02-architecture.md) §2.6）把 env 传给它的 MCP 子进程与工具 shell，因此 worker 自助派发被拒：席位内 run_dispatch 被拒且报 `Detected worker context: env-marker`；工具 shell 里 `WAO_IN_WORKER` 非空。
- Owner 人类用主 serve（默认端口 58627，不带 `WAO_IN_WORKER` 标记）。
- 车道写了 `serveWorkspaceDir` 时，派发在本机端点明确拒绝连接时会自动拉起（超时或端口上已有别的 HTTP 应答都不会）；没写就手动拉起。
- WAO 拉起的 serve（按需拉起与 `serve recycle` 重启）空闲一段时间后由看护进程优雅关停，下一次派发会重新拉起；派发的第一条 system 说明写着看护的 pid，`serve recycle` 的结果带 `idleWatch`。判定与边界见 `docs/02-architecture.md` §2.6。手动脚本拉起的 serve 没有看护，一直运行到有人关掉；要让 serve 常驻就用脚本拉起。

### KIMI_WEB_TOKEN

- 是什么、从哪来：`kimi web` serve 的持久 Bearer token，由上游 serve 签发，**持久化在 `<kimi 主目录>/server.token`**。文件内的值就是活体凭据（用它调 `/api/v1/meta` 得 200 可验证），跨启动与优雅 shutdown 均不变。headless 获取配方就是读这个文件：重定向或无 TTY 的启动**不打印** token，上游 `--help` 里的 "printed at startup" 只适用于交互式控制台启动。
- `rotate-token` 子命令生成新持久 token，旧 token **立即失效**。token 按主目录隔离（`KIMI_CODE_HOME` 分家后两家互不相通）；轮换影响同一主目录内的全部 serve，轮换前先想清楚。
- 怎么注入：Windows User 作用域（`npm run cli -- wao key set KIMI_WEB_TOKEN`）。WAO 派发链读 env 有 HKCU 回退，**不需要新开终端**；需要新终端（或用 `[Environment]::GetEnvironmentVariable(...,'User')` 读取）的只有直接读进程 env 的第三方工具。值不回显；registry 只声明名（`tokenEnv: "KIMI_WEB_TOKEN"`）。Git Bash 下的引号纪律见 `docs/certification-runbook.md` 代跑取证段。
- WAO 的边界：WAO 从 registry 的 `tokenEnv` 指定的环境变量读取 Bearer 凭据，不负责令牌发放。声明了 `kimiHome` 的车道不读它，直接读主目录的 `server.token`。

### 进程荚与维护命令

serve 为每个会话在创建时拉起 6-8 个助手进程（datasource/analyzer/officecli/mcp.json 条目）且**永不拆除**：没有空闲 GC，会话或工作区删除都不触发，上游也没有停荚端点。唯一的全量拆除原语是优雅 `POST /api/v1/shutdown`。治理分三层：

1. **终态会话卫生（自动）**：kimi-web run 以 completed 收口后，WAO 自动调 serve 的会话删除 API（门 = routing 缺席 + completed-only + 删前 busy 预探针；失败仅记事件，不影响 run 结果）。failed/aborted 的会话**故意保留**，作为迟到收取的取证源。已裁决交付的线系树被 `wao worktree reclaim` 实际删掉后，才尝试释放支持删除的上游会话（转录追加会话释放事件）。转录事件族：`run.upstream_session_deleted` / `_already_gone` / `_delete_skipped` / `_delete_failed`。这只治会话仓/events 文件堆积，**不拆进程**。

2. **手动维护命令**（`npm run cli -- serve …`，或全局 shim `wao serve …`）：

   ```powershell
   npm run cli -- serve status                    # 实例元数据/荚规模/会话计数
   npm run cli -- serve sweep                     # 清扫规划（默认 dry-run）
   npm run cli -- serve sweep --apply             # 删"worktree 已亡"的 WAO 认领会话
   npm run cli -- serve recycle --workspace-dir <工作区目录>
   ```

   - `sweep` 按 WAO 转录的 `session.created` 认领（扫全部项目桶），只删"worktree 已亡"（形状 + 干净 ENOENT + 父目录在场三条件）的会话；台账在 `.wao/runs/serve-maintenance/sweep-ledger.jsonl`。跨 serve 生效（kimi 会话仓实例间共享）：58627 上由 WAO 历史派发产生的会话同样会被认领。
   - `recycle` 双门（WAO 全项目桶无 active run + serve 会话集合 soak 比对全 idle）→ 优雅 shutdown 全量拆荚 → 按上面的配方重启（env 由命令组装，`WAO_IN_WORKER=1` 恒注入）→ 就绪验证 → 端口核对。`--workspace-dir` 缺省取目标车道声明的 `serveWorkspaceDir`，车道没声明才要求显式给出。重启的子进程被挤到别的端口（目标端口被占、kimi 改绑下一个端口）时会被请优雅退出，结果带 `displaced` 指明去向、`ready: false`、退出码非零。就绪后的新 serve 由上面的空闲看护接管。只动 kimi 车道 serveUrl 指向的 worker 实例；Owner 主 serve（58627）名下的存量荚由 Owner 自行重启解决。
   - recycle 关停或重启前要拿到这个端口的启动锁，拿到后复查实例 pid、活跃 run 与会话：锁被另一次拉起占着（`start_lock_held`）、锁不可用（`start_lock_unavailable`），或复查发现变了（`instance_changed`、`active_runs`、`busy_sessions` 等），都拒绝执行。
   - serve 已死（双面连接拒绝 × 两探 + 实例 pid 已死）时，recycle 跳过杀步直接重启（`revived: true`）；pid 活着但端口拒绝 = 可能正在启动，拒绝执行（`serve_not_listening_pid_alive`）。
   - exe 在一切副作用之前解析：显式 `--kimi-exe` 缺席即拒，缺省链 kimiHome/bin → PATH → `%USERPROFILE%\.kimi-code\bin`。重启失败或未就绪时退出码非零并附手动配方指路；shutdown 后 kimi 自清实例文件，重跑 recycle 会 `no_instance` 拒绝，须按配方手动拉起。
   - 时机：跑批间隙手动调用即可。忘了的后果是荚多攒几天（有界烦恼）；上游提供 idle 荚 GC 或 :delete 连带拆荚后，recycle 退役。

3. **会话隔离与树的回收**：readOnly 非复用 run 的强制隔离是 ephemeral 私有克隆——停止确认且没有新提交才删，否则留着（规则见架构 §4.3①）；已裁决交付的线系树由 `wao worktree reclaim` 回收（分支先进 bundle，见[维护](maintenance.md)）。删树时内容与 git 元数据先删掉，但**空目录壳**可能被泄漏荚的工具壳占住句柄（Windows EPERM）——`serve recycle` 杀荚后自动清扫（输出 `emptyWorktreeHusksSwept`）。sweep 探针含 busy/main_turn_active 双字段，apply 逐项复探。存量会话可走 v2 `sessions:archive` 批量归档：归档态转录仍可读、restore 可逆，台账 `.wao/runs/serve-maintenance/archive-ledger.jsonl`。

### 私有主目录（根治助手进程堆积）

助手进程是主目录里的插件与 `mcp.json` 拉起的。不装它们的私有主目录（`KIMI_CODE_HOME`）下，serve 不拉任何助手进程——这是根治办法。声明了它，WAO 每次派发前还会在这个 serve 上停用你的个人技能（写进私有主目录的 `config.toml`），worker 只带 kimi 自带的与项目自己的技能；停用失败不拦派发，worker 可能仍看得到你的个人技能，转录里留一句说明。没声明、或它就是你自己的 `~/.kimi-code` 时，WAO 不停用技能，免得改到你自己的 kimi 配置。

车道覆盖（`laneOverrides.kimi`、`laneOverrides.kimi-flash`）写 `"kimiHome": "<私有主目录绝对路径>"` 即指向它：

- token 取自 `<kimiHome>/server.token`（不读环境变量）。文件缺失或为空时，`lead_preflight` 报 `missing`、`wao lanes <车道>` 报 `key_only_missing`、`wao doctor` 报 FAIL。
- `serve status|sweep|recycle` 以它为缺省主目录。
- 换主目录要换端口（清扫按 `serveUrl` 分家）；旧主目录的会话不会跟过来。

私有主目录要先单独登录一次（带 `KIMI_CODE_HOME=<主目录>` 跑 `kimi login`，勿复制 credentials），并用上面的脚本拉起一次（生成 `server.token`）；Linux 上改跑 `KIMI_CODE_HOME=<主目录> kimi web --no-open --port 58628`，起来后按 Ctrl+C 关掉。此后按上文「拉起 worker serve」的条件由派发自动拉起，或手动拉起。

## 认证清单门禁（MCP 边界，默认关）

见 `docs/certification-runbook.md` §认证清单门禁（MCP 边界，默认关）（怎么开、怎么回退、成员资格与门禁只在 MCP 边界的理由）。
