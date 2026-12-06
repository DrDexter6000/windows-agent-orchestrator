# Windows Agent Orchestrator (WAO)

[![version](https://img.shields.io/badge/version-v0.15.2-2f2f2f?style=flat-square)](docs/changelog-2026-12-06-v0.15.2.md)
[![license](https://img.shields.io/badge/license-Apache--2.0-2f2f2f?style=flat-square)](LICENSE)

[English](README.md) · 简体中文

**旗舰智力，平价劳力，常设会审。**

> 本文件是 [`README.md`](README.md) 的中文镜像（内容同步维护，事实以英文版与各权威文档为准）。

让你已有的 coding agent 订阅真正干活。WAO 让一个 Lead agent——或任意 MCP host 里的你——把
Claude Code、Codex、Kimi、GLM（ZCode）、DeepSeek 作为 worker 派发到真实仓库上干活。
token 账单落在 worker 自己的 provider 配额上，每次运行都落成可审计的 transcript，
控制面永远不替你做决策：WAO 是辅助执行控制面，不是门禁，也不是第二个语义总管。
权威边界只在 [`docs/01-prd.md`](docs/01-prd.md) §0 写一处。

**初次接触 WAO？** 从 [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) 开始。一个 worker 就能起步，
不需要装齐所有 runtime 或备齐每家 provider 的凭证。

## 怎么运作

Lead agent（Claude Desktop、Codex CLI、OpenCode 或任何 MCP host）以 stdio MCP server 方式驱动
WAO；每个 MCP 工具都有对应的 CLI 命令（`wao …`），两边调用同一个 application service。

1. **开工预检**——`lead_preflight` 给出目标仓库可用的 worker、车道与最近的运行。
2. **派发**——`run_dispatch` 把一份有界任务派给一条车道。worker 在自己隔离的工作树里、
   用自己的 provider 配额干活；它只看到任务和角色，看不到 Lead 的编排上下文。
3. **观察**——每个事件都落进该运行的 transcript，它是唯一事实来源；
   `run_await_result` 与 `run_activity` 给 Lead 有界的视图。
4. **交付**——WAO 把 worker 的改动打包成提交，并跑 Lead 指定的验证命令；
   `run_delivery_review` 给出有界、脱敏的审查视图，永远不是裸 diff。
5. **会审**——`run_consult`（即 **Agent Union**）向几个跨族系席位问同一个问题，把各席完整原话并列呈现；
   意见留痕，绝不自动合成。
6. **裁定**——Lead 采纳或拒绝；WAO 只记录决定，从不替 Lead 做决定。

WAO 暴露 **17 个 MCP 工具**；工具表由代码生成在
[`docs/surface/mcp-tools.md`](docs/surface/mcp-tools.md)，Lead 的操作纪律见 [`SKILL.md`](SKILL.md)。
给人类 Owner 的 `wao dashboard` 打开本地只读网页：跨项目的运行、待你关注的事项和 worker 实时活动，
不把这些灌进 Lead 的上下文。

## 车道

车道是一份具名的 worker 配置（runtime、模型、effort、默认接线），来自
[`config/lanes.json`](config/lanes.json)；每台机器启用自己有凭证的那几条。
`wao lanes` 一屏列出：按活计分的实测星级与样本量、Owner 给的相对成本档、共用额度池、高峰时段与
Owner 的车道规则；加 `--evidence` 看出处，加 `--quota` 读 codex 车道的额度余量。
选哪条车道由 Lead 决定，WAO 只陈列事实。

认证（`npm run reliability`）记录每条车道实测的可靠性。默认只是 advisory 证据，不是派发门禁；
Owner 可在 MCP 边界打开门禁，只派已认证车道。规程见 [`docs/certification-runbook.md`](docs/certification-runbook.md)。

## 为什么选 WAO

- **账单路由**——worker 花的是各自 provider 的配额，Lead 的上下文保持小而便宜。
- **原厂 harness**——WAO 直接驱动各厂商自己的 CLI，不做协议重实现：ZCode 驱动 GLM、
  Kimi 桌面 web 通道、Codex CLI、DeepSeek over ACP。参考机队的全部 10 个席位都运行在
  原厂 harness 上；共支持 5 个 backend 适配器——逐轴事实见生成的
  [能力矩阵](docs/surface/certification.md)。
- **让贵的脑子管判断，便宜的算力管干活**——把最强的模型放在顾问与审计席（方案评审、
  交付把关），批量执行交给高性价比 worker。
- **三个臭皮匠，顶个诸葛亮——还比诸葛亮便宜。** 不同族系犯不同的错，跨族系会审互相补盲。
  这一思路有独立佐证——OpenRouter 的 Fusion 议会[报告称](https://openrouter.ai/blog/announcements/fusion-beats-frontier)
  更便宜的模型组合在基准上超过前沿旗舰，Mixture-of-Agents 论文
  （[arXiv:2406.04692](https://arxiv.org/abs/2406.04692)）以纯开源模型在 AlpacaEval 2.0 上超过
  GPT-4 Omni。效果因任务与配置而异。
- **Windows 原生，体积极小**——纯 Node ESM，Node 22 或 24；仅两个直接生产依赖
  （`@modelcontextprotocol/sdk` + `zod`，且限定在 `src/mcp/**`）；无 Docker/WSL；
  worktree 隔离与进程树清理针对 Windows 调优。

## v0.15.2 新增（2026-12-06）

- **车道与额度**——`wao lanes --quota` 按需读取 codex 车道的额度余量与重置时间；随仓库发的 Owner 规则去掉固定换道顺序，偏离默认车道要写一句可核对的理由。
- **运行与诊断**——终态只认本运行自己的事件；诊断取本运行最后一条 `run.error`，鉴权失败判定更严；收口提示过长不再丢结果。
- **认证**——可靠性门最多 4 个实例并发，整表跑跳过暂停的车道；评 certified 要求必需检查逐条通过、能力证据对得上。
- **运行环境**——支持 Node 22 与 Node 24（≥24.23.0）。
- **代码结构**——`runs.js`、`src/mcp/server.js`、`runManager.js` 按职责拆开（`src/mcp/tools/`、`src/run/`），行为与导入路径不变。
- 完整变更见 [`docs/changelog-2026-12-06-v0.15.2.md`](docs/changelog-2026-12-06-v0.15.2.md)。

## 快速开始

照 [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) 做：

- §3 前置条件——环境检查，含受支持的 Node 版本
- §4a 装 WAO 本体——一条命令安装器或手动步骤；升级与回滚
- §4b 把 WAO skill 装进你的 agent runtime
- §4c 配置一条车道——车道表、`laneOverrides` 与各 runtime 认证选择表
- §4d 校验 registry 与环境自检
- §4e 接入 MCP 宿主——`mcp bind` 与各宿主注册方式
- §4f 首次只读 canary

## 文档地图（单一事实来源）

| 你想…… | 读这个 |
|---|---|
| **从零开始** | [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md)——唯一的新用户上手路径 |
| **作为 Lead agent 使用 WAO** | [`SKILL.md`](SKILL.md)（操作纪律）· [`docs/surface/mcp-tools.md`](docs/surface/mcp-tools.md)（生成的工具表） |
| **部署、配置或手动操作** | [`docs/usage.md`](docs/usage.md)——使用手册，一事一页 |
| **查工具参数或 CLI 旗标** | [`docs/surface/`](docs/surface/)——生成参考（再生成：`npm run gen:surface`）；仓库索引：[`llms.txt`](llms.txt) |
| **对比 backend / 认证一条车道** | [`docs/surface/certification.md`](docs/surface/certification.md)（生成）· [`docs/certification-runbook.md`](docs/certification-runbook.md) · 实时状态：`npm run cli -- registry list` |
| **看每个版本发了什么** | [`docs/releases.md`](docs/releases.md)——各版 changelog 快照 |
| **理解架构** | [`docs/02-architecture.md`](docs/02-architecture.md)（分层、接口、状态机）· [`docs/01-prd.md`](docs/01-prd.md)（需求、非目标） |
| **跟里程碑** | [`docs/roadmap.md`](docs/roadmap.md) |
| **给 WAO 本身贡献代码** | [`AGENTS.md`](AGENTS.md)（仓库契约）· [`docs/testing.md`](docs/testing.md) · [`docs/smoke-guide.md`](docs/smoke-guide.md) |

## 许可证

基于 [Apache License 2.0](LICENSE) 授权。Copyright © 2026 DrDexter6000。
