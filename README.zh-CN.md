# Windows Agent Orchestrator (WAO)

[![version](https://img.shields.io/badge/version-v0.18.0-2f2f2f?style=flat-square)](docs/changelog-2026-12-23-v0.18.0.md)
[![license](https://img.shields.io/badge/license-Apache--2.0-2f2f2f?style=flat-square)](LICENSE)
[![commits](https://img.shields.io/github/commit-activity/t/DrDexter6000/windows-agent-orchestrator?style=flat-square&color=2f2f2f)](https://github.com/DrDexter6000/windows-agent-orchestrator/commits/main)
[![last commit](https://img.shields.io/github/last-commit/DrDexter6000/windows-agent-orchestrator?style=flat-square&color=2f2f2f)](https://github.com/DrDexter6000/windows-agent-orchestrator/commits/main)

[English](README.md) · 简体中文

**主控用你顺手的，干活请别家的。**

你平时用哪个 agent 当主控（Claude Code、Codex、Antigravity、OpenCode，或任何 MCP host），
就继续用它。WAO 让它在你自己的 Windows 电脑上，把活派给 Claude Code、Codex、Antigravity CLI、GLM、Kimi、
DeepSeek 这些 worker。每个 worker 跑在自家原厂的 harness 里，花的是你已经买好的订阅和额度。
**让你最熟悉的主控 agent 继续服务你，WAO 负责服务好你的主控。**

> **从这里开始：**把这个仓库丢给你的 agent，说一句"按
> [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) 装好 WAO"。有一个 worker 就能起步。

Windows 原生，不要 Docker 也不要 WSL · 只有两个生产依赖

## 为什么用 WAO

### 不是替代宿主，是补充和赋能宿主

宿主，就是你的主控 agent 所在的那个软件。我看过的编排工具，大多想自己当这个宿主：一个独立的重型
程序，要你整个搬过去。搬过去，就得放下用惯的软件；原来的宿主每出一个新功能，还得等新软件跟上。

WAO 反过来：宿主做得好的，一样不碰；只补它缺的：别家的 worker、每次交付都有独立的工作树、
查得到的记录、跨项目的进度。这样一来：

- **什么都不用放弃。** 对话、编辑、远程操作、computer use，原来在哪用，现在还在哪用。
- **不用再学一个新软件。** 派活，跟主控说一声；看进度，[看板](#看板嵌在你的宿主里)就嵌在对话旁边。
- **宿主升级，照样享受。** 厂商推出的新功能立即就可以用上，不用等 WAO 重造一遍。
- **不绑死在一个宿主上。** 换个宿主，worker、运行记录和看板都还是原来那套。

WAO 自己很小：一个带 17 个 MCP 工具的 MCP server，外加一套 CLI。

### AaaU：让 agent 当用户（Agent as a User）

SaaS 的用户是人，WAO 的用户是你的主控 agent。所以首席体验官的位子，我给了 agent：它天天用
WAO 开发 WAO，哪里别扭就写投诉单，再用 WAO 派活改掉，改完接着用。

从 2026 年 6 月到现在，它一直边用边进化：工具从最多 23 个减到 17 个；原来要它死记的规矩，变成了默认值和会指路的报错。
它踩过的坑，你的 agent 不用再踩一遍。方向和发版始终由人定。

### 原汤化原食

每家厂商都为自家模型调过自家的 harness：提示词、工具、缓存、权限。WAO 直接驱动这些原厂
harness，不重写任何一家的协议：Claude Code、Codex CLI、ZCode 跑 GLM、Kimi 桌面 web 通道、
DeepSeek 走 ACP、MiniMax Code、Google Antigravity CLI。worker 花自己的订阅或 API 额度，
用自己的上下文，不占主控的。共支持 7 个 backend 适配器。

<!-- lanes:start -->
<details>
<summary>预置车道（模型 + harness）</summary>

版本是维护者本机最近一次验证时用的。

| 车道 | 模型 | harness |
|---|---|---|
| glm-flash | GLM-5.3-Flash | ZCode 4.2.1 |
| glm-pro | GLM-5.4 | ZCode 4.2.1 |
| kimi | k3.1-pro | Kimi Code 2.10.2 |
| kimi-flash | k3.2-flash | Kimi Code 2.10.2 |
| astra | gpt-6.3-astra | Codex CLI 0.179.0 |
| sol | gpt-6.2-sol | Codex CLI 0.179.0 |
| deepseek-pro | deepseek-v4-pro | dsh 0.2.2-rc.5 |
| deepseek-flash | deepseek-flash | dsh 0.2.2-rc.5 |
| opus | claude-opus-5-6 | Claude Code 2.1.356 |
| fable | claude-fable-5-2 | Claude Code 2.1.356 |
| sonnet | claude-sonnet-5-6 | Claude Code 2.1.356 |
| minimax | MiniMax-M4 | MiniMax Code 0.8.7 |
| carbon | gemini-4-carbon | Antigravity CLI 1.6.2 |
| neon | gemini-4-neon | Antigravity CLI 1.6.2 |
| helium | gemini-helium | Antigravity CLI 1.6.2 |
| sonnet-agy | claude-sonnet-5-5 | Antigravity CLI 1.6.2 |
| opus-agy | claude-opus-5-5 | Antigravity CLI 1.6.2 |

</details>
<!-- lanes:end -->

### 三个臭皮匠，随叫随到

不同家族的模型，犯的错不一样。让便宜的模型干活、强的模型把关；拿不准的事用 `run_consult`
同时问几家。每一席的原话都留档，不揉成一份摘要，最后由你的主控拍板。该派谁，
`wao lanes` 一屏告诉你：按你写好的路线，结合剩余额度、共用额度池和高峰时段，算出每类活此刻该派
哪条车道；偏离路线要写一句理由。几家模型混着用为什么管用：
[OpenRouter Fusion](https://openrouter.ai/blog/announcements/fusion-beats-frontier)、
[Mixture-of-Agents](https://arxiv.org/abs/2406.04692)。

![示例数据：车道页的额度卡片。Kimi 的周额度富余，标暗绿色；Claude 用得比时间快，标橙色缺口和"超前"](docs/assets/quota-cards-zh.webp)

<sub>（这里只是示意，看板的详细介绍见后面的「看板：嵌在你的宿主里」。）</sub>

### 潮汐派工（Tide Routing）：额度涨潮多派，退潮少派

每类活（写代码、前端与设计、生图、方案会审、交付审查）各有一条你写好的路线：一个常设的轮换池，
加一个留给难题的加码池。WAO 看每家订阅最近读到的额度（`wao lanes` 与看板读的），按潮位排先后：

- **富余**（照平均速度用到重置，还会多出至少一天的量）：排到最前；加码池里富余的车道也自动进轮换，
  订阅额度不白白过期。
- **正常**：按路线写的方式取：固定取第一条能用的，或依次轮换。
- **紧张**：往后排，先让别家干。
- **高峰、暂停、用尽**：跳过；整条路线都用不了，就按你写的备用路线算。

```mermaid
flowchart LR
  T["一件活"] --> R["这类活的路线<br/>轮换池 + 加码池"]
  R --> Q{"此刻潮位"}
  Q -- "富余" --> F["排最前<br/>加码池富余的也进来"]
  Q -- "正常" --> N["按路线取用"]
  Q -- "紧张" --> S["往后排"]
  Q -- "高峰/暂停/用尽" --> X["跳过<br/>都不行走备用路线"]
  F & N & S --> P["wao lanes<br/>该派谁 + 理由"]
  P --> L["主控派活<br/>偏离写理由"]
```

### 交活带凭据

交付任务在独立的 git 工作树里跑，交回来的是一个提交，附上主控指定的检查结果。合不合并由你或你的
主控 agent 定，WAO 从不替你合。每次运行都写进 transcript，以这份文件为准，不以哪个 agent 的记忆为准。
WAO 负责盯、打包、呈现，不监督、不验收、不做决定。这是 WAO 的宪法性原则，写在
[`docs/01-prd.md`](docs/01-prd.md) §0。

## 一次交付怎么走

1. 主控看一眼有哪些 worker 和车道（`lead_preflight`），派出一份有边界的任务（`run_dispatch`）。
2. worker 在自己的工作树里干活，主控等着、看着（`run_await_result`、`run_activity`）。
3. 主控读交付和检查结果（`run_delivery`、`run_delivery_review`），想要的话先开一场会审。
4. 主控采纳或退回（`run_delivery_decide`），WAO 记下这个决定。

```mermaid
flowchart LR
  L["你的主控 agent"] -- "run_dispatch" --> W["worker<br/>原厂 harness<br/>独立 git 工作树"]
  W -- "提交 + 检查结果" --> D["交付"]
  D -. "可选：run_consult" .-> C["会审<br/>别家模型"]
  C -. "各席原话" .-> L
  D -- "run_delivery_review" --> L
  L -- "run_delivery_decide" --> R["决定记进 transcript"]
```

<sub>\* 这只是标准流程，不是规定动作，主控可以按任务自由发挥。会审也不只用在交付之后：动手之前，方案和任务书同样可以先请别家模型来一起**头脑风暴**。</sub>

非交付任务、中途停止、续接、纠偏：见 [`SKILL.md`](SKILL.md)。

## 看板：嵌在你的宿主里

看板是一个本地只读网页，优先按竖屏设计。在宿主的内置浏览器里打开，它就是一块天然的侧边面板：
左边和主控说话，右边看活干到哪了。换一个宿主，还是同一块看板。

![示例数据：三个宿主窗口，右侧都嵌着 WAO 看板（车道、项目、历史）](docs/assets/dashboard-in-host-zh.webp)

首页是车道：每份订阅还剩多少额度、哪条车道在干活，一眼看全。额度条上的竖线是离重置还剩的时间，
额度比它短，就是用得快了；照平均速度用到重置还剩一天以上的，标暗绿色的“富余”。项目页每个项目一行，点开就是每件事走到哪一站；橙色的，是在等主控处理。
历史页汇总过去一天、一周或一个月，token 用量也在里面。

也支持宽屏。点开任何一件任务，都能看到它的任务书、动态和交付。在 WAO 目录跑 `npm run cli -- dashboard` 打开，或者让主控替你开。

![示例数据：宽屏看板的车道页，上面是每份订阅的额度，下面是工作中的任务](docs/assets/dashboard-wide-zh.webp)

## 用出来的，不是想出来的

我原来用的编排工具，就是一个自带完整 UI、远程控制等功能的重型独立程序；它还把状态机写在提示词里，
一次升级就整个塌了。2026 年 6 月中旬我开始找替代，看到的大多也是这一类，想取代我用得最顺手的宿主；
我要的，是能补充、赋能宿主的一层。没找到，于是自己动手，6 月 29 日公开仓库有了第一个提交。

到 2026-12-23 为止：

- 约 360 个开发批次，走的都是同一条路：任务书 → 交付 → 跨家族会审 → Windows 上跑全量测试 → 主控拍板
- 2100 多次提交，450 个测试文件
- 一路登记了约 480 条技术债，账上还剩 35 条，其中 13 条是有意保留的设计限制

## v0.18.0 新增（2026-12-23）

- **潮汐派工（Tide Routing）**——选车道改成照你写的路线派：WAO 按此刻的额度算出每类活该派谁、为什么，`wao lanes` 一屏看完；派发和会审偏离路线要写一句理由。
- **worker 能停下来问你**——交付 worker 遇到真冲突时停下提问，主控读问题后续接作答，看板和统计把它当提问、不算失败。
- **新车道 `kimi-flash`**（Kimi K3.2 Flash，原生看图看视频）；`opus`、`sonnet` 换到 5.6；`helium` 替换 `hydrogen`。
- **`wao key set`** 隐藏输入设 API key；**`wao runs gate --run -- <命令>`** 让宿主自己的长测试和交付验证排队、不撞车。
- 升级须知与完整变更：[`docs/changelog-2026-12-23-v0.18.0.md`](docs/changelog-2026-12-23-v0.18.0.md)。旧的派活规矩（`ownerRules`、评分、成本档）不再生效，升级前先读。

## 快速开始

照 [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) 做：§3 前置条件，§4a 装 WAO，§4b 给你的 agent
装 skill，§4c 回答四个问题、启用车道，§4d 自检，§4e 接上 MCP host，§4f 跑一次只读试跑。

## 文档地图

| 你想… | 看这里 |
|---|---|
| **上手** | [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) |
| **作为主控 agent 操作 WAO** | [`SKILL.md`](SKILL.md) · [`docs/surface/mcp-tools.md`](docs/surface/mcp-tools.md)（生成的工具表） |
| **手动配置和使用** | [`docs/usage.md`](docs/usage.md) · [`docs/surface/`](docs/surface/)（生成的参考） · [`docs/releases.md`](docs/releases.md) |
| **了解设计** | [`docs/02-architecture.md`](docs/02-architecture.md) · [`docs/01-prd.md`](docs/01-prd.md) · [`docs/roadmap.md`](docs/roadmap.md) |
| **参与开发** | [`AGENTS.md`](AGENTS.md) · [`docs/testing.md`](docs/testing.md) · [`docs/certification-runbook.md`](docs/certification-runbook.md) |

## 许可

采用 [Apache License 2.0](LICENSE)。Copyright © 2026 DrDexter6000。
