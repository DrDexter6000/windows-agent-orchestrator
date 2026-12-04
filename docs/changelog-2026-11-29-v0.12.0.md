# Changelog 2026-11-29 — v0.12.0 发版快照（v0.11.0 → v0.12.0）

> ⏳ **本文件是过程类别（Process Log）的时间冻结快照，不是现行契约源。**（分类标准：`docs/ssot.md` §1.4）
> 冻结日期：2026-11-29。发版依据与版本策略：`.wao/decisions/0038-semver-adoption-and-release-baseline.md`（维护者私有记录），0.x 的版本号映射与快照条款由 `.wao/decisions/0109-0x-version-bump-by-upgrade-action.md`（维护者私有记录）部分取代；发版动作：`docs/milestone-discipline.md` §9。
> 范围：tag `v0.11.0` → tag `v0.12.0`：第 140–161 批，决定 0131–0137（另有 0021、0042、0044、0064、0081、0082、0085、0087、0090、0097、0108、0112、0113、0124、0133、0135、0136 的修订或补记）。里程碑进度唯一权威：`docs/roadmap.md`；本文件只记发版时点的范围汇总与证据指针，不复制契约正文。发版门槛证据在打标后写入下文。

## 主题分组（按用户可感知的能力）

### 车道配置只有一个家

- 一条车道的全部仓库事实（四轴、默认接线、认证档位）只写在 `config/lanes.json`；私有 `config/agents.json` 只有两块：`laneOverrides`（键在场即启用，值是本机差异，顶层键整键替换）与自包含的 `agents`（永不合并）。任何路径的注册表都与本安装的车道表合成，caseId 恒为条目 id（决定 0136、0137，第 158a、160 批；TD-204、TD-387 关）。
- 模板 `config/agents.example.json` 与 `registry align` 退役；`wao onboarding --agent <车道> --apply` 只写核实过的本机值；旧格式注册表由迁移脚本转换，`install.ps1` 升级时自动执行。
- 默认接线里的两项放宽权限（claude-code 的 `--dangerously-skip-permissions`、deepseek-acp 的 `DSH_PERMISSION_MODE=danger-full-access`）随车道表到每台机器，本机用 `"args": []` / `"env": {}` 覆盖即可关掉。
- `registry validate` 与 `doctor` 对条目里写了 WAO 不读的键给提示：`src/registry.js` 按后端列出会读的键，每键注明谁读（第 161 批，TD-388 关）。

### Owner 看板 v2

- 每个运行目录一个常驻只读看板，覆盖目录里的全部项目：`wao dashboard` 复用或拉起实例，`status` / `stop` / `restart`；浏览器凭一次性启动码换会话令牌（决定 0131，第 140–145b 批）。
- `/v2` 界面：Overview、Workers、Attention 三页，中英文；Workers 侧栏的 Activity、Deliverable、Brief 页签，Activity 经 `/api/worker/stream` 实时接收，连不上退回 5 秒轮询（决定 0132，第 143b–144 批）。
- 旧界面与 `runs dashboard --web` 退役（第 145a 批，TD-355 关）；MCP `run_dispatch` 多一个可选的 `taskType:"image"`。

### 派发与续修

- 带交付的后台派发缺省可续（`continuable` 三态；自动没开成时结果带 `continuableOff` 原因；决定 0133，第 154 批）。
- 派发与会审的结果带派发那一刻的 Owner 车道规则与各额度池高峰（`laneRules`），以及给后台任务命名的 `label`（决定 0134，第 156 批，TD-384 关）。
- worker 在任务正文末尾看到 WAO 将跑的交付验证命令（第 157 批，TD-386 关）；会审的审查范围与第三轮提醒（第 155 批，TD-385 关）；会审轮数不设上限，是否再审由 Lead 判断。
- `consult wait` 多给编号时明确报错，不再只等第一个（本版发版提交）。

### 车道与画像

- 新增 `sonnet` 车道（Claude Sonnet 5.5，claude-code，effort xhigh；第 149 批）；glm-pro 车道换回 GLM-5.3（GLM-5.4 额度消耗太高）。
- 画像记各车道的高峰时段（`peak`）与共用额度池（`quotaPool`）（第 152、153 批）；手写的待复核标记 `reviewPending` 退役，待复核只看 `ratedAgainst` 与车道表是否一致；Owner 规则至多 8 条、合计至多 1000 字（决定 0135，第 159 批）。

### 运行收口、隔离与回收

- 每批收尾是合入 → 每轮裁决 → 回收；`lead_preflight` 的待收口事项改为全量计数（第 147 批）。
- 写入意图在写入完成前上报，越界写记录目的地、落点与越界层级；重启后 `runs settle` 对取不出本机 pid 的会话，以开机晚于最后活动作反证（第 148、151 批，TD-348、TD-361、TD-372、TD-373 关）。
- worker 合同只按自己的 pid 停进程；owner 心跳停了时提示先干跑 `runs settle`（第 149 批）。
- 删树不跟进目录链接，回收脏树前备份内容，lineage-close 与回收共用一条漂移规则（第 150 批，TD-374、TD-375 关）。

## 升级须知

- **要动手**：升级前停掉本安装的 WAO 进程（MCP 服务、后台 runner、daemon）。重跑 `install.ps1` 会先查进程，再把旧格式的 `config/agents.json` 迁成两块，原文件逐字节备份成同目录的 `agents.json.bak-<时间>`。手工升级的，拉取后先运行 `node scripts/wao-node.cjs scripts/migration/registry-lane-overrides.mjs` 预览，再加 `--apply`，然后 `npm ci`。不迁移的注册表会被以 `registry_migration_required` 拒绝。
- **要知道**：claude-code 车道默认带 `--dangerously-skip-permissions`，deepseek 车道默认 `DSH_PERMISSION_MODE=danger-full-access`。要保留权限提示或沙箱的机器，在 `laneOverrides.<车道>` 写 `"args": []` 或 `"env": {}`（deepseek 另需修目录权限，见 `docs/usage/lanes.md`「deepseek 车道的目录权限前提」）。
- **要动手**：kimi 车道 onboarding 不能替你启用——先拉起 serve，再在 `laneOverrides.kimi` 写 `serveUrl`。
- **要动手**：重启所有 MCP 宿主，包括 ZCode 桌面版（关窗口只是缩到托盘，要从托盘退出）。旧进程读到新车道表会以 `lanes_merge_unavailable` 拒绝派发。
- **要动手**：本版之前用 `wao dashboard` 起的前台看板没有实例记录，新命令看不见也停不了它，关掉那个窗口即可；`runs dashboard --web` 已退役。
- 回滚到本版之前：先停 WAO 进程，再用迁移备份换回 `config/agents.json`；升级后跑过可靠性测试的，一并换回升级前自己备份的 `runs/reliability-summary.json`（caseId 换了形状）。

## 本次发版自带的变化

- package.json `version` 0.11.0 → 0.12.0（MINOR：旧格式注册表要迁移、默认权限接线变化、`wao dashboard` 改为常驻实例，宿主要改做法，决定 0109）。
- TD-368（daemon 去留，触发条件"下一次 MINOR 发版前复审"）：Lead 建议本版保留、发版后单开一批退役，Owner 2026-11-28 同意（"同意按以上计划修复之后发版"）。

## SSOT 核查（§9 第 0 步）

- 机械部分（dev/rel-0.12.0 上，2026-11-28）：`npm run map` 的"完全不可达""只经弱边可达"两栏为空；"只经中边可达"81 个（上一版 82 个），新面孔只有看板按文件名加载的 `src/owner-dashboard/v2/styles.css`，其余是按目录加载的夹具、playbook 与证据文件，不是孤儿。横切守卫组在修复后的提交上全过。
- 人工判断：按批次切四段，每段一份只读任务书、一场单席会审（deepseek-flash），四段都判 FIX_FIRST：
  - consult_202611282224577095sbyrs（第 140–145 批，看板）：必改 4 条——结果页与 `safeText.js` 拿已删的"非 Git 目录拒绝"当多行报错示例，排障页指向旧界面的 `envelope · error`，`installRoot.js` 注释仍写看板有 Git 检查。修复见 0d082266，另收维护页三处说明、看板服务文件头的令牌口径、两处指向已删 `runDashboardWeb` 的注释与决定 0132 的"32 条连接"。
  - consult_20261128222505689deciaz（第 147–151 批）：必改 5 条——决定 0124、0042、0113 没有记第 147–148 批的修订（门 5 重启放行、advisory 行尾指路、`expectedWorkspaceRoot` 与 50 条上限作废），README 参考车道仍写 9 条，架构 §4.6 的写入意图概括过宽。修复见 65dcbac0，另补决定 0085 的链接保留条件、维护页两处措辞、sonnet 在 onboarding 与排障页的名单、两处过时注释。
  - consult_20261128222513010pfzdnf（第 152–159 批）：必改 3 条——决定 0087 仍把已退役的 `reviewPending` 写成可写字段（认证规程叫巡检照 0087 改画像），认证规程的"只升级 harness 后解除"已无对象，TD-356 主体已被 0134 修掉、余下部分与 0097/0134 冲突。修复见 65dcbac0（TD-356 关），另收派发页、会审页、交付页的五处说明，SKILL 收尾规则只留骨架加指针，画像注释写明 Owner 规则的总预算，并给派发页手抄的 `continuableOff` 闭集加了从 `CONTINUABLE_OFF_REASONS` 派生的守卫。
  - consult_20261128230219815r7jasd（第 158a–161 批，车道表）：必改 5 条——结果页的 `registry validate` JSON 漏了 `infos`，车道页 deepseek 权限一节仍说"WAO 不替你选"（默认已放开），AGENT_ONBOARDING 的升级与回滚步骤没有注册表迁移，团队角色页与认证规程三处把注册表当车道事实的家，README 的 §4c 仍写"registry 模板"。修复见 9a907647，另收 `sessionReuse` 的生效条件、`{}` 启用的本机值提醒、模板残留措辞、`cwd` 写进 `laneOverrides.<车道>`、架构 §2.3 的读者清单、runner 拒绝文案只认 `sha256:<hex>`、`lanes.json` 注释改指针，以及 0108（由 0137 取代）、0136、0137、0044、0064、0081、0090 的状态或修订行。
- 对账中顺带发现并修掉：`consult wait` 多给的编号被静默忽略（64c14b0b）；TD-388 第一轮交付漏了控制面读的 `isolation`、`silentTimeout`、`tokenBudget`、`tokenBudgetMultiplier`，续修补上（真实注册表冒烟只报 astra 覆盖里 codex 本就不读的 `args`）。
- 新登记 TD-390（看板三处已知缺口：车道额度重置时间无数据、连续重试未合并、慢客户端背压只用假响应验证）。
- 判为不改：
  - 看板的手册说明与架构 §1 部分重述：架构写明"详细合同与命令见 docs/usage.md"，指针已锁定。
  - 决定 0131 第 142 批那行"与旧界面并存"：是带批次号的当时记录，退役写在同一决定的影响节；0131 已是 8190/8192 字节。
  - 派发回显行"Owner 规则见 lead_preflight 的 lanes.ownerRules"：仍然成立，CLI 在它之前已打印规则全文，改输出文案不值得放进发版。
  - 决定 0113 的"最老在前"按 runId 创建时刻排：补记写明了口径，代码不改。
  - 对 zcode、kimi 手写 `{}` 后 onboarding 只报"已启用"、不补本机值：车道页已提醒，`wao lanes` 的启用提示也会警告。
  - auditor 角色合同的【边缘】规则不补"写明触发条件与可能性"：第 155 批有意用压缩版（角色合同走命令行，`auditor.md` 有字节预算，测试钉住）；对账时一度补上，全量里 `consultRound.test.js` 红，已恢复原样。
  - 认证规程的 claude-code 行没记 sonnet：认证状态以认证台账为准，sonnet 本版发版门的 delta 认证已在台账（见下文证据）。

## reliability 豁免（Owner 具名，只对 v0.12.0）

- deepseek-pro：仍挂着 Owner 的暂停派发说明（“调试中，暂勿派发”），本版未派发、未探测。Lead 问本版是否豁免，Owner 原话（2026-11-29）：“v0.12.0 deepseek-pro 可豁免”。
- 状态是“豁免”，不是“通过”；不常驻，不沿用到下一版。

## 发版门槛证据（2026-11-28/29，本地实跑）

- 全量 `npm test`：
  - 第一次在 5270a7ee 上 406/407（920 秒）：`consultRound.test.js` 的 R155-A3 稳定失败（首轮与单跑都红）——对账时给 auditor 角色合同补的半句碰了第 155 批有意的压缩版，已恢复原样（ddd50d87）。
  - 第二次在 ddd50d87 上 **407/407 通过**（6 波，966 秒，其中 filesystem 波 581 秒；无隔离重跑，runs 守卫干净），插电（79%）。tag 指向的提交在它之上只加本节与下文记录（只改文档），按 `docs/testing.md` 只改文档那一行跑横切守卫组。
- surface 再生成（§9 第 3 步）：在 5270a7ee 上重跑 `npm run gen:surface` 与 `npm run gen:certification`，生成物与入库文件逐字节一致；其后的 ddd50d87 只恢复了 `config/roles/auditor.md`，不进生成层。
- `npm run reliability`：main 快进到 ddd50d87 后，从主检出逐车道跑（`--agent <lane>`，2026-11-28 23:57Z – 11-29 00:09Z），不并发：
  - sol、astra：certified（full，含越界写被 OS 沙箱拒绝的检查）。
  - glm-flash、glm-pro、kimi、deepseek-flash、opus、fable、sonnet：全过，评 conditional（delta 子集全过不产生 certified）。sonnet 是第一次进发版门。
  - deepseek-pro：挂着 Owner 的暂停派发说明，未跑（豁免见上节）。
- `npm run smoke`（主检出 ddd50d87，00:09Z）：claude-code PASS，codex PASS。smoke 不覆盖的后端，以上面各车道的 reliability 为真实运行时证据（`docs/milestone-discipline.md` §6.1）。
- 运行时：claude-code CLI 2.1.330。
- 1.0.0 额外门槛（§9 第 7 步）：不适用，本版仍是 0.x；TD-194 未关。
- 复现命令：`npm test`；`npm run reliability -- --agent <lane>`；`npm run smoke`；`npm run gen:surface`；`npm run gen:certification`；`git diff --shortstat v0.11.0 v0.12.0`；`git rev-list --count v0.11.0..v0.12.0`。

## 总量

119 个提交（含 v0.11.0 打标后的总量补记、发版提交、证据提交与豁免提交），329 个文件，+73,398 / −16,299 行（`git diff --shortstat v0.11.0 v0.12.0`）。

## 发版记录

- tag：`v0.12.0`（annotated，tag 对象 d6df2b0b → 提交 8fbb8db9，正文载门槛证据与 Owner 的豁免原话）；推送顺序：先 main，后 tag（2026-11-29 约 04:27Z）。
- main 以快进合入候选，没有压缩。
