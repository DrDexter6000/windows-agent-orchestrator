# Changelog 2026-12-17 — v0.17.2 发版快照（v0.17.1 → v0.17.2）

> 本文件是发版时点的冻结快照，不是现行契约源；版本号规则见 `docs/milestone-discipline.md` §9，现行契约见各文档的家（`docs/ssot.md`）。

## 主题分组（按用户可感知的能力）

### 车道

- 新车道 `sonnet-agy`（Claude Sonnet 5.5）与 `opus-agy`（Claude Opus 5.5），经 Antigravity 订阅里自带的 Claude 模型驱动。它们用 Antigravity 的 Claude 额度，与 `carbon`/`neon`/`hydrogen` 的 Gemini 额度互不共用；看板和 `wao lanes` 各占一格。
- antigravity 车道派发时，WAO 给仓库根下的 `node_modules` 自动加上沙箱读权限，worker 在工作树里能跑测试；条件不满足时只记一条事实、照常派发。
- 私有注册表里车道评分的说明上限从 100 字放宽到 300 字。

### 看 worker 在干什么

- worker 的思考过程按长度上限保存（先脱敏再截断），只读工具步骤也记下来；看板里可以点开看。
- 每次模型请求记下用时与输出量。看板上工作中的任务显示每秒生成的 token 数（TPS），历史页可按车道看各时段的速度。
- token 用量的缓存占比显示一位小数（如 99.1%）。

### 选车道的数

- `npm run lane-stats` 的写代码段多了：落地谱系的花费与用时中位数（带样本数），以及"审查覆盖 x/y"——有多少落地谱系被绑定的审查看过、各席位审了几场。
- 999.5K 这类数进位成 1M，不再写成 1000K。

### 失败与等待

- 服务商的并发 429 与连接超时，不再被当成"worker 什么也没做"。
- 等 Lead 处理的事项超过 60 分钟，在该项目的工具回执里提一次（命令行不提）。

### 文档

- README 列出预置车道（模型 + harness 与本机验证过的版本），由 `npm run gen:readme-lanes` 生成。
- 派发文档写明生图任务的两处坑：只读运行只看得到已提交的参考文件；生成的图放在哪里、怎样进交付清单。

## 升级须知

- **要动手**：重启所有 MCP 宿主，包括 ZCode 桌面版（从托盘退出）；重启看板（`wao dashboard restart`）。
- **想用新车道的**：`sonnet-agy`、`opus-agy` 与其它 antigravity 车道共用 Antigravity 的登录，不需要另设凭据。

## 本次发版自带的变化

- `package.json` `version` 0.17.1 → 0.17.2（按 PATCH 发：只有新增与修复，没有要改用法的地方）。
