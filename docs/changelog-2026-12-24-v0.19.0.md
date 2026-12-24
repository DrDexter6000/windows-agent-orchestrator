# Changelog 2026-12-24 — v0.19.0 发版快照（v0.18.0 → v0.19.0）

> 本文件是发版时点的冻结快照，不是现行契约源；版本号规则见 `docs/milestone-discipline.md` §9，现行契约见各文档的家（`docs/ssot.md`）。

## 主题分组（按用户可感知的能力）

### 改名 Agent Union

- 项目从 Windows Agent Orchestrator 改名 Agent Union，仓库搬到 `DrDexter6000/agent-union`，旧地址自动跳转；从旧地址装的检出照常升级。
- 命令仍是 `wao`；`.wao` 目录、`WAO_` 环境变量、MCP 工具名和配置都不变。
- 看板顶栏与网页标题改成 Agent Union；窄屏放不下时先收起"看板"小字。

### 支持 Linux

- 派发、叫停、续接、交付验证、批量清理、看板、`kimi serve`、保持唤醒、宿主探测都能在 Linux 上用。全部测试在 Linux 上通过。
- 七家 harness（Claude Code、Codex、ZCode、Kimi Code、Antigravity、DeepSeek Harness、MiniMax Code）在 WSL Ubuntu 上各用真实 worker 走通四项：交付、叫停、续接、不留残余进程。
- 推送到公开仓库的 `main` 之前，Linux 检查必须先通过。
- Antigravity 在 Linux 上不做 Windows 专用的授权步骤；没登录时提示该运行的登录命令。
- macOS 仍是实验性：从零安装、派发、叫停和文件锁在 GitHub 的 macOS 机器上用假 worker 走通；七家 harness 还没在 Mac 上用真实 worker 试过。

### 额度与选车道

- 所有订阅用同一个算法判断额度：剩余额度比例对剩余时间比例。周或月额度的剩余比例不到剩余时间比例的八成、或只剩不足 5%，短窗只剩不足 20%，算紧张；最长窗口的剩余比例超过剩余时间比例的 1.2 倍，算富余。
- 候选车道都紧张时，选剩得最多的那条，不再固定取第一条；派发和会审回执附额度提醒，只提示、不拦。
- `wao lanes` 写明是哪个额度窗口紧张、什么时候重置。
- Kimi 没有周额度时读月额度。看板在最旧的读数满十分钟时重读；一次读取失败只让共用这份额度的车道等十分钟。
- 看板的"超前"超过 24 小时改用天数，"超前"和"富余"悬停时有大白话说明。

### 派发与清理

- 同时派发两个任务、或槽位文件被杀毒软件短暂占用时，派发不再失败。
- 没写用途的派发偏离路线被拒时，提示审查该走 `wao consult run`（MCP `run_consult`）。
- 认证运行不再推动车道轮换。
- 项目经符号链接或目录联接打开时，清理与复用检查判断正确；批量清理保留正在使用的工作树。
- 命令不存在时，`wao runs gate --run` 立刻拒绝，不再先排队。

### 报错

- DeepSeek Harness 的报错保留原因，先脱敏再截断。
- MiniMax、ZCode 的安装位置提示覆盖 Linux 与 macOS。

### 开发本项目

- Windows 全量里，只撞到单文件时间上限、没有失败子测、单跑通过的文件算"慢"，不算失败，逐个点名。
- 测试报告不再漏记同名测试的失败。

## 升级须知

- **要动手**：重启所有 MCP 宿主与看板（`wao dashboard restart`）。
- **可选**：把检出的远端改到新地址：`git remote set-url origin https://github.com/DrDexter6000/agent-union.git`。不改也能升级。
- **留意**：私有 `routes.quota.watchBelowPct` 不再生效，读到不报错，可以删掉；"紧张"改按上面的算法判断。

## 已知问题

- 在 GitHub 全新的 Windows 机器上，从零安装检查的"派发并叫停"一项没通过，旧版本用的是同样的代码：叫停时没能确认进程身份，就不结束它，回执如实写 `verified: false` 并给出进程号；也有一次后台派发报"WMI 起不了进程"。看起来是首次启动 PowerShell 与 WMI 太慢，还没查实。日常使用的 Windows 电脑上同一项检查通过。

## 本次发版自带的变化

- 版本号 0.18.0 → 0.19.0；README 双语徽章与「What's new」，看板截图重拍；本快照与 `docs/releases.md` 一行。
- Windows 全量没有一次跑绿，由 Owner 豁免：455 个测试文件首轮过 451 个；3 个在用电池降速时撞到启动时限，单独重跑通过；1 个是看板改名后没跟着改的测试，已修，单独重跑通过。
