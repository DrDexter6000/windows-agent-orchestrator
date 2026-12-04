# Windows Agent Orchestrator (WAO)

[![version](https://img.shields.io/badge/version-v0.14.0-2f2f2f?style=flat-square)](docs/changelog-2026-12-02-v0.14.0.md)
[![license](https://img.shields.io/badge/license-Apache--2.0-2f2f2f?style=flat-square)](LICENSE)

[English](README.md) · 简体中文

**旗舰智力，平价劳力，常设会审。**

> 本文件是 [`README.md`](README.md) 的中文镜像（内容同步维护，事实以英文版与各权威文档为准）。

让你已有的 coding agent 订阅真正干活。WAO 让一个 Lead agent——或任意 MCP host 里的你——把
Claude Code、Codex、Kimi、GLM（ZCode）、DeepSeek 作为 worker 派发到真实仓库上干活：
token 账单落在 worker 自己的 provider 配额上，每次运行都落成可审计的 transcript，
而控制面永远不替你做决策。

> **价值与边界（ADR 0018）：** WAO 的价值是把 worker token 消耗路由到外部 provider
> 配额——让 Lead 把真实工作派给外部 worker runtime，账单记在 worker 的 provider 上，
> 而不是把工作拉回 Lead 自己的上下文里烧钱。WAO 是辅助执行控制面，不是门禁，也不是
> 第二个语义总管。权威边界只在 [`docs/01-prd.md`](docs/01-prd.md) §0 写一处。

> **初次接触 WAO？** 从 [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md) 开始——它是从零到
> 可用环境的唯一权威路径：安装 WAO、只配置**一个** worker、校验、接入 MCP Host、跑第一次
> 只读 canary。你**不需要**装齐所有 runtime 或备齐每家 provider 的凭证。

## 为什么选 WAO

- **账单路由**——worker 跑在各自的 provider 配额上，Lead 的上下文保持小而便宜。
- **原厂 harness**——WAO 直接驱动各厂商自己的 CLI，不做协议重实现：ZCode 驱动 GLM、
  Kimi 桌面 web 通道、Codex CLI、DeepSeek over ACP。参考机队的全部 10 个席位都运行在
  原厂 harness 上；共支持 5 个 backend 适配器——逐轴事实见生成的
  [能力矩阵](docs/surface/certification.md)。
- **Transcript 即事实来源**——每个 run 都可以从其转录完整重建（路径与定位见 `docs/02-architecture.md` §3）；
  交付审查是有界且脱敏的投影，永远不是裸 diff。
- **监测，不监督**——WAO 观察、封装、呈现证据；语义裁定（接受/拒绝/返工）永远归 Lead。
- **Windows 原生，体积极小**——纯 Node ESM；仅两个直接生产依赖
  （`@modelcontextprotocol/sdk` + `zod`，且限定在 `src/mcp/**`）；无 Docker/WSL；
  worktree 隔离与进程树清理针对 Windows 调优。

## 智力的用人制度

- **让贵的脑子管判断，便宜的算力管干活**——把最强的模型放在顾问与审计席（方案评审、
  交付把关），批量执行交给高性价比 worker。不是每个席位都要配两百美元档的月订阅；
  旗舰级审查用在你认定要紧的关口。
- **三个臭皮匠，顶个诸葛亮——还比诸葛亮便宜。** 跨族系多席会审把多家顶尖模型的判断
  汇入同一条决策链；不同族系犯不同的错，交叉审查互相补盲。这一思路有独立佐证——
  OpenRouter 的 Fusion 议会[报告称](https://openrouter.ai/blog/announcements/fusion-beats-frontier)
  更便宜的模型组合在基准上超过前沿旗舰，Mixture-of-Agents 论文
  （[arXiv:2406.04692](https://arxiv.org/abs/2406.04692)）以纯开源模型在
  AlpacaEval 2.0 上超过 GPT-4 Omni。WAO 把同一原理做成审查纪律：意见留痕，裁定归
  Lead；效果因任务与配置而异。

## v0.14.0 新增（2026-12-02）

- **升级要动手**——派发不再接受 `correctable`、`continuable`（旧规格带了会被拒绝并给迁移提示）。后端支持时，
  后台运行自动有在途纠偏通道，带交付的运行自动成为续谱根。`run_correct`（CLI `wao runs correct`）是唯一纠偏入口；
  没有通道时加 `stopThenContinue: true` 与 `observedSeq`，一次调用先停再续（决定 0142）。
- **升级要动手**——`wao runs wait --until-settled` 现在可能在收口前以退出码 6 返回：定时（默认每 30 分钟，
  `--check-in-minutes 10–240`），以及只读运行写了文件、或写到 `allowedPaths` 之外时提前叫醒。照回执打印的命令带
  `--ack` 重挂（决定 0141）。把任何非零退出都当失败的后台等待要改。MCP 宿主要重启。
- **会审**——`consult run --follows` 默认让每席续接自己上一轮的会话（`--fresh` 关掉）；席位克隆放在 WAO 的运行目录下
  （决定 0140）。要不要审、用哪档车道、几席几轮由 Lead 判断（决定 0143）。
- **使用手册**——每页开头一张导航表（`wao manual <页> "先看这里"`）；改为每节预算，不再设整本总量上限。
- **修复**——隔离诊断在树内回退路径会误导时以物理落点为主；`runs wait` 冲突时顶层 `reason` 写 `conflict`；回显的
  `--run-dir` 对 PowerShell 用单引号；`wao mcp bind` 的帮助写明 codex 省略 `--cwd` 时的回退。
- 范围、会审记录与发版门槛证据见
  [`docs/changelog-2026-12-02-v0.14.0.md`](docs/changelog-2026-12-02-v0.14.0.md)。

## 当前状态

WAO 是 **MCP-first 控制平面**（决定 0017）。任意 lead agent runtime——Claude Desktop、
Codex CLI、OpenCode 或任何 MCP host——以 stdio MCP server 方式驱动 WAO。WAO 拥有派发、
状态、隔离、transcript、交付验证与 Lead 接受/拒绝决策的持久记录（它记录 Lead 的决策，
不替 Lead 决策）；worker 只收到有界的任务 prompt，不参与编排。

WAO 暴露 **17 个 MCP 工具**，覆盖受监督的 Lead 闭环（决定 0129：三个只读工具的能力并入幸存者——worker/运行清单并入 `lead_preflight`、审查组合并入 `run_delivery` + `run_delivery_review`；`run_dispatch_contract_check` 因"只预检不派发"在 MCP 面没有等价物而保留）：

> `preflight（按调用带目标根；workers 清单 + 最近运行）→ dispatch → await result → delivery query/review → Lead decision`

`run_consult`（CLI `wao consult`，即 **Agent Union**）召集
有界多席跨族系咨询：机械扇出、原文收集、council-diff 把每席完整原话并列呈现——
意见留痕、绝不自动合成，分歧由 Lead 读取裁定。Playbook 目录按需经 MCP resources（`wao://playbooks`）读取，
不占工具面。每个改状态的操作都与 CLI fallback 调用同一共享 application service，产生
相同的 transcript 持久事实。工具表由代码生成在 [`docs/surface/mcp-tools.md`](docs/surface/mcp-tools.md)；Lead 的路由契约见 [`SKILL.md`](SKILL.md)。

**Owner 看板**——`wao dashboard` 为人类 Owner 打开本地只读网页：跨项目的运行、待你关注的事项和 worker 实时活动，
不把这些活动灌进 Lead 的上下文（`wao manual maintenance`）。

**里程碑进度**：以 [`docs/roadmap.md`](docs/roadmap.md) 为唯一权威（每期范围与完成状态都在那里）——README 刻意不复述已完成范围。

认证默认是关于 worker 已记录可靠性的 advisory 证据，不是派发许可门；Owner 可在 MCP 边界打开门禁，只派已认证车道。两层验证、delta 认证
规程与上游原语复核 SOP 见 [`docs/certification-runbook.md`](docs/certification-runbook.md)；
每席实时状态：`npm run cli -- registry list`。里程碑：[`docs/roadmap.md`](docs/roadmap.md)；
在册技术债：[`docs/tech-debt.md`](docs/tech-debt.md)。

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
| **从零开始——安装、单 worker、校验、MCP host、首个 canary** | [`AGENT_ONBOARDING.md`](AGENT_ONBOARDING.md)——唯一的新用户上手路径 |
| **作为 agent / 脚本使用编排器**（17 个 MCP 工具、命令、配置） | [`SKILL.md`](SKILL.md)（Lead 操作纪律）· [`docs/usage.md`](docs/usage.md)（按事分页的手册）· [`docs/surface/mcp-tools.md`](docs/surface/mcp-tools.md)（生成的工具表） |
| **作为人类部署 / 配置 / 运维** | [`docs/usage.md`](docs/usage.md)——部署与使用各页的地图 |
| **查工具参数或 CLI 旗标** | [`docs/surface/`](docs/surface/)——生成参考（再生成：`npm run gen:surface`）；仓库索引：[`llms.txt`](llms.txt) |
| **对比 backend 能力 / 理解认证** | [`docs/surface/certification.md`](docs/surface/certification.md)（生成）+ [`docs/certification-runbook.md`](docs/certification-runbook.md) |
| **查每席实时派发认证** | `npm run cli -- registry list`（数据：`runs/reliability-summary.json`，gitignored，由 `npm run reliability` 生成） |
| **看每个版本发了什么** | `docs/changelog-*.md` 快照，清单见 [docs/archive/README.md](docs/archive/README.md) |
| **跑真实 smoke 测试**（claude/codex） | [`docs/smoke-guide.md`](docs/smoke-guide.md) |
| **判断何时跑全量、何时跑定向测试** | [`docs/testing.md`](docs/testing.md) |
| **理解架构**（分层、接口、状态机） | [`docs/02-architecture.md`](docs/02-architecture.md) |
| **看需求 / 非目标 / 验收** | [`docs/01-prd.md`](docs/01-prd.md) |
| **跟里程碑 / 进度** | [`docs/roadmap.md`](docs/roadmap.md) |
| **看在册技术债** | [`docs/tech-debt.md`](docs/tech-debt.md) |
| **读调研 / 设计决策** | [`docs/research/`](docs/research/) |

仓库贡献规范（原则、代码风格、约束）在 [`AGENTS.md`](AGENTS.md)。

## 许可证

基于 [Apache License 2.0](LICENSE) 授权。Copyright © 2026 DrDexter6000。
