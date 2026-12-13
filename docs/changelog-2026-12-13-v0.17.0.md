# Changelog 2026-12-13 — v0.17.0 发版快照（v0.16.0 → v0.17.0）

> 本文件是发版时点的冻结快照，不是现行契约源；版本号规则见 `docs/milestone-discipline.md` §9，现行契约见各文档的家（`docs/ssot.md`）。

## 主题分组（按用户可感知的能力）

### Owner 看板

- 三页改成 **车道 / 项目 / 历史**。首页是车道：一份订阅一格，显示余额或各档额度；额度条上的竖线是离重置还剩的时间；在跑的车道与任务用金色标出。
- 项目页每个项目一行，只说正在动的事；没收尾的失败合成下面一行。
- 历史页顶部的汇总可以切过去 24 小时、7 天、30 天，并给出 token 用量：按车道、按项目、按订阅（从上次每周重置算起）。没有用量记录的运行单独写明次数。
- 看板改用固定地址，不再带口令；只有本机能打开，只读。重启服务后页面自己刷新。
- 列表可以整份复制给主控，复制的文字带着该用的命令。

### 额度与用量

- `wao lanes --quota` 能读各家额度：Claude、Codex、GLM、Kimi、DeepSeek、Antigravity，以及注册表里的私有车道；读不到的写明原因。
- DeepSeek 车道开始记 token；GLM 按每一步累计并计入缓存；Claude 的用量包含子代理，续接轮不再报算不准的花费。

### 车道与个人设定

- Owner 的选车道规则、成本档、暂停说明与个人评分搬进私有注册表 `config/agents.json` 的 `ownerRules` 与 `lanePolicy`。公开的车道表与画像只留仓库事实与实测评分。
- `AGENT_ONBOARDING.md` 让 agent 写配置前先问用户四件事；`wao onboarding` 启用车道后只告诉下一步。
- `minimax`、`carbon`、`neon`、`hydrogen` 有了实测评分。

### 派发、续接与收口

- 只读运行也能用 `run_continue` 续接；会审下一轮能接上失败过的席位。
- 同一车道与角色还有一单在跑时，`run_dispatch` 带 `fresh: true` 可以另开一单。
- ZCode 与 Kimi 的运行等后台任务做完才收口；GLM 的子代理结果不再丢。
- Claude worker 自带一个只读的调查子代理。
- 读了工作区以外文件而被拒的 Antigravity 运行，失败原因里写明是哪个路径；只读席位的沙箱授权由 WAO 自己处理。
- 会审席位的每条必改都带修复方向。
- 未收尾的失败在看板、`lead_preflight` 与关线命令里用同一套判定和说法。

### 宿主

- Antigravity 可以当宿主：`wao mcp bind --host antigravity` 给出注册片段。

### README

- 重写：让 agent 当用户（Agent as a User）、补充宿主而不是替代宿主，加看板截图。

## 升级须知

- **要动手，升级前做**：写在 `config/lane-traits.json` 的成本档、`ownerRules`、自己的评分，和写在 `config/lanes.json` 的 `dispatchHold` 不再生效，也不会自动搬。先抄出来，升级后按 `docs/usage/lanes.md`「Owner 的个人设定」写进 `config/agents.json` 的 `ownerRules` 与 `lanePolicy.<车道>`（写进 `laneOverrides` 会整表报错），再跑 `wao registry validate`。公开表不再附带成本档与规则，不写就是没有。
- **要动手**：重启所有 MCP 宿主，包括 ZCode 桌面版（从托盘退出）；重启看板（`wao dashboard restart`）。
- **要动手**：看板的旧链接（带 `#key=`）与 `wao dashboard --rotate-link` 已取消。用 `wao dashboard` 打印的地址重新存书签。
- **留意**：看板开着时每 10 分钟读一次各家额度；Claude 的额度只能靠一条约 900 token 的 haiku 调用读到，Kimi 的 serve 没在跑会被拉起。不想读某条车道，给它写 `dispatchHold` 或关掉看板页面。要看 GLM 额度，设 `ZHIPU_API_KEY`；Claude 要用 `CLAUDE_CODE_OAUTH_TOKEN`。
- **留意**：给 DeepSeek 车道配过 `tokenBudget` 的，现在会真的生效。
- **解析机器输出的脚本**：
  - `npm run lane-review-stats` 改名 `npm run lane-stats`，原来的顶层键移到 `seats` 下。
  - `wao lanes --quota --json` 的窗口不再有 `kind`，按 `windowMins` 认；私有车道移到 `registryLanes`。
  - 派发与会审回执的 `laneRules.ruleCount`：`0` 是没有规则，`null` 是读不出。
  - Claude 续接轮的指标不再有 `costUsd`。
  - `wao onboarding` 的文本输出不再带 MCP 片段，用 `wao mcp bind --host <宿主>` 或 `--json`。
  - `run_delivery_decide` 与 `lead_preflight` 可能多出 `open item:` 行；`runs prune` 会保留未收尾的失败。

## 本次发版自带的变化

- `package.json` `version` 0.16.0 → 0.17.0（MINOR：看板地址、`--rotate-link` 与个人设定的位置变了）。
