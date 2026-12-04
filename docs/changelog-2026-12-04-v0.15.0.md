# Changelog 2026-12-04 — v0.15.0 发版快照（v0.14.0 → v0.15.0）

> 本文件是发版时点的冻结快照，不是现行契约源；发版规矩见 `docs/milestone-discipline.md` §9，现行契约见各文档的家（`docs/ssot.md`）。

## 主题分组（按用户可感知的能力）

### Lead 开工更省 token

- `lead_preflight` 的车道行瘦身：每行只带 `id`、`family`、`costTier`、`peakNow`、`ratings`（星级与依据类型）、`ratingsState`、`reviewReasons`、`caveatCount`、`quotaPool`、`dispatchHold`、`contextWindowTokens`、`imageInput`、`videoInput`；注意事项与成本原文、评分出处改在 `wao lanes`。没检查过的 `providerReadiness` 不再出现在预检里。实测一次预检的输出约从 21 KB 降到 11 KB。
- 派发与会审回执的 `laneRules` 只带规则条数、全文去处与此刻各额度池高峰，不再每次回显规则全文；全文在 `lead_preflight` 的 `lanes.ownerRules` 与 `wao lanes`。

### 会审

- 第 2 轮起每轮回执带一句轮数提醒：这是建议、不是叫停，请掂量必要性、经济性和 ROI。

### 只读运行与清退

- 只读复用轮改在运行目录下的按代私有克隆里跑（`<runDir>/.lead-workspace/clones/`），不再占用源仓的链接工作树；`wao worktree reclaim` 的 `leadWorkspaceClones` 面回收它们，计划记录克隆的实际 HEAD。
- `wao worktree reclaim` 新增可重复的 `--ref-root <dir>`：把仓库外目录里的 `.md` 也算进短 SHA 引用面，只在那里被引用的未合并分支照样保留；目录读不全时同样保留。
- 出计划更快：按转录缓存事实（运行目录下的 `.reclaim-facts-cache.json`，删掉不影响结果），只读 git 检查合并调用、有界并发。

### 稳定性

- 转录追加锁与其余计时锁改为命名管道独占锁，进程异常退出不再留下要等超时的锁。
- 隔离根在任何 git 副作用之前拒绝目录链接；被拒时普通隔离不再退回源检出。

### 文档与命令

- 文档直接陈述规则，更短更好读；安全规则集中在 `AGENT_ONBOARDING.md` §6；README 介绍 Owner 看板；新增 `docs/releases.md` 发版快照索引。
- `wao decision` 在状态目录下没有 `decisions/` 时说明去向：`list` 在 stderr 提示核对 `--cwd` 或改用 `--state-dir`，`add`、`show` 明确拒绝且不建目录；`wao doctor` 对缺 `decisions/` 只给说明。
- 能力说明写清：没有 OS 写沙箱的后端不会事先挡住越界写入；交付运行中 WAO 判定越界时运行以 `workdir_escape` 失败。

## 升级须知

- **要动手**：读 `lead_preflight` 车道行里注意事项原文、成本原文或评分出处的宿主与脚本，改读 `wao lanes`；读派发或会审回执里 `laneRules` 规则全文的，改读 `lead_preflight` 的 `lanes.ownerRules`。
- **要知道**：只读复用轮的执行目录换到了运行目录下的私有克隆；按旧路径找链接工作树的脚本要改。
- **要动手**：重启所有 MCP 宿主，包括 ZCode 桌面版（从托盘退出）。

## 本次发版自带的变化

- `package.json` `version` 0.14.0 → 0.15.0（MINOR：预检车道行与回执 `laneRules` 的字段变了）。
- 发版检查单：changelog 在全量测试之前写好，tag 指向验证过的那个提交。
