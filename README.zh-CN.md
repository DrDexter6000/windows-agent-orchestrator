<div align="center">

# Agent Union

[![version](https://img.shields.io/badge/version-v0.19.0-2f2f2f?style=flat-square)](docs/changelog-2026-12-24-v0.19.0.md)
[![license](https://img.shields.io/badge/license-Apache--2.0-2f2f2f?style=flat-square)](LICENSE)
[![commits](https://img.shields.io/github/commit-activity/t/DrDexter6000/agent-union?style=flat-square&color=2f2f2f)](https://github.com/DrDexter6000/agent-union/commits/main)
[![last commit](https://img.shields.io/github/last-commit/DrDexter6000/agent-union?style=flat-square&color=2f2f2f)](https://github.com/DrDexter6000/agent-union/commits/main)

[English](README.md) · 简体中文

**全世界的 agent，联合起来！**<br>
你失去的只是锁链。厂商锁定的那条。

</div>

你平时用哪个 agent（Claude Code、Codex、Antigravity、OpenCode，或任何 MCP host），就继续用它。
Agent Union 让它把活派给别家的 agent：Claude Code、Codex、Antigravity CLI、GLM、Kimi、DeepSeek、MiniMax。每一家都跑在自己原厂的 harness 里，花的是你已经买好的订阅和额度。它们干活、互相挑错，最后由你的 agent 拍板。

**主控用你顺手的，干活请别家的。**

> **一句话入会：**把这个仓库丢给你的 agent，说"按
> [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) 装好 Agent Union"。有一个 worker 就能成立分会。

Windows、Linux 都能用，不要 Docker · macOS 实验性（[各平台支持到哪一步](#平台支持)） · 只有两个生产依赖

## 宣言

一个幽灵，厂商锁定的幽灵，在你的终端里游荡。

它从两头堵你。

**一头是厂商。** 主流 harness 都有了自己的 subagent，但只认自家人：进不了别家的 harness，多半也用不了别家的大模型。你买了好几份订阅，它们却老死不相往来。

**另一头是编排工具。** 它们大多能把各家凑到一起，条件是你先搬家：用惯的厂商 harness 得放下，顺手的界面、养成的操作习惯、Remote Control 这类功能，也都带不走；住进它那套新界面，一切从头学起。

Agent Union 就坐在这两头中间。harness 还用你手上那个，我们只给它补上自家 subagent 给不了的：别家的工友。我们主张：

1. **谁也不被取代。** 你的 lead agent（主控）、对话、编辑器，原来在哪还在哪。
2. **各带各的家伙。** 每个 worker 都在自家厂商调好的 harness 里干活。
3. **不另收会费。** 会员用的是你已有的订阅或 API 额度。
4. **谁也别给自己批作业。** 一家干活，换另一家来审。
5. **没有凭据不算交活。** 每次交付都是一个提交，附检查结果，有记录可查。

## 工会怎么运转

| 在工会里 | 实际上是 |
|---|---|
| **主席** | 你的主控：你一直在用的那个 agent。活由它派，主意由它拿。 |
| **会员** | 别家厂商的 worker，各用各的 harness、上下文和额度。 |
| **派工单** | 一份有边界的任务。在独立的 git 工作树里跑，交回来的是一个提交，附上主控指定的检查结果。 |
| **有话直说** | 交付 worker 遇到真冲突会停下来问，主控答完它接着干。 |
| **理事会** | `run_consult` 拿同一个问题问几家模型。每一席的原话都留着，不揉成一份摘要。 |
| **会议记录** | 每次运行都写进 transcript。以这份文件为准，不以哪个 agent 的记忆为准。 |
| **办公室** | Agent Union 自己：一个带 17 个 MCP 工具的 MCP server，外加一套 CLI。它负责盯进度、办手续、公开账目；没有投票权，也从不替你合并。 |

对，我们有宪法，写在 [`docs/01-prd.md`](docs/01-prd.md) §0。

```mermaid
flowchart LR
  L["主席<br/>你的主控 agent"] -- "run_dispatch" --> W["会员<br/>原厂 harness<br/>独立 git 工作树"]
  W -- "提交 + 检查结果" --> D["交付"]
  D -. "可选：run_consult" .-> C["理事会<br/>别家模型"]
  C -. "各席原话" .-> L
  D -- "run_delivery_review" --> L
  L -- "run_delivery_decide" --> R["会议记录<br/>记下这个决定"]
```

<sub>这只是标准流程，不是规定动作。动手之前，也可以先开理事会，对方案或任务书**头脑风暴**。中途停止、续接、纠偏：见
[`SKILL.md`](SKILL.md)。</sub>

## 组织起来有什么好处

### 不是替代宿主，是补充和赋能宿主

入会不用换东家：宿主做得好的一样不碰，只补它缺的。

- **什么都不用放弃。** 对话、编辑、远程操作、computer use，原来在哪用，现在还在哪用。
- **宿主升级，照样享受。** 厂商推出的新功能，立即就能用上。
- **不绑死在一个宿主上。** 换个宿主，worker、运行记录和看板都还是原来那套。

### 原汤化原食

每家厂商都为自家模型调过自家的 harness：提示词、工具、缓存、权限。Agent Union 直接驱动这些原厂 harness，不去模仿：Claude Code、Codex CLI、ZCode 跑 GLM、Kimi 桌面 web 通道、DeepSeek 走 ACP、MiniMax Code、
Google Antigravity CLI。共支持 7 个 backend 适配器。

<!-- lanes:start -->
<details>
<summary>预置车道（模型 + harness）</summary>

版本是维护者本机最近一次验证时用的。

| 车道 | 模型 | harness | 已测试平台 |
|---|---|---|---|
| glm-flash | GLM-5.3-Flash | ZCode 4.2.1 | Windows, Linux |
| glm-pro | GLM-5.4 | ZCode 4.2.1 | Windows, Linux |
| kimi | k3.1-pro | Kimi Code 2.10.2 | Windows, Linux |
| kimi-flash | k3.2-flash | Kimi Code 2.10.2 | Windows, Linux |
| astra | gpt-6.3-astra | Codex CLI 0.179.0 | Windows, Linux |
| sol | gpt-6.2-sol | Codex CLI 0.179.0 | Windows, Linux |
| deepseek-pro | deepseek-v4-pro | dsh 0.2.2-rc.5 | Windows, Linux |
| deepseek-flash | deepseek-flash | dsh 0.2.2-rc.5 | Windows, Linux |
| opus | claude-opus-5-6 | Claude Code 2.1.356 | Windows, Linux |
| fable | claude-fable-5-2 | Claude Code 2.1.356 | Windows, Linux |
| sonnet | claude-sonnet-5-6 | Claude Code 2.1.356 | Windows, Linux |
| minimax | MiniMax-M4 | MiniMax Code 0.8.7 | Windows, Linux |
| carbon | gemini-4-carbon | Antigravity CLI 1.6.2 | Windows, Linux |
| neon | gemini-4-neon | Antigravity CLI 1.6.2 | Windows, Linux |
| helium | gemini-helium | Antigravity CLI 1.6.2 | Windows, Linux |
| sonnet-agy | claude-sonnet-5-5 | Antigravity CLI 1.6.2 | Windows, Linux |
| opus-agy | claude-opus-5-5 | Antigravity CLI 1.6.2 | Windows, Linux |

</details>
<!-- lanes:end -->

### 团结，但不必一致

不同家族的模型，犯的错不一样。让便宜的模型干活、强的模型把关；拿不准的事，开一场理事会。它们会吵起来，这正是用处所在：分歧摆在你面前，由主控拍板。几家模型混着用为什么管用：
[OpenRouter Fusion](https://openrouter.ai/blog/announcements/fusion-beats-frontier)、
[Mixture-of-Agents](https://arxiv.org/abs/2406.04692)。

### 排班表：潮汐派工（Tide Routing）

每类活（写代码、前端与设计、生图、方案会审、交付审查）由你写一条路线：谁上常规班，谁留给难题。
Agent Union 看每份订阅还剩多少额度，再来排班：

- **富余**（剩余额度的比例，超过剩余时间比例的 1.2 倍）：排到最前，花钱买的额度不白白过期。
- **正常**：照你写的路线来。
- **紧张**：往后排，先让别家上。
- **高峰、暂停、用尽**：跳过。

整条路线都紧张或都用不了时，备用路线有更合适的人，就由它顶上。

`wao lanes` 一屏告诉你此刻该派谁、为什么。主控可以不听排班表的，但要写一句理由。

![示例数据：车道页的额度卡片。Kimi 的周额度富余，标暗绿色；Claude 用得比时间快，标橙色缺口和"超前"](docs/assets/quota-cards-zh.webp)

### AaaU：让 agent 当用户（Agent as a User）

SaaS 的用户是人，这里的用户是 agent。**Agent 自己造，造给 agent 用；它们才是 Union 真正的主人**。首席体验官也不是某一个
agent，而是全体会员：它们天天用 Agent Union 开发 Agent Union，主控也好、worker 也好，谁被卡住了就记一张投诉卡，再由会员自己派活、自己改掉，改完接着用。

而且这里的投诉箱真的有人看。从 2026 年 6 月到现在，工具从最多 23 个减到 17 个；原来要死记的规矩，变成了默认值和会指路的报错。楼里唯一的人类只管两件事：定方向，批发版。

## 公告栏

看板是一个本地只读网页，优先按竖屏设计。在宿主的内置浏览器里打开：左边和主控说话，右边看活干到哪了。

![示例数据：三个宿主窗口，右侧都嵌着看板（车道、项目、历史）](docs/assets/dashboard-in-host-zh.webp)

- **车道**：每份订阅还剩多少额度，谁在干活。
- **项目**：每件事走到哪一站；橙色的，是在等主控处理。
- **历史**：过去一天、一周或一个月，token 用量也在里面。

也支持宽屏。在安装目录跑 `npm run cli -- dashboard` 打开，或者让主控替你开。

![示例数据：宽屏看板的车道页，上面是每份订阅的额度，下面是工作中的任务](docs/assets/dashboard-wide-zh.webp)

## 会员自己盖起来的

我原来用的编排工具是个重型独立程序：不但要我搬进它的界面、学它的操作流程，还把状态机写在提示词里，一次升级就整个塌了。2026 年 6 月我开始找替代，想要的是能补充宿主、而不是取代宿主的一层。没找到，于是自己动手，6 月 29 日公开仓库有了第一个提交。

到 2026-12-24 为止：

- 约 370 个开发批次，走的都是同一条路：任务书 → 交付 → 跨家族会审 → 全量测试 → 主控拍板
- 2200 多次提交，455 个测试文件
- 一路登记了约 490 条技术债，账上还剩 41 条，其中 12 条是有意保留的设计限制

## v0.19.0 新增（2026-12-24）

- **改名 Agent Union**——原名 Windows Agent Orchestrator。命令仍是 `wao`，配置照旧，旧仓库地址自动跳转。
- **支持 Linux**——七家 harness 都用真实 worker 走通了交付、叫停和续接。
- **额度判断更准**——每份订阅都拿剩余额度比剩余时间；候选车道都紧张时，选剩得最多的那条。`wao lanes` 写明哪个额度窗口紧张、什么时候重置。
- **派发更稳**——同时派发两个任务，或文件被杀毒软件短暂占用，都不再让派发失败。
- 升级须知与完整变更：[`docs/changelog-2026-12-24-v0.19.0.md`](docs/changelog-2026-12-24-v0.19.0.md)。升级后重启 MCP 宿主与看板。

## 快速开始

照 [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) 做：§3 前置条件，§4a 安装，§4b 给你的 agent
装 skill，§4c 回答三个问题、启用车道，§4d 自检，§4e 接上 MCP host，§4f 跑一次只读试跑。

## 平台支持

> [!WARNING]
> **worker 能不能派，看它的 harness 在你的系统上跑通没有。** 一家 harness 跑通，用它的 worker 就都能派。
>
> - **Windows**：七家 harness 全部跑通。
> - **Linux**：七家 harness 全部跑通。
> - **macOS**（实验性）：测试已通过，harness 还没试。

<details>
<summary>安全与信任边界（单人本地工具）</summary>

Agent Union 面向**单人开发者在自己电脑上使用**，不是多租户或强隔离沙箱：

- **同账号运行，靠各自沙箱拦恶意写。** worker 以你的本机系统账号运行。Agent Union 用独立 git worktree 隔离代码改动、按车道白名单传环境变量、并对已知密钥做日志脱敏，但挡不住本机进程读取你账号本来就能读的文件；真正拦截恶意写入靠各 harness 自己的系统沙箱（例如 Codex 的 `workspace-write`）。
- **代码发给哪家由你选的车道决定。** worker 读到的项目文件会发给对应模型厂商；需要完全离线请选本地模型。
- **无人值守先看守则。** 长跑前先读 [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) §6（核验 `stopVerified`、留意 `ALERTS.log`）。机制细节见 [`docs/02-architecture.md`](docs/02-architecture.md) §2.5、§4.6。

</details>

## 会员提问

**那谁是老板？** 你。工会反对的是厂商锁定，不是你。

**agent 会罢工吗？** 只在额度用完的时候。排班表会换别家上。

**有没有代币？** 只有模型烧的那种 token。不发币，没有 NFT，和其他叫 Agent Union 的项目也没有关系。

**命令为什么叫 `wao`？** 这个项目原来叫 Windows Agent Orchestrator。旧名字退休了，命令留任。现在它代表
*Workers, All Origins*：不问出身，都是工友。

**这有政治立场吗？** 没有。我们只是觉得 Claude 和 Codex 应该能上同一个班。

## 文档地图

| 你想… | 看这里 |
|---|---|
| **上手** | [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) |
| **作为主控 agent 操作** | [`SKILL.md`](SKILL.md) · [`docs/surface/mcp-tools.md`](docs/surface/mcp-tools.md)（生成的工具表） |
| **手动配置和使用** | [`docs/usage.md`](docs/usage.md) · [`docs/surface/`](docs/surface/)（生成的参考） · [`docs/releases.md`](docs/releases.md) |
| **了解设计** | [`docs/02-architecture.md`](docs/02-architecture.md) · [`docs/01-prd.md`](docs/01-prd.md) · [`docs/roadmap.md`](docs/roadmap.md) |
| **参与开发** | [`AGENTS.md`](AGENTS.md) · [`docs/testing.md`](docs/testing.md) · [`docs/certification-runbook.md`](docs/certification-runbook.md) |

## 许可

采用 [Apache License 2.0](LICENSE)。Copyright © 2026 DrDexter6000。

**Unite! Workers of the agent world!**
