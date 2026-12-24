---
read_when: 部署参考：Node 版本、可选 runtime 安装、凭据 env 判读、全局 `wao` 安装根、`config/default.json`；从零到可用的步骤在 AGENT_ONBOARDING.md
---
# 安装与配置

> [使用手册](../usage.md)

## 先看这里

下表的 `wao` 指 `npm link` 之后的全局命令；没 link 就在安装根下改用 `npm run cli -- <同样的参数>`。

| 要做的事 | 最常用的写法 | 细节在 |
|---|---|---|
| 第一次装 WAO | 按 `AGENT_ONBOARDING.md` §4a：clone、`npm ci`、可选 `npm link`（Windows 上也可用 `install.ps1` 一条命令）；本页只讲装好之后的约束 | 「安装本工具」 |
| 报 Node 版本不对 | WAO 支持 Node 22 与 Node 24（≥24.23.0）；npm 脚本经启动器自动选（先看 `WAO_NODE`，再找共享安装，最后才看 PATH） | 「Node 版本」 |
| 某条车道缺运行时 | 只装你要用的车道对应的运行时，不装也能用其它车道 | 「可选的 agent runtime（按需装，不装也能用其它 backend）」 |
| 车道报缺凭据 | deepseek-acp 车道从 `credentialEnv` 声明的环境变量读 key；kimi-web 车道配了 `kimiHome` 时只读该主目录下的 `server.token`，不回退到环境变量，而且启用前要先拉起 serve（见 `wao manual lanes`） | 「凭据 env（credentialEnv / tokenEnv 车道需要）」 |
| 启用车道、改全局默认 | `wao onboarding --agent <车道> --apply` 启用车道（步骤见 `AGENT_ONBOARDING.md` §4c；kimi 不能只靠它）；全局默认在 `config/default.json` | 「配置」 |
| 装完自检 | `wao doctor`（自检步骤见 `AGENT_ONBOARDING.md` §4d） | 「验证安装」 |

## 前置要求

| 依赖 | 版本 | 检查命令 |
|------|------|---------|
| Node.js | v22，或 v24 ≥24.23.0（其余版本被守卫拒绝） | `node --version` |
| git | 任意（worktree 隔离需要） | `git --version` |

### Node 版本

WAO 支持 Node 22 与 Node 24（≥24.23.0），`.nvmrc` 钉的默认是 22。进程式 backend 的"进程死即会话死"隔离依赖 Node 内置的 Windows Job Object：父进程退出，OS 杀掉整个子进程树。cli / background-runner 入口启动时拒绝其余版本（`help` / `version` 例外）。

- `npm test`、`npm run cli` 等 npm scripts 经 `scripts/wao-node.cjs` 启动器选 Node：先看 env `WAO_NODE`，再找共享安装 `%LOCALAPPDATA%\Programs\nodejs-v22\node.exe`、`nodejs-v24\node.exe`（只在 Windows），最后探测 PATH 上的 node 并经守卫判定。开发 WAO 时怎么跑测试见 `docs/testing.md`。

用任意版本管理器（nvm-windows、fnm）或直接装 LTS 都行，装法见这些工具自己的文档。

## 可选的 agent runtime（按需装，不装也能用其它 backend）

| runtime | 安装 | 用途 |
|---------|------|------|
| opencode | `npm install -g opencode-ai` | 作为 MCP Lead host；项目级配置见[接入宿主与绑定项目](host.md) |
| zcode（ZCode 桌面版） | 从 [ZCode 官网](https://zcode.z.ai) 下载安装并登录 | 进程式 backend：GLM 车道用桌面捆绑的 `zcode.cjs`，registry 怎么填见 `AGENT_ONBOARDING.md` §4c；也可作 MCP 宿主（[接入宿主与绑定项目](host.md)） |
| claude code | 见 [anthropic 官方](https://docs.anthropic.com/en/docs/claude-code) | 进程式 backend（需登录：`claude login`） |
| codex | `npm i -g @openai/codex` | 进程式 backend（需登录：`codex login`） |
| kimi code | 见 [kimi-cli 官方](https://platform.moonshot.cn/) | kimi-web 车道的宿主程序（要 2.6 或更新）：车道连它的 `kimi web` 本地服务（私有主目录先 `kimi login` 一次，再用 `scripts/kimi-serve.ps1`（Windows；Linux 的命令见[车道](lanes.md)）拉起一次，首次拉起生成 `server.token`；脚本参数与 serve 何时自动拉起见[车道](lanes.md)）；也可作 MCP 宿主（[接入宿主与绑定项目](host.md)） |
| DeepSeek Harness（ACP 面） | `dsh` CLI ≥ 0.1.5-rc（见 [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)） | `deepseek-acp` backend：`dsh --profile acp` + 操作员安装的 containment 覆盖层 + `DEEPSEEK_API_KEY`；WAO 只 detect / invoke / report。安装步骤与限制见 `docs/certification-runbook.md`「DSH 通道适用限制与能力交叉警告」 |
| MiniMax Code（`mcode`） | `npm i -g @minimax-ai/code`（用以后派发时的同一个 node 装） | `minimax-code` backend：WAO 用 node 起包内 `cli.js exec`，不走 `mcode.cmd`。一次性启用见[车道](lanes.md)「minimax 车道的一次性启用」 |
| Google Antigravity CLI（`agy`） | 官方安装器 `https://antigravity.google/cli/install.ps1`（PowerShell 里 `irm` 取回后执行），再用 App 或 `agy` 登录一次 | `antigravity-cli` backend：官方 CLI 的单个 exe（认证与 Antigravity 桌面 App 共用登录，不需要也不接受 API key env）。一次性启用见[车道](lanes.md)「antigravity 车道的一次性启用」 |


你不需要全装，装一个就能用。不同 agent 可以用不同 backend。

claude-code 车道（native OAuth）的 worker 用临时隔离配置目录：用户 `~/.claude` 的技能/插件/设置不可见（设计行为，含 `--add-dir` 逃生门）。见 `docs/troubleshooting.md` §7.12。

### 凭据 env（credentialEnv / tokenEnv 车道需要）

deepseek-acp 车道从 `credentialEnv` 声明的 env 读 key（`DEEPSEEK_API_KEY`）。minimax 车道的 `credentialEnv` 声明 `MINIMAX_API_KEY`，WAO 只查这个名字在不在（值由 `mcode provider set-minimax-key` 存进车道数据目录，见[车道](lanes.md)「minimax 车道的一次性启用」）。kimi-web 车道配了 `kimiHome` 时只读该主目录的 `server.token`、不回退 env；没配才按 `tokenEnv` 读 env（`KIMI_WEB_TOKEN`；见 `wao manual lanes "KIMI_WEB_TOKEN"`）。key 的验证与排错见 `docs/troubleshooting.md` §1.1/§1.5。`npm run cli -- wao doctor` 按 registry 里 worker 声明的 env 名查 key：进程 env 命中为 OK；仅在 Windows User 作用域命中为 INFO（派发时由凭据桥从 User 作用域注入，不必为 WAO 重启终端）；都没有为 FAIL（附修复提示：Windows 上用户在自己的终端跑 `npm run cli -- wao key set <名字>`，输入不回显；Linux、macOS 在 shell 启动文件里设）。各车道该设哪个 env 名见 `AGENT_ONBOARDING.md` §4c 的认证选择表。

## 安装本工具

clone、`npm ci`、可选 `npm link` 的操作步骤（含 `install.ps1` 一条命令形态）见 `AGENT_ONBOARDING.md` §4a，本页不重复。本页保留全局 `wao` 的安装根解析：

经全局 `wao` 命令调用时，`config/default.json`、run 目录（`runs/`）与 agent registry（`config/`）从受信安装根（`npm link` 链接的这份 checkout）解析，而非当前目录。安装根由 `bin/wao.js` 自身位置（`import.meta.url`）派生，作为子进程 env（`WAO_INSTALL_ROOT`）传给 CLI 子进程：不经 argv、不拼 shell 字符串，并覆盖调用方任何同名值。因此 `--cwd` 只决定命令作用于哪个 Git 项目（run 族的派发目标、观察与过滤面），不改变这三样的解析位置；显式 `--run-dir` / `--registry` 覆盖照原样使用、不被重定位；`npm run cli -- ...`（不带该 env）保持从当前目录解析。

## 配置

1. worker registry（`config/agents.json`）的配置步骤——用 `wao onboarding --agent <车道> --apply` 在本机启用一条你能认证的车道——见 `AGENT_ONBOARDING.md` §4c。派发选择怎么用认证结果，见 `docs/certification-runbook.md` §认证结果用于派发选择的边界。
2. （可选）编辑 `config/default.json` 覆盖全局默认值（键集、语义与缺省值见 `docs/02-architecture.md` §8；`waitTimeout` 设值须在 1000..600000）。
3. 运行、交付验证与全量期间 WAO 会申请让电脑保持唤醒，Windows 上并按你的屏保设置代启屏保（Linux、macOS 只防闲置休眠；细节见 `docs/02-architecture.md`）；不要就设 `WAO_KEEP_AWAKE=0`。

## 验证安装

registry list / validate 与 `wao doctor` 的自检步骤见 `AGENT_ONBOARDING.md` §4d；各命令的作用见 `npm run cli -- --help`（生成副本：docs/surface/cli.md）。

车道怎么配置与维护见[车道配置与维护](lanes.md)。smoke、runtime certification（`npm run reliability`）与 drill 转录维护命令见 `docs/certification-runbook.md` §认证与转录维护命令。
