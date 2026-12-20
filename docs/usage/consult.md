---
read_when: 多席只读会审、会审席位记录、审计席测试协议
---
# 会审

> [使用手册](../usage.md)

## 先看这里

| 要做的事 | 最常用的写法 | 细节在 |
|---|---|---|
| 召集一场只读会审 | `wao consult run brief.md --seats a,b`（MCP `run_consult` 创建） | 场景 4d「怎么发起」 |
| 审查要机读结论 | `--fields Q1=PASS,PASS_WITH_NOTES,FIX_FIRST`，任务书第一题写 `Q1:` | 「结论字段」 |
| 预算到期，席位还在跑 | `wao consult wait <consultId> --until-settled` | 「等待」 |
| 读某席原文 | `wao consult show <consultId> --seat <agentId>`（MCP 按席分页） | 「怎么发起」「MCP `run_consult`」 |
| 下一轮接着审 | `--follows <consultId>`；回执里的 `resumeOff` 怎么处理 | 「续接上一轮的会话」 |
| 席位要跑派发族测试 | 任务书写明 `WAO_ALLOW_NESTED_DISPATCH=1` 的具体命令 | 场景 4e |
| 登记会审记录 | `wao stage 2 --task "<任务>" --panel-seats a,b`（交付验收用 `4`；不组席用 `--panel-skip-reason`） | 「三席会审记录」 |

## 场景 4d：多席只读会审（wao consult）

`consult run` 一个动作召集多席只读咨询：机械扇出、收集、并列呈现（council-diff）。WAO 不做语义合成——不汇总意见、不裁分歧；接受、取舍与判断都在 Lead。

### 怎么发起

```powershell
# brief = 共享任务书（编号问题 Q1..Qn + 输出格式契约），逐字节发给每席
npm run cli -- consult run brief.md --seats a,b,c

# 每席视角片段（答题姿势 2-3 句：差异化资产 + 自测问题，给角度不给结论；原样拼在该席 prompt 尾部）
# 头脑风暴：任务书只给问题、约束与已知事实，不给倾向答案；可列多方案与取舍
npm run cli -- consult run brief.md --seats a,b --perspective a=persp-a.md --perspective b=persp-b.md

# 闭集结论字段（声明即合同，见下文"结论字段"）
npm run cli -- consult run brief.md --seats a,b --fields Q1=PASS,PASS_WITH_NOTES,FIX_FIRST

# 黄牌核查：被审 run 的作者是否在席位清单（advisory，不拦截）
npm run cli -- consult run brief.md --seats a,b --reviewed-run <runId>

# 下一轮：接上一场会审。方案会审没有被审 run，靠它串起同一对象的多轮（各席续接自己的会话，见下文）
npm run cli -- consult run brief.md --seats a,b --follows <consultId>

# 从组记录重渲染（只读；扇出后即可读）
npm run cli -- consult show <consultId> --format json

# 预算到期后接着等（可反复调用）；或一直等到每个已派发席位收口（与 --wait-ms 互斥）
npm run cli -- consult wait <consultId>
npm run cli -- consult wait <consultId> --until-settled

# 取原文：一席写进文件；或每席终稿各一个文件（DIR/<agentId>.md，目录自动建；与 --seat/--out 互斥）
npm run cli -- consult show <consultId> --seat a --out a.md
npm run cli -- consult show <consultId> --out-dir final/
```

### 结果怎么读

**状态两维独立**：每席 `runState`（转录真值：pending/running/completed/failed/…；超时、缺席是观察事实，不改写为失败）×`formatState`（structured / partial / unstructured / empty——`completed` + `unstructured` 合法，malformed 不惩罚）。半结构化回复（某问藏在散文里）不做句子级切分，整段原文进未归类区。

**不变式（机器守卫钉住）**：① 零信息损失——每席回复按问题锚点（行首 `## Q1` / `Q1:` 形）只分组，不摘要、不截断、不重排隐藏，开场 + 按原顺序的归组块 + 未归类拼接逐字节等于原文（默认文本按 brief 的题号展示，席位多写的题号只在结构化结果与原文出口里）；② 标记即提示——闭集字段值不同只标"字段值不同(Qn)"，永不输出"一致/分歧"类结论；③ malformed 零自动重发——格式不合格只是观察事实，WAO 不替 Lead 重问。

### 结论字段（声明即合同）

要机械可读的结论，就声明闭集字段 `--fields Q1=PASS,PASS_WITH_NOTES,FIX_FIRST`（MCP `fields: {"Q1": ["PASS","PASS_WITH_NOTES","FIX_FIRST"]}`），并把任务书第一题写成 `Q1:` 结论题。WAO 在每席提示词末尾（固定会审合同之后）追加格式行：每个 `Qn` 单独一行写 `Qn: <值>`，值取自闭集。键写 `Q1`、`Q2`（不带前导零），每键至少一个候选值，候选值只由文字（含中文）、数字、`_` 与 `-` 组成——一项不合格整次拒绝、零派发。取值只认紧跟：值紧跟该块 `Qn` 锚点（中间只允许空白含换行、`*` / `**` 与反引号；标题形 `## Q1` 可带分隔符、允许换行），且单独成词（前后不紧跟文字、数字、`_` 或 `-`）；值大小写敏感；"Q1: 不是 PASS"这类记未填，同一 `Qn` 多块的有效值不同也记未填。结论并列在回执 `fieldValues`，不出结论词。

候选值的含义由任务书定，WAO 不解释；用上面这组时怎么给，见下文「审查口径与轮次」。

### 审查口径与轮次

固定会审合同（原文是 `src/application/consultService.js` 的 `CONSULT_SEAT_CONTRACT_TEXT`）要求以全局为重、边缘问题标【边缘】，必改写清改哪里、怎么改、为什么与要避开的坑，只跑定向测试。方案会审与交付会审最好不共用同一席的同一会话：参与定方案的会话再审交付，独立性会打折扣。首轮任务书写明必改口径：必改（用上面那组结论字段时即 `FIX_FIRST`）只给不修就不能合入的问题——正确性、安全、数据——并附现实触发场景；外观、措辞、单处排版这类记备注（`PASS_WITH_NOTES`）。一席判必改不自动等于拦下：修不修、照哪种改法修、再审与否（轮数没有上限）由 Lead 按必要性和 ROI 判断，倾向治根；先治标时在任务书或台账写明理由。轮次由 WAO 算（只在 `src/application/consultRound.js`）：交付会审按被审 run 所在谱系计（被审转录读不出时记 `roundMayBeLow`），`--follows`（MCP `follows`）声明"这是那一场的下一轮"，两者取大。第 2 轮起每轮，开始时、结果与 MCP 回执带一句轮数提醒和 `round`，请 Lead 掂量，不改结论与退出码；原文出口（`consult show --seat` / `--out-dir`、按席分页）不带。

### 等待

等待预算 `--wait-timeout` 默认 600000ms（范围 180000..600000，consult 自己的等待域）。预算到期只是不再等，席位照跑——`budgetExpired` 或空回执**不等于零输出**。扇出一完成，`consult run` 就在 stderr 报出 `consultId` 与各席 runId，以及 `consult show` / `consult wait` 的参数片段（调用时显式给过的 `--cwd` / `--run-dir` 会带进去），前面加 `wao` 照抄即可。

- `consult wait <consultId>`：接着等，各席到终态或窗口到期即返回（缺省 270000ms），可反复调用。
- `consult wait <consultId> --until-settled`：等到每个已派发席位的 run 收口，收口判定同 `runs wait --until-settled`（见 `wao manual supervise "等待到收口"`）。按组记录顺序**逐席串行**：前一席收口才查下一席，任一席未收口（证明成立、报警、冲突、不可信或中断）就点名该席与 runId 并退出，后面的不再查。退出码：0 全部收口、3 事实无法收口、4 副本冲突、5 `runner_unproven`、130 中断；会审等待没有定时叫醒与 attention，没有退出 6。没有 runId 的席位（派发未成立）不等，所以全组都没派发也可能返回 0——仍要看席位结果。
- `consult show <consultId>`（MCP `run_consult {consultId}`）按当前转录重新推导，零派发。

要窗口内交付，就在任务书里限工作量（不跑测试、限命令数），代价是自查深度。

### 席位合同与只读

每席 prompt 尾部始终带**席位级固定会审合同**（禁实现、禁派发）；控制面另注入只读执行合同（文件边界由它管）。**只读违规自动判 FAIL**：只读观察在席位隔离树内看到写入，该席意见即判 FAIL，不改写 run 的自然终态。看它要用 `consult show <consultId> --format json` 的 `seats[].readOnlyViolation`（由转录重算）或 MCP 回执；组记录文件与默认文本输出都不显示。系统临时目录里的实验文件不算；未上报的写入（如 shell 重定向）不计数。隔离兜住的是默认工作目录，显式写源仓路径挡不挡得住取决于车道的写入限制。

### 续接上一轮的会话

机制见 `docs/02-architecture.md` §4.10「会审席谱系续接」。每席默认续接自己上一轮的 provider 会话，条件是 `--follows <consultId>`（MCP `follows`）那场记录里该席那一轮仍可续接：是该席会话的最后一轮、终态、有 provider 会话绑定。终态不限 `completed`——`failed` / `timed_out` / `aborted` 只要会话确实建立过就接回同一会话（不看上次为什么失败）；"确实建立过"要有 native 会话 id（`proc_<pid>` 进程占位只在父轮未完成时不算），会话没建立过就开新一代，回执的 `resumeOff` 写明原因（`parent_has_no_provider_session`）。终态后的收尾完成事实（`run.cleanup_done` / `run.cleanup_error`）落下才算清理做完：刚结束还没落下 → `busy`（会话保留）；早已安静仍没有它 → `aborted` 看停止是否已核验（未核验才 `parent_stop_unverified`），其余放行。整场共用会审开始时冻结的目标 HEAD（`targetSha`）；键、槽与克隆认仓库主检出——同一仓库换工作树仍接回同一会话，目标 SHA 与派发目录仍取自发起的树；走谱系路由的席位在 WAO 运行目录下的私有克隆（`<run-dir>/.consult-lineage/clones/…`）里按它跑，跑完不删。克隆不在项目仓库里，不给项目添文件、不写它的 Git 元数据。续接轮只追加一条消息（两版提交 SHA、重读要求、本轮简报）。克隆由 `wao worktree reclaim` 的 `lineageClones` 项回收（条件与保留原因见 `wao manual maintenance`）。

每席回执二选一：`resumedFrom {runId, consultId, round}`——后端确认接回同一会话才有；否则 `resumeOff {reason}`。`reason` 闭集分两组（`src/application/consultLineage.js` 的 `CONSULT_NEW_SESSION_REASONS` 与 `CONSULT_NO_SESSION_REASONS`，MCP 回执 schema 与它们同源）：

- 走新会话路径的原因：`fresh_requested`、`no_parent_round`、`parent_stop_unverified`、`parent_not_last_round`、`parent_missing_target_sha`、`parent_has_no_provider_session`、`backend_unsupported`、`claude_token_mode_off`、`session_unaddressable`、`slot_unusable`、`generation_retired`、`identity_unresolved`、`workspace_unresolved`、`frozen_head_unavailable`、`clone_unusable`
- 没有可报告的会话关系：`busy`、`parent_superseded`、`resume_uncertain`、`dispatch_failed`、`resume_awaiting_confirmation`、`resume_rejected`、`resume_unconfirmed`

走新会话路径时，该席是否真的启动了，看转录里有没有它绑定的 `session.created`。`fresh_requested` 来自 `--fresh` / `fresh:true`；`no_parent_round` 是没给 follows，或该席不在那场记录里；`parent_not_last_round` 是槽里没有这个父轮的认领证据；`claude_token_mode_off` 是 claude-code 没有长期令牌；`slot_unusable` 是槽记录损坏或克隆被动过，弃档换代；`generation_retired` 是这一代已回收；`clone_unusable` 是谱系克隆证明、更新或首次建立失败：原目录保留，换代成功就在新路径新开（组记录另写 `cloneUpdateReason`），首次建不出则退回普通只读派发。

各原因怎么处理（`resume_uncertain` 的细因看 CLI `consult show <consultId> --format json` 的 `seats[].routeReason`，组记录里也有，MCP 回执不带；`busy` 与 `parent_superseded` 没有细因）：

- `busy`（**不派发**）：父轮或它的另一个跟随者已认领该席、还没收口（含已认领但转录还没出现）；回执不说占着的是谁。等一会儿保留原 `follows` 重发，`--seats` 只列返回 `busy` 的席位：占位的一方收口后，父轮仍可续就续上（另一方确认没启动时认领会撤回；转录读不出或已有启动证据时认领保留）；若得到 `parent_superseded`，再按下一条改跟。
- `parent_superseded`（**不派发**）：父轮已被后一轮认领且那一轮已终态（即使那一代已回收退役），改 follows 那一轮——从你知道的会审记录里找认领了该席的那一场，`--seats` 同样只列受影响的席位。
- `resume_uncertain`（**不派发**）：归属或写入拿不准。存储、锁、写入类细因（如槽读不出的 `slot_io_error`、`slot_store_unavailable`、`slot_lock_failed`、`slot_write_uncertain`）与共享根目录是链接（run-dir 下 `.consult-lineage` 或 `clones`，`clone_root_link`）`--fresh` 也绕不过，先修存储或路径；上一代克隆目录（或其 `.git`）是链接（也记 `clone_root_link`）时普通续接零派发，Lead 判断后可用 `--fresh` 新开一代（换新路径，旧链接留着排查）；旧式 `session.created` 有两个以上不同会话 id（视为绑定损坏）时，Lead 确认可弃用原谱系，再用 `--fresh` 重发。只重发受影响的席位，别整组重发。
- 不派发三种的 `runState` 是 `not_dispatched`，WAO 不自动重发。
- `dispatch_failed`：派发没成，重读也保留。
- `resume_awaiting_confirmation`：已派发续接，后端还没确认；`consult show` 再读会更新。
- `resume_rejected`：后端拒绝或失败、没有确认续接；本轮结果可读，但不算续接成功。
- `resume_unconfirmed`：续接是否成功未获证明（含绑定损坏、会话 id 不一致、转录读不出），该席可能还在跑。先看它的 `runState`：仍在跑就继续观察；`missing`（转录读不到）先排查转录；转录可读就照常用本轮结果。
- 这两种要重开，只对受影响的席位加 `--fresh` 重发。

### 新支与降级席位

`--fresh` / `fresh:true` 对每席开新支，之后 follows 这场的下一轮接这条新支。`providerSessionRelation` 取 `resumed_own` / `fresh` / `unknown`（判定见架构 §4.10）；`sessionIndependence` 只在每席都按新会话模式启动时写"全部已按新会话模式启动"，否则如实说明。降级席位（后端不支持、令牌缺失等）走普通只读派发，不带复用信封，也不捡回席位自己的 `lead_workspace` 策略。转录绑定了会审谱系的席位，`resume` 不重放（恢复身份证明不了），要重开就重发这一轮。

### 组记录与独立性

每次扇出后即在 `<项目根>/.wao/runs/consults/<consultId>.json`（默认路径）落一份组记录（席位-runId 映射，意见到决策的回链锚点，供 decisions/declare 引用），收集结束后覆盖为完整观察；链接工作树时落主工作树。组记录不写 `runs/`（防 metrics 聚合双计）、不写认证台账、不产生任何 delivery 事件。席位子 run 是普通只读 run（`readOnly` 声明 + 强制隔离），回复正文的唯一权威在各 run 转录，经 runId 回链。呈现尾部附独立性三块砖（厂族 / 非作者 / 会话独立性），都是 advisory 事实、不下结论：厂族直读 registry 原始字段（`backend` + `model.providerID`），不做族系归类；会话独立性按席写 `providerSessionRelation`，旧记录没有路由事实显示"未提供"。

### 名字与车道规则

结果与 MCP 回执带 `label`（`[席位A+席位B] <任务书标题>`，随组记录保存）；开始时 stderr 打一行规则指针（条数与全文去向）、此刻各额度池高峰与每席一行车道事实，MCP 创建回执带 `laneRules`（回执超过 8 KiB 时去掉其中的此刻高峰快照并给原因；这是让回执贴近 8 KiB 目标的唯一降级手段，题目极多时回执仍可能超出），CLI `--format json` 结果也带。

## 场景 4e：审计席测试协议（WAO_ALLOW_NESTED_DISPATCH 命令级授权）

防向下派发门拒绝 worker 上下文里的一切向下派发，派发族测试（runDispatch / runManager 等直接构造 RunManager 的）在审计席（验收会审席、复核席）里会整片被拒。要真跑，走正式豁免口 `WAO_ALLOW_NESTED_DISPATCH=1`（`src/nestedDispatchGuard.js` 的设计内行为，env 标记臂与 cwd 臂都不拦截）。纪律（协议要求，机器面已配合加固）：

1. **Lead 授权、命令级作用域**：豁免只出现在审计任务书里的具体命令行，只作用于那一个子进程（POSIX shell：`WAO_ALLOW_NESTED_DISPATCH=1 npm run test:one -- test/run-lifecycle/runManager.test.js`；PowerShell：`cmd /c "set WAO_ALLOW_NESTED_DISPATCH=1&& npm run test:one -- test/run-lifecycle/runManager.test.js"`）；**绝不 setx、不进任何默认 env、不写进车道配置**——车道配置带它会被 `buildChildEnv` 具名拒绝（processBackend.js 注入拒收，大小写不敏感），继承与凭据路径的同名键一律剔除。
2. **审计回执四件证据**，缺一不可：命令原文 + brief 文件 SHA256（派发前 Lead 留档）；worker 横幅行（`[canonical] NOTE: … Lead 豁免 …`，证明豁免生效且如实报告）；verdict 行（`# pass N / # fail M` 原文）；报告路径（在 `os.tmpdir()` 下，**不得写进 worktree**——审计只读，落进去即越界写入）。
3. **豁免不旁路 busy/隔离**：席位仍是只读 run + 强制隔离，豁免只作用于防向下派发守卫的判定。
4. **协议外使用即事故**：在协议外观察到豁免被使用（例如 worker 自行启用），按安全事件上报 Owner——横幅行会如实打出豁免在场。

**审计任务书纪律**：给审计席（auditor/复核席）的任务书必须引用可机读锚点，禁止转述交付内容——最低四要素：受审 commit hash（或 runId）、比较基线（base commit）、受影响文件清单（或"git show 自行审阅"的指引）、测试证据所在提交。转述会让计划与实际内容混淆，审计者发现不了差异。

审计席位的 PATH 上常是 v24 的 node，定向测试一律走 `npm run test:one`，由它选对 Node 版本并配好子进程环境（怎么跑测试见 `docs/testing.md`）。

## 三席会审记录：`wao stage` panel 字段（advisory 非门禁）

发起会审的命令见上文「怎么发起」。方案（stage 2）与交付物验收（stage 4）可登记会审 panel 记录。要不要审、几席几轮由 Lead 判断（规则见 `SKILL.md`）；不审时登记理由：

```powershell
# 登记自报副审席位（registry 存在性校验；自报、未验证——评审旁证走 --artifacts 的转录文件）
npm run cli -- wao stage 2 --task "方案定稿" --panel-seats a,b --artifacts docs/plan.md
# 交付验收登记副审，并钉住被审 run 的作者（多个 runId 用逗号分隔，须与 --panel-seats 同给）
npm run cli -- wao stage 4 --task "交付验收" --panel-seats a,b --reviewed-run run_a,run_b
# 登记跳过理由（闭集码；与 --panel-seats 互斥，非法码 fail-fast）
npm run cli -- wao stage 4 --task "交付验收" --panel-skip-reason low_risk_small_task
# 裸跑查看 panel 分布 + skip 理由分布（pipeline 自省）
npm run cli -- wao stage --cwd <目标项目>
```

- 跳过理由闭集（SSOT：`src/waoStage.js` 的 `PANEL_SKIP_REASONS`）：`no_reviewer_available` / `low_risk_small_task` / `time_critical` / `owner_direct`。细节差异（如 provider 临时不可用）进 `--note`，不扩闭集。
- 组席与替补由 Lead 决定：副审席不可用、超时或无 verdict 时可换另一条车道，不阻断 dispatch；仅项目权威明令必审时停为 governance block，不得称 WAO control-plane failure。Lead 先自审方案和结果，意见不替代 Lead 裁定；必改口径见「审查口径与轮次」。
- 其余 stage（1/3/5/6）带 panel 参数 fail-fast（panel 字段只在方案（2）/交付物验收（4）登记）；同一 stage 允许多条记录，返工/窄复核照常再登记。
- 席位不声明角色，对抗性是派生事实：带 `--reviewed-run <runId>` 登记时，按当时的 registry 车道配置 × 被审 run 的 `run.started` 钉住作者——审者车道与作者车道不同 = 对抗前提成立；同车道 = 回避违反，大声提示（advisory，不阻断）。`--reviewed-run` 可给多个 runId（共同作者），只要有一位作者与某席同车道就报回避违反，其他作者缺证据不抹掉它；作者不可读或缺 `run.started` 时如实输出 unknown，不折叠成"无违反"。
- stage 2/4 落盘成功且无 panel 字段时，JSON 输出加性字段 `panelAdvisory`（未记录会审提示；exit 0 不变——非门禁）；stage 4 成功输出固定复述红线："评审意见是证据不是验收；`run_delivery_decide` 只由 Lead 调用"。panel 记录写进 STAGE 正文 frontmatter 与 `pipeline/map.md` 索引行第 5 列（无 panel 的旧行照常解析）。
- 会审就绪提示有两张面，数据源不同：
  - `wao onboarding` 的分级块：没有私有 `config/agents.json` 时按车道表（默认接线 + 当前环境探测，标题标"车道表"）；有且可读（或刚被 `--apply` 写入）时按本机注册表（生效条目 + 同一探测，标题标"本机注册表"，附指向 `wao doctor` 的一行）；读不出就退回车道表并注明，不阻塞主流程。
  - `wao doctor` 的 `panel_readiness` 检查恒为已配置面（你的 `config/agents.json` + doctor 既有探测，无效条目不计）：探测候选 ≤1 或已知族系不足两族时打印 INFO，三席且跨族才静默；registry 缺位按"未配置（跳过）"INFO；不计 DEGRADED、不改退出码。
- 分级：候选 = 全部有效行（任何车道都可任副审）；tier 按 ready 候选计数（探测口径，不声称已配齐）：三席（≥2）/ 两席（恰 1）/ 零候选；它只陈述能组几席，不是建议席数。已知族系不足两族时仍判三席，但附跨族系提示（doctor 不静默）。带 `dispatchHold` 的车道不算候选，连同暂停说明单列一行。`login_based` / `unknown` / `key_only_*` 不计入可用但如实展示（如"登录态未验证"）；族系是推断标签，展示专用、非契约。

## MCP `run_consult`（多席只读会审）

`run_consult` 与 CLI consult 同一 service（语义见场景 4d），三种用法：

- **创建** `{expectedWorkspaceRoot, brief, seats, perspectives?, fields?, reviewedRunId?, follows?, fresh?, waitMs?}`：`expectedWorkspaceRoot` 必填，是目标项目的 Git 工作树顶层（席位在各自的隔离树里执行）；`brief` 是内联文本（编号问题 Q1..Qn + 输出格式契约），MCP 面不接受文件路径；`perspectives` 同理内联（每席 `{agentId, text}`，只写"答题姿势"，不列期望结论）。服务端有界等待 `waitMs`（区间与缺省见生成层；`0` 合法 = 扇出后立即取观察快照）；到期是观察截止（席位照跑、状态如实 running、`budgetExpired:true`），永不杀进程、永不重发。返回机械回执 `view:"receipt"`：每席 `{runId, runState, formatState, chars, pages, textFinal, dispatchError?}`，零正文、零摘要、零预览（视角全文与组记录在 `recordPath`）；回执以 8 KiB 为目标（降级与例外见「名字与车道规则」）。任一席 malformed（纯散文即 `formatState:unstructured`）、缺席、派发失败或到期，都组装降级视图（部分成功），不中断其余席位。按席嵌套字段与三块砖（如 `bricks.runtimeFacts`）的完整形状，生成层只展开到类型，以 `src/mcp/tools/run_consult.js` 的输出 schema 为准。
- **读取** `{consultId}`：从该项目的组记录（与 CLI `--cwd <工作区>` 同一落点；扇出后即可读）重渲染同一回执形状，零派发、不碰派发通道；runState / formatState 按当前转录重导出。
- **按席分页** `{consultId, seat, page?}`：返回该席最终正文的一页（`view:"seatPage"`，`page` 默认 1）。每页整个响应 ≤12KiB（序列化 UTF-8 字节，含外壳与转义）；优先在行边界切页，单行超帽按码点硬切（不拆代理对）；各页按序拼接逐字节等于该席最终正文；每页带全文 `textSha256` 版本锚——跨页不一致说明正文在读取间隙变了，从第 1 页重读，不跨版本拼接；`textFinal:false`（非终态席）时分页边界会漂移。

**席位没到终态时的 `nextStep`**：有已派发、未终态、转录读得到的席位（有 runId、不在终态闭集、不是 `missing`）时，MCP 回执（创建与读取）带 `nextStep`：对这些席位反复 `run_await_result`，再按 consultId 重读（另带一条按 consultId 的 CLI 等待；席位 id 不出现，超长时改用不列 id 的版本；上限见 `wao manual supervise "等待到收口"`）。CLI 文本末尾加 `Next step:` 行（JSON 加 `nextStep`）：`wao consult wait <consultId> --until-settled`，再 `wao consult show <consultId>`。分页视图与全部终态都不带；`consult wait` 到期仍有席位在跑时 stderr 指向这一行；未终态席位全是 `missing` 或派发未成立时没有这一行，stderr 如实说明并指向 `consult show`。

**输入校验**（都在任何派发之前）：模式互斥（`consultId` 与创建字段同给即拒）；`seats` 逐个校验 registry 存在性，缺席、重复、视角席不在 seats 都指名拒绝；`waitMs` 与 `fields` 由 wire schema 与服务层共同校验（如 `Q0`、前导零、空候选、非法字符）；认证名单门开启时逐席检查，任一不合格整组零派发。创建的目标与组记录都以 `expectedWorkspaceRoot` 为准，不读缺省绑定与进程目录；读取与分页可用它指定项目，省略用缺省绑定，两者皆无即拒。之后的失败只回固定文案：创建是 `…before any seat was dispatched` 或 `…after seats were dispatched`（席位可能在跑，用 `lead_preflight` 的 `recentRuns` 找）；读取区分找不到记录与渲染失败。

**与 CLI 的对应**：`wao consult run <briefFile> --seats a,b …`（brief 走文件；`--wait-timeout` 即场景 4d 的总预算）与创建同一 service；`wao consult show <consultId>` 与读取同一重渲染内核，但保持全量渲染。参数与形状见生成层 `docs/surface/mcp-tools.md`。

`run_consult` 是 advisory 动作工具（会派出真实只读子 run 并写组记录），不是观察工具——不进 `availableDrilldowns` / `semanticNotes` 目录；扇出成功 ≠ 验收成功，判断权在 Lead。
