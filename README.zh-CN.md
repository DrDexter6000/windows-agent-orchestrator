# Windows Agent Orchestrator (WAO)

[![version](https://img.shields.io/badge/version-v0.15.2-2f2f2f?style=flat-square)](docs/changelog-2026-12-06-v0.15.2.md)
[![license](https://img.shields.io/badge/license-Apache--2.0-2f2f2f?style=flat-square)](LICENSE)

[English](README.md) · 简体中文

**主控用你顺手的，干活请别家的。**

你平时用哪个 agent 当主控（Claude Code、Codex、Claude Desktop、OpenCode，或任何 MCP host），
就继续用它。WAO 让它在你自己的 Windows 电脑上，把活派给 Claude Code、Codex、GLM、Kimi、
DeepSeek 这些 worker。每个 worker 跑在自家原厂的 harness 里，花的是你已经买好的订阅和额度。
主控始终是你的 agent；WAO 只管派活、记账，到此为止。

> **从这里开始：**把这个仓库丢给你的 agent，说一句"按
> [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) 装好 WAO"。有一个 worker 就能起步。

Windows 原生，不要 Docker 也不要 WSL · 只有两个生产依赖 · 五个月 1,600+ 个提交、20 个版本，
一直用它开发它自己

## 为什么用 WAO

### 原汤化原食

每家厂商都为自家模型调过自家的 harness：提示词、工具、缓存、权限。WAO 直接驱动这些原厂
harness，不重写任何一家的协议：Claude Code、Codex CLI、ZCode 跑 GLM、Kimi 桌面 web 通道、
DeepSeek 走 ACP。token 记在 worker 自己的订阅或 API 额度上，不在主控的上下文里烧钱。
共支持 5 个 backend 适配器，预置 10 条车道。

### 三个臭皮匠，随叫随到

不同家族的模型，犯的错不一样。让便宜的模型干活、强的模型把关；拿不准的事用 `run_consult`
同时问几家。每一席的原话都留档，不揉成一份摘要，最后由你的主控拍板。谁擅长什么，
`wao lanes` 一屏看完：写代码、抓 bug、做调研分项打星（实测的带样本量），还有成本档、共用额度池
和高峰时段。会审为什么管用，外面也有证据：
[OpenRouter Fusion](https://openrouter.ai/blog/announcements/fusion-beats-frontier)、
[Mixture-of-Agents](https://arxiv.org/abs/2406.04692)。

### 不用再学一个新软件

WAO 没有聊天窗口，也不是 IDE。它就是一个带 17 个 MCP 工具的 MCP server，外加一套 CLI。
界面、远程操作和你用惯的一切，都留在你本来的宿主里。WAO 只多给你一样东西：一个本地只读看板，
看跨项目的运行、需要你拿主意的事和 worker 正在做什么。

### 交活带凭据

交付任务在独立的 git 工作树里跑，交回来的是一个提交，附上主控指定的检查结果。合不合并由你定，
WAO 从不替你合。每次运行都写进 transcript，以这份文件为准，不以哪个 agent 的记忆为准。
WAO 负责盯、打包、呈现，不监督、不验收、不做决定；这条边界只在
[`docs/01-prd.md`](docs/01-prd.md) §0 写一处。

## 一次交付怎么走

1. 主控看一眼有哪些 worker 和车道（`lead_preflight`），派出一份有边界的任务（`run_dispatch`）。
2. worker 在自己的工作树里干活，主控等着、看着（`run_await_result`、`run_activity`）。
3. 主控读交付和检查结果（`run_delivery`、`run_delivery_review`），想要的话先开一场会审。
4. 主控采纳或退回（`run_delivery_decide`），WAO 记下这个决定。

非交付任务、中途停止、续接、纠偏：见 [`SKILL.md`](SKILL.md)。

## 用出来的，不是想出来的

作者原本依赖的编排工具把状态机写在提示词里，一次升级就整个塌了，WAO 由此而来。
2026 年 6 月中旬开始调研，6 月 29 日公开仓库的第一个提交。到 v0.15.2 为止：

- 约 230 个开发批次，每批都是任务书 → worker 交付 → 跨家族会审 → Windows 上跑全量测试 →
  主控拍板，全部用 WAO 自己派发
- 400 多个测试文件；代码落地前都在 Windows 上跑一遍全量
- 一路登记了 400 多条技术债：约 330 条已还清，约 80 条还开着

## v0.15.2 新增（2026-12-06）

- **按需看额度**——`wao lanes --quota` 显示 codex 车道剩多少额度、什么时候重置。
- **Node 24**——Node 22 和 Node 24（≥24.23.0）都支持。
- **认证更严**——评 `certified` 要求每项必需检查都通过，而且能力证据对得上。
- 完整变更：[`docs/changelog-2026-12-06-v0.15.2.md`](docs/changelog-2026-12-06-v0.15.2.md)。

## 快速开始

照 [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) 做：§3 前置条件，§4a 装 WAO，§4b 给你的 agent
装 skill，§4c 启用一条车道，§4d 自检，§4e 接上 MCP host，§4f 跑一次只读试跑。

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
