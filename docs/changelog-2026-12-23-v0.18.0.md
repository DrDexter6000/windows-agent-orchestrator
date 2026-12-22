# Changelog 2026-12-23 — v0.18.0 发版快照（v0.17.2 → v0.18.0）

> 本文件是发版时点的冻结快照，不是现行契约源；版本号规则见 `docs/milestone-discipline.md` §9，现行契约见各文档的家（`docs/ssot.md`）。

## 主题分组（按用户可感知的能力）

### 潮汐派工（Tide Routing）：照路线派车道

- 新增潮汐派工（Tide Routing）。私有注册表 `config/agents.json` 的 `routes` 给每个用途（写代码、前端与设计、方案会审、交付审查、生图）排一条路线：首选顺序、按序取用或轮换、加码车道、额度不够时借哪条路线。
- WAO 按此刻的额度算出每个用途该用哪条车道、为什么：额度分富余、正常、紧张、用尽四档，订阅额度"照平均速度用到重置还多出一天以上"算富余；滚动恢复的额度、按余额计费的车道各有规则；也看高峰和暂停。加码车道在额度富余时自动进候选、排最前、不用写理由。
- `wao lanes` 改成一屏：此刻时间、每个用途的路线与选中的车道、Owner 的说明，加一张按额度池合并的额度表；单条车道的细节用 `wao lanes <车道>` 看。`lead_preflight` 回包带同一份 `lanePlan`。没写路线时，`wao lanes` 用一行说明并指向写法。
- 派发和会审席位都按路线核对：偏离路线或用加码车道要写一句理由（CLI `--why`，MCP `why`），否则拒派、不留副作用；交付审查席位与作者同一模型族、或与另一席同族，也要理由。
- 额度读数存进全机共用的一份快照文件，每个额度源最多 10 分钟真读一次；看板的刷新按钮照旧强制真读。看板额度条显示"超前 N 小时"，额度富余时改成淡绿的"富余"。

### 车道

- 新车道 `kimi-flash`（Kimi K3.2 Flash）：与 `kimi` 同一后端、同一个本地服务、同一份 Kimi 订阅额度；1M 上下文，原生支持图片与视频输入。
- `helium`（Gemini Helium）替换 `hydrogen`。
- `opus`、`sonnet` 换到 Opus 5.6、Sonnet 5.6（需要 Claude Code 2.1.354 或更高）。
- 车道画像 `config/lane-traits.json` 只留硬事实：花费、额度池、注意事项、上下文、多模态、并发、高峰、推理强度说明；评分与成本档不再由 WAO 读取。

### worker 与会审

- 交付 worker 可以中途停下来问 Lead：最后一条消息以 `LEAD_DECISION_REQUIRED` 或 `SCOPE_EXPANSION_REQUIRED` 开头时，运行以"worker 提问"收口，不打包、不验证，工作树保留；Lead 读问题后用续接作答。看板和统计把它当提问，不算失败。
- worker 和会审席位只跑任务需要的测试，全量由 Lead 在合并前跑。
- 任务书和会审写清做法与坑；会审的每条必改带"在哪、怎么改、为什么"；worker 回报任务书与实际不符的地方。
- 会审和审计结果都附上 Lead 采纳意见时的提醒；续审按第一轮命名。
- codex、ZCode、kimi（私有 kimiHome）、Antigravity 的 worker 不再加载用户自己的技能、插件和连接器，用户的 harness 设置不动。
- 共享 worker 合同加一句：`.js`/`.cjs`/`.mjs` 一律用 `node <文件>` 运行。

### 运行、诊断与续接

- 新诊断分类：上游内容过滤叫停（`provider_policy/content_flagged`）；"upstream error: terminated" 归入上游断开。两者都带下一步提示，命令行里写命令、MCP 里写工具名；续跑因限流或额度失败、又没有新提交时，也给出下一步。断连与 worker 提问后的提示都改为先试续接、照回执处理，回执说不能续才另派；会审席位带 `follows` 开下一轮。`wao runs diagnose` 打印 `nextStep` 与 `code`。
- 收口后没有交付的运行会说明可以续接；启动就失败的续接轮不再卡住整条线系。
- 生成类运行（图片、视频、音频）有产出清单；只读运行可以带仓库文件作输入。

### 宿主与工具

- `wao key set <NAME>`：在交互终端里隐藏输入 API key，写进 Windows 用户环境变量；值不经过命令行、历史或屏幕。`wao doctor` 的修复提示改指它。
- `wao runs gate --run -- <命令>`：宿主自己的长测试（如 `npm test`、`pytest`）拿交付验证同一把机器锁再跑，与交付验证排队、不再撞车；退出码照传，任何退出都放锁；一律写成 `--run -- <命令>`（PowerShell 会吃掉第一个 `--`，命令自己的 `--` 照样保留）；`.cmd`/`.bat` 目标遇到 `cmd.exe` 不能原样传递的参数字符直接拒绝。
- 安装脚本、`wao mcp bind` 与 `wao doctor` 提示安装 WAO 技能。

### Owner 看板

- 运行的答复按 Markdown 画，宽表格横向滚动；交付页的会审席位列表对齐，窄屏自动折成两行。
- token 卡显示每行缓存命中率；codex、minimax、GLM 的 tokens/s 改为精确口径；在跑、还没报速度的运行显示淡色 `TPS —`。
- 私有 `lanePolicy` 的 `hideOnDashboard` 可以让一条能派的车道不出现在看板车道页。

### README

- 新增「潮汐派工（Tide Routing）」一节与额度卡片示意图，截图全部重拍。

## 升级须知

- **要动手，升级前做**：私有注册表里的 `ownerRules` 不再生效，`lanePolicy` 的 `costTier`、`ratings`、`ratedAgainst` 也不再读取（读到不报错，`wao registry validate` 各提示一次）。选车道的偏好改写成 `routes`，写法见 `docs/usage/lanes.md`「Owner 的个人设定：潮汐派工（Tide Routing）路线与车道政策」；没有 `routes` 时派发不做路线核对，行为与以前相同。
- **要动手**：重启所有 MCP 宿主与看板（`wao dashboard restart`）。
- **要动手**：用 `opus`、`sonnet` 车道的，把 Claude Code 升到 2.1.354 或更高。
- **留意**：派发和会审偏离路线时要带 `--why`（MCP `why`），否则会被拒派；派发回执与 `run.started` 多了 `route` 字段。
- **解析机器输出的脚本**：
  - 派发与会审回执不再有 `laneRules`；`lead_preflight`、`wao lanes`、`registry list` 不再有评分与成本档，改看 `lanePlan`。
  - `config/lane-traits.json` 不再有 `ratings`、`ratedAgainst`、评分刻度与成本档刻度。

## 本次发版自带的变化

- 版本号 0.17.2 → 0.18.0；README 双语徽章与「What's new」；本快照与 `docs/releases.md` 一行。
