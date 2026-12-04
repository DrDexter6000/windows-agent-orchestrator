# Changelog 2026-12-02 — v0.14.0 发版快照（v0.13.0 → v0.14.0）

> ⏳ **本文件是过程类别（Process Log）的时间冻结快照，不是现行契约源。**（分类标准：`docs/ssot.md` §1.4）
> 冻结日期：2026-12-02。发版依据与版本策略：`.wao/decisions/0038-semver-adoption-and-release-baseline.md`（维护者私有记录），0.x 的版本号映射与快照条款由 `.wao/decisions/0109-0x-version-bump-by-upgrade-action.md`（维护者私有记录）部分取代；发版动作：`docs/milestone-discipline.md` §9。
> 范围：tag `v0.13.0` → tag `v0.14.0`：第 163–180 批，决定 0140、0141、0142、0143（另有 0015、0023、0033、0045、0054、0090、0093、0133 的修订或取代行）。里程碑进度唯一权威：`docs/roadmap.md`；本文件只记发版时点的范围汇总与证据指针，不复制契约正文。发版门槛证据在打标后追加总量与发版记录。

## 主题分组（按用户可感知的能力）

### 纠偏与续修

- 派发不再接受 `correctable`、`continuable`，旧规格带了明确拒绝并给迁移提示；在途纠偏通道与续谱根改由后端能力与自动规则推导（决定 0142，修订 0133；第 165 批，TD-394 关）。
- `run_correct` 是唯一纠偏入口：有在途通道就排队送达；没有通道时加 `stopThenContinue` 与 `observedSeq`，一次调用做完预检、停止、续派，回执 outcome 新增 `continued`、`stopped_not_continued`。续派首轮由控制面先交代上一轮的结局。
- claude-code 的纠偏按 uuid 回显对账后才收口；运行中途拿到 provider 会话 id 就落 `run.provider_session_bound`。

### 等待会叫醒 Lead

- `runs wait --until-settled` 新增退出码 6：默认每 30 分钟定时叫醒（`--check-in-minutes 10–240`），只读运行写了文件、或写到 `allowedPaths` 之外时提前叫醒；每条信号带确定的 `attentionId`，重挂用 `--ack` 确认。MCP `run_await_result` 同样提前返回（无定时）。摘要来自同一份可信快照，≤2048 字节（决定 0141；第 164 批，TD-139、TD-395 关）。
- 第 179 批修了两处边缘：到点判出冲突时顶层 `reason` 写 `conflict`；重挂命令里的 `--run-dir` 遇 PowerShell 特殊字符用单引号（TD-400 关）。

### 会审

- `consult run --follows` 默认让每席续接自己上一轮的 provider 会话（`--fresh` 关掉）；谱系槽与席位克隆放在 `<runDir>/.consult-lineage/`，被审仓里不多出任何东西；槽锁用 Windows 命名管道（决定 0140；第 163 批，TD-371 关）。
- 要不要会审、用哪档车道、几席、几轮由 Lead 按出错代价判断（决定 0143，修订 0023、0090；第 171 批）。

### 隔离

- 物理越界复核：`physical_outside` 也按 25/100/250 ms 复核，改判树内即放行并写 `isolation_recheck_passed`；确认越界的事件带脱敏的 `physicalLanding`（第 167 批，TD-399 关）。"先越界、后被删"的混合序列里，诊断与看板在能证明回退路径在工作树内时以 `physicalLanding` 为主（第 179 批，TD-402 关）。

### 使用手册与文档体系

- 文档重审 D1–D10（第 166、168–178 批）：
  - `docs/ssot.md` §2 增原则 5「按读法设计结构，不靠压字」；
  - 手册由整本总量上限改为每个可定位小节 ≤ 6144 字节；
  - 每页开头一张「先看这里」导航表，每行带前提条件；
  - 权威边界句只在 `docs/01-prd.md` §0（TD-344 关）；
  - 架构 §1 拆成五个小节，入职手册 §10 贡献者路径瘦身。
- 第三轮 workflow 地图梳理（第 180 批，见下文 SSOT 核查）。

## 升级须知

- **要动手**：派发规格里删掉 `correctable`、`continuable`（MCP `run_dispatch` 与 CLI 都会拒绝带它们的旧规格）。纠偏改用 `run_correct`；没有在途通道的运行加 `stopThenContinue: true` 与 `observedSeq`。
- **要动手**：后台挂的 `wao runs wait … --until-settled` 现在可能以退出码 6 返回（定时或写入越界），这不是失败：读摘要或信号，照回执的重挂命令带 `--ack` 接着等。把非零退出一律当失败的脚本要改。
- **要知道**：会审带 `--follows` 时默认续接各席上一轮的会话；要全新会话加 `--fresh`。回执每席给 `resumedFrom` 或 `resumeOff {reason}`。
- **要知道**：采纳续修的最终子交付后，符合条件的祖先交付自动算被取代、状态仍 pending，不用逐个拒收（决定 0126，手册本版写清）。
- **要动手**：重启所有 MCP 宿主，包括 ZCode 桌面版（从托盘退出）。

## 本次发版自带的变化

- package.json `version` 0.13.0 → 0.14.0（MINOR：派发删了两个字段，后台等待多了退出码 6，决定 0109）。
- `docs/milestone-discipline.md` §9 第 0 步新增：升 MINOR 时另做一轮使用走查（Owner 2026-12-01）。

## SSOT 核查（§9 第 0 步）

- 机械部分：见下文发版门槛证据（`npm run map` 与横切守卫组在候选上跑）。
- 人工判断：本版按 Owner 2026-12-01 新定的一项，做了整条线的使用走查，代替按批次分段的单席核查（第 163–179 批各自已有交付会审）：
  - workflow 地图第三轮（main 2d595053）：六条主干各派一个只读 worker（deepseek-flash）走查，544 条引句经脚本逐条核对全部精确；1043 个跟踪文件全部归位，孤儿 0。
  - 地图与建议交两席会审 consult_20261201214907549xhzz0l（sol、kimi），都判 FIX_FIRST。地图本身的错（线图命令缺参数、已删的 `workspace_select`、续修父交付误记 rejected 等）已在私有地图页改正。
  - 仓库侧的修正进第 180 批（81328598、bbb3b8dd），主要几类：
    - 手册正文跟上导航表：kimi token、serve 自启条件、新格式 `registry_migration_required`；
    - codex bind 的 `--help` 写明 `--cwd` 回退；
    - 照抄会失败的命令补全：`verify-commit`、`component-check --subject`；
    - 认证与发版纪律里的矩阵说法改成现行；
    - 维护页续修裁决与决定 0126 对齐；
    - 6 份决定补修订或取代行，档案与调研索引补非现行标注；
    - TD-184 更新，延后项记 TD-403。
  - 第 180 批交 sol 复核 consult_20261201223754567ix4okw：FIX_FIRST 三处措辞（旧版停 daemon 的位置、续修取代的采纳条件、交付任务书的无验证命令分支），已在 bbb3b8dd 修掉。
- 取舍（Owner 2026-12-01 授权 Lead 按工程与逻辑判断）：
  - 改号前修：错误事实、照抄会失败的命令、把退役能力写成现行，以及本周期改动带出的便宜重复。
  - 延后：要先定方案的（事故页的类别与宿主入口、决定档模板统一等），记在 TD-403。
  - 不改：README 的"两个生产依赖"卖点句。
  - 不加导航行守卫：机械检查抓不到前提是否写对，改由写时核对加每次升 MINOR 前的走查兜底。
  - 0087 已到单档 8192 字节上限，反向指针加不进，由 0135 正向指名。

## reliability 豁免（Owner 具名）

- deepseek-pro：常驻豁免，记在决定 0038 修订条。Owner 本版发版开始时再次确认（2026-12-02）："批准，deepseek-pro 豁免"。本版未派发、未探测。状态是"豁免"，不是"通过"。

## 发版门槛证据（2026-12-02，本地实跑）

- 机械部分（rel-0.14.0 工作树）：`npm run map` 的"完全不可达""只经弱边可达"两栏为空，"只经中边可达"80 个（与上一版持平），1043 个跟踪文件；横切守卫组全过；`npm run gen:surface` 无变化。
- 全量 `npm test`（rel-0.14.0 的 b1fcab52，经 `suite-health/telemetry/suite-run.ps1` 同步记录机器状态）：verdict=pass，412/412，isolation 0，runsGuard clean，806 s（02:01–02:15Z）。
- reliability 逐车道（主检出 b1fcab52，串行，02:15–02:26Z），全部 ALL PASS：
  - certified（strict-dispatch）：astra、sol。
  - conditional（supervised-dispatch）：glm-flash、glm-pro、kimi、deepseek-flash、opus、fable、sonnet。
  - deepseek-pro：常驻豁免，未跑（见上节）。
- `npm run smoke`：claude-code、codex 两路通过（02:26Z，回复 "smoke ok"）。

## 总量

65 个提交（含 v0.13.0 打标后的总量补记、发版提交、证据提交），161 个文件，+15,296 / −2,484 行（`git diff --shortstat v0.13.0 v0.14.0`）。

## 发版记录

- tag：`v0.14.0`（annotated，tag 对象 6b7310e2 → 提交 f19c0341，正文载门槛证据与 deepseek-pro 豁免原话）；推送顺序：先 main，后 tag（2026-12-02 约 02:27Z）。
- main 以快进合入候选，没有压缩。
