# Changelog 2026-12-15 — v0.17.1 发版快照（v0.17.0 → v0.17.1）

> 本文件是发版时点的冻结快照，不是现行契约源；版本号规则见 `docs/milestone-discipline.md` §9，现行契约见各文档的家（`docs/ssot.md`）。

## 主题分组（按用户可感知的能力）

### 续接

- 只看会话还在不在，不再按上一轮的失败原因放行：断线、断网、额度用完或中途停掉的运行，`run_continue` 与会审跟进轮（`follows`）都能接回原会话。上一轮还没清理完时答 `busy`，会话保留，稍后再试。
- 同一仓库的任何一棵工作树都算同一个工作区：换树、删掉旧树后，续接与会审跟进照样接回原会话。
- 会审席位的私有副本闲置 3 天才回收（原来 24 小时）。

### 选车道

- `lead_preflight` 的回包从 `lanes.ownerRules` 开始；`workers[]` 带上成本档与车道用途；车道画像里处于常态的 `ratingsState`、`reviewReasons`、`caveatCount` 不再写出，回包更短。worker 自己调用时看不到这些个人设定。
- 私有注册表新增 `lanePolicy.<车道>.use`：一句话写这条车道拿来做什么（1–24 字）。
- 工具说明、SKILL 与认证 runbook 写明：认证状态说的是车道能不能用，不是选车道的依据。

### 失败与诊断

- 权限被拒有了自己的诊断 `permission_denied`，只写动作名，不带出命令行。
- 还有没收尾的失败时，`wao runs delivery` 裁决后在命令行提醒。
- MiniMax 断线归为 `provider_disconnect`。

### Owner 看板

- 历史页四个筛选菜单同宽，不再伸出屏幕；项目按最近用过排序，车道按订阅归类。
- 项目页的项目名保持一行，任务标题下写明车道；额度占比显示两位数。
- 出了状况的运行不再算成“在动”。

### 车道与 worker

- codex 车道的 worker 与会审席位不再读使用者个人的 Codex 记忆（按次关闭，不改你的 Codex 配置）。
- `astra` 车道换成 GPT-6.3 Astra。
- 仓库状态探测不再弹出窗口，也不再往终端打印。

### 认证

- 当日升级并实测：Claude Code 2.1.347、Codex 0.177.4、Kimi 2.10.0、Antigravity CLI 1.5.30；结果写在认证 runbook 的原语表。
- Codex 的跨运行续接取证改读 `run.provider_session_bound`，旧形状的证据不再通过。

## 升级须知

- **要动手**：重启所有 MCP 宿主，包括 ZCode 桌面版（从托盘退出）；重启看板（`wao dashboard restart`）。
- **用 `astra` 车道的要动手**：先把 Codex 升到 0.177.3 以上（`npm install -g @openai/codex@latest`），旧版没有 GPT-6.3 Astra。
- **留意**：给 `astra` 打过个人评分的，换型号后会标“待复核”；确认后把 `lanePolicy.astra.ratedAgainst.modelId` 改成 `gpt-6.3-astra`。
- **留意**：脚本里直接读 `lead_preflight` 的车道画像时，没写出的 `ratingsState` 按 `current`、`reviewReasons` 按空表、`caveatCount` 按 0 理解。
- **留意**：升级前就开着的 Codex 会话，续接时仍带着记忆说明；新会话不带。

## 本次发版自带的变化

- `package.json` `version` 0.17.0 → 0.17.1（PATCH：向后兼容的新增与修复）。
