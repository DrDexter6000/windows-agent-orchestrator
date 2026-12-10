# Changelog 2026-12-10 — v0.16.0 发版快照（v0.15.2 → v0.16.0）

> 本文件是发版时点的冻结快照，不是现行契约源；版本号规则见 `docs/milestone-discipline.md` §9，现行契约见各文档的家（`docs/ssot.md`）。

## 主题分组（按用户可感知的能力）

### 新车道

- 新后端 `minimax-code`（MiniMax Code CLI），车道 `minimax`。
- 新后端 `antigravity-cli`（Google Antigravity CLI `agy`），车道 `carbon`、`neon`、`hydrogen`（同一订阅额度池，思考强度分别为 medium / high / xhigh）。命令跑在系统沙箱里；在链接工作树里派发时，核对通过后自动给主仓库的 git 公共目录授沙箱只读权限；工作区 `.agents` 每轮前后与主仓库比对，不一致就拒绝启动或判本轮失败。能力与已知局限见 `docs/surface/certification.md`。
- 车道表的成本档按 Owner 意见调整（`glm-pro` 2 → 2.5）；`carbon` / `neon` / `hydrogen` 带成本档与额度池，`minimax` 的成本档待定。

### Owner 看板 v3

- 窄屏优先的新外壳，三页：现在（等主控处理的事、在跑的任务）、全景（按项目显示任务所在的站点）、历史（顶部是过去 24 小时汇总）。打开即落在"现在"页。
- 一个任务一行：同一谱系的续接、复核合在一起；详情页三个页签按 任务书 → 动态 → 交付 排列，任务书列出整条谱系的提示词。
- 活动流倒序，命令与输出成块；只读会审席位也能按类别筛选。
- 顶栏区分"已断开"与"数据未更新"。
- 链接改为长期口令（`/v2/#key=…`）：本机任何浏览器可用，可存书签，看板重启不失效；端口或口令变了旧书签失效；`wao dashboard --rotate-link` 换新口令、旧口令立即失效。
- `wao dashboard --cwd` 不再设定初始项目筛选。

### 等主控处理的事项

- 等待项按"真在等 / 主控在处理 / 已落地未记录"拆开；失败后提示"不追了就关线"，关线会把同谱系的交付类事项一并了结。
- 会审席位失败（服务端过载、整条最终答复只是服务端报错）不再算"已答"；提示里带接着上一场重开的做法。
- "等裁决两小时"的提醒保留为催办，依据是实测的裁决时长分布。
- 额度类事项只关联本轮观测，不再把老运行拉回地图。

### 交付与续接

- 已采纳的交付可以继续续接同一个 worker：采纳只记裁决，工作树与上游会话的释放统一推迟到 `wao worktree reclaim`。
- 续接轮没有改动时，`runs wait` 的收口行与 `lead_preflight` 给出"关线"与"诊断"两条出路。
- 交付验证的事后核对失败时，事件带一行 `failureDetail`，写明是哪一步、哪里不一致；修正了误报 `artifact_mutated` 挡住 reverify 的情形。
- `run_correct` 对没有在途纠偏通道的运行，提示改为"先 stop 再 continue"（续接仍要过资格检查），并给出 CLI 旗标。

## 升级须知

- **要动手**：旧的看板链接作废；要存书签就跑 `wao dashboard --no-open`，保存它打印的完整 `#key=` 链接（直接打开时页面会从地址栏清掉口令）；依赖 `--cwd` 设定看板初始筛选的脚本要改。
- **要动手**：采纳交付后工作树与上游会话不再立刻释放，每批收尾要跑 `wao worktree reclaim`，否则工作树和 kimi 会话会堆积；要续接就在回收之前。交付合入集成分支或处理完审查意见就记裁决；已进默认分支但没记裁决的交付不再出现在看板"现在"页，在 `lead_preflight` 里查出来补记。
- **要动手**：要用 `carbon` / `neon` / `hydrogen` 车道，先装 Google Antigravity CLI 并登录（与 Antigravity 桌面应用共用登录）；装到 MSIX 打包应用（如 Claude 桌面版）的子进程里时，`%LOCALAPPDATA%` 下的文件会被重定向进应用包，WAO 的后台进程看不见，请装到普通路径并在注册表 `laneOverrides` 里填 `binary`。WAO 派发这三条车道时会给主仓库的 git 公共目录授全部 AppContainer 应用只读权限并一直保留，撤回方法见 `docs/usage/lanes.md`。要用 `minimax` 车道，先装 MiniMax Code CLI，见 `docs/usage/lanes.md`。
- **要动手**：重启所有 MCP 宿主，包括 ZCode 桌面版（从托盘退出）；重启看板（`wao dashboard restart`）。

## 本次发版自带的变化

- `package.json` `version` 0.15.2 → 0.16.0（MINOR：看板链接、`--cwd` 含义与采纳后的释放时机变了）。
