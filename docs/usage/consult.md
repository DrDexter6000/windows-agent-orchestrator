---
read_when: 多席只读会审、会审席位记录、审计席测试协议
---
# 会审

> [使用手册](../usage.md)

## 场景 4d：多席只读会审（wao consult，决定 0039）

`consult run` 把召集一次多席只读咨询做成一个动作：机械扇出、收集、council-diff 并列呈现。WAO 不做语义合成——不汇总意见、不裁分歧；接受、取舍与判断都在 Lead。

```powershell
# brief 文件 = 共享任务书（编号问题 Q1..Qn + 输出格式契约），逐字节分发给每席
npm run cli -- consult run brief.md --seats a,b,c

# 带每席视角片段（答题姿势 2-3 句：差异化资产 + 自测问题；原样拼在该席 prompt 尾部）
npm run cli -- consult run brief.md --seats a,b --perspective a=persp-a.md --perspective b=persp-b.md

# 闭集字段比对（声明即合同：WAO 自动追加格式行；值紧跟锚点、多块异值记未填，不出结论词）
npm run cli -- consult run brief.md --seats a,b --fields Q1=A,B

# 黄牌核查：被审 run 的作者是否在席位清单（advisory，不拦截）
npm run cli -- consult run brief.md --seats a,b --reviewed-run <runId>

# 接上一场会审（方案会审没有被审 run 时，用它串起同一对象的多轮）
npm run cli -- consult run brief.md --seats a,b --follows <consultId>

# 从组记录重渲染（只读；扇出后即可读）
npm run cli -- consult show <consultId> --format json

# 等待预算到期后接着等（可反复调用）
npm run cli -- consult wait <consultId>

# 一直等到每个已派发席位都收口才返回（与 --wait-ms 互斥；退出码见下文）
npm run cli -- consult wait <consultId> --until-settled

# 取一席的完整原文写进文件
npm run cli -- consult show <consultId> --seat a --out a.md

# 每席完整终稿各写一个文件（DIR/<agentId>.md，目录不存在就建；与 --seat/--out 互斥）
npm run cli -- consult show <consultId> --out-dir final/
```

**状态两维独立**：每席 `runState`（transcript 真值：pending/running/completed/
failed/…；超时/缺席是观察事实，不改写为失败）× `formatState`（structured /
partial / unstructured / empty——`completed` + `unstructured` 是合法组合，
malformed 不惩罚）。半结构化回复（某问藏在散文里）不做句子级切分，按整段原文
兜底进未归类区。

**不变式承诺（机器守卫钉住）**：① 零信息损失——每席回复按问题锚点（行首
`## Q1` / `Q1:` 形）只分组、不摘要、不截断、不重排隐藏，归组块+开场+未归类
三块拼接逐字节等于原文；② 标记即提示——闭集字段值不同仅标"字段值不同(Qn)"，
工具永不输出"一致/分歧"类结论；③ malformed 零自动重发——格式不合格只是观察
事实，WAO 绝不替 Lead 重问。

**审查口径与轮次**：每席固定会审合同带一句审查口径——以全局为重，边缘或概率极小的问题可以提，但要在条首标【边缘】并写明触发条件与可能性。会审轮数没有上限：再审与否由 Lead 独立思考、客观判断必要性和 ROI；第 3 轮起的提醒是请 Lead 掂量，不是上限。轮次由 WAO 算（算法只在 `src/application/consultRound.js`）：交付会审按被审 run 所在谱系计，被审转录读不出时记 `roundMayBeLow`；`--follows <consultId>`（MCP `follows`）声明"这是那一场的下一轮"，两者取大。第 3 轮起，开始时、结果与 MCP 回执带 Owner 原话提醒和 `round`，不改结论与退出码。`consult show --seat` / `--out-dir` 与按席分页是原文出口，不带提醒。

**默认续接上一轮的 provider 会话（第 163 批，TD-371；合同见 `docs/02-architecture.md` §4.10）**：每席默认在自己上一轮的 provider 会话上续接（省 token、提高缓存命中）。续接只在 `--follows <consultId>`（MCP `follows`）那场记录里该席位的那一轮仍可续接时发生：它必须是该席位会话的最后一轮、终态 `completed`、停止已核验、有 provider 会话绑定。会审开始时把目标项目证明为 Git 顶层并冻结它的 HEAD 为 `targetSha`（整场所有席位共用，进回执与组记录）；每席在 WAO 自己目录里的私有克隆（`<run-dir>/.consult-lineage/clones/consult-<key16>-b<代数>`）里按它跑，跑完不删。克隆不在项目仓库里：项目不会多出目录或未跟踪文件，也不写它的 Git 元数据。建克隆前若 run-dir 下的 `.consult-lineage`、`clones` 或克隆目录本身是链接，整席不派发（`resume_uncertain`，记录原因 `clone_root_link`）。目标项目在 MCP 入口证明一次，服务层不再证。续接轮只追加一条新消息（两版提交 SHA、重读要求、本轮简报），不重发旧简报与旧答复。

每席回执二选一：`resumedFrom {runId, consultId, round}`——只在后端确认接回同一会话后才有；否则 `resumeOff {reason}`。`reason` 闭集（MCP 回执的 schema 与它同源）：
- 已按新会话模式启动：`fresh_requested`（显式 `--fresh` / `fresh:true`）、`no_parent_round`（没 `follows`，或该席不在那场记录里）、`parent_not_completed`、`parent_stop_unverified`、`parent_not_last_round`（槽里没有这个父轮的认领证据）、`parent_missing_target_sha`、`parent_has_no_provider_session`、`backend_unsupported`、`claude_token_mode_off`（claude-code 没有长期令牌）、`session_unaddressable`、`slot_unusable`（槽记录损坏或克隆被动过：弃档换代）、`generation_retired`（这一代已被回收）、`identity_unresolved`、`workspace_unresolved`、`frozen_head_unavailable`、`clone_unusable`（克隆证明或更新失败：原目录保留、新路径新开，组记录另写 `cloneUpdateReason`）。
- 没有可报告的会话关系：`busy`、`parent_superseded`、`resume_uncertain`（这三种**不派发**，`runState:not_dispatched`，不自动重发）、`dispatch_failed`、`resume_awaiting_confirmation`（已派发续接，后端还没确认；`consult show` 再读会更新）、`resume_rejected`、`resume_unconfirmed`。

`providerSessionRelation` 对应写 `resumed_own` / `fresh` / `unknown`；`sessionIndependence` 只在每席都已按新会话模式启动时写"全部已按新会话模式启动"，否则如实说明。不派发三种的处置：`busy`——父轮或它的另一个跟随者还在跑，等它收口再发；`parent_superseded`——父轮已被后一轮续过，改为 follows 那一轮；`resume_uncertain`——归属或写入拿不准，Lead 判断后用 `--fresh` 重开。`--fresh` / `fresh:true` 对每席开新支，之后 follows 这场会审的下一轮接这条新支。另外几条：槽读不出（权限等 I/O 错）→ 零派发 `resume_uncertain`（记录原因 `slot_io_error`），只有槽记录损坏才按 `slot_unusable` 换代；旧式 `session.created` 有两个以上互不相同的会话 id 视为绑定损坏（`resume_uncertain`），不取最后一条；跟随已被续过的父轮一律 `parent_superseded`，即使那一代已被回收退役；降级席位（后端不支持、令牌缺失等）走普通只读派发，不带复用信封，也不会捡回席位自己的 `lead_workspace` 策略，`providerSessionRelation` 只在转录里有该席绑定的 `session.created` 时才是 `fresh`、否则 `unknown`，重读也保留 `dispatch_failed`。`runs resume` 不重放这类席位（恢复身份证明不了），要重开请重发这一轮。

谱系克隆由 `wao worktree reclaim` 的 `lineageClones` 项回收（直接扫 run-dir 下的克隆目录，与源仓无关），条件、保留原因与 apply 见 `wao manual maintenance`。

**名字与车道规则（决定 0134）**：结果与 MCP 回执带 `label`（`[席位A+席位B] <任务书标题>`，随组记录保存）；开始时 stderr 打一次车道规则、每席一行车道事实，MCP 创建回执带 `laneRules`（放不下 8 KiB 时换成带原因的 `rules: null`），CLI `--format json` 结果也带。

**审查会审的结论字段（决定 0128"声明即合同"）**：要每席给出机械可读的结论，
照抄这套写法——声明闭集字段 `fields: {"Q1": ["PASS","PASS_WITH_NOTES","FIX_FIRST"]}`
（CLI：`--fields Q1=PASS,PASS_WITH_NOTES,FIX_FIRST`），并把任务书第一题写成
`Q1:` 结论题。声明后 WAO 自动在每席提示词末尾、固定会审合同之后追加格式行：
每个 `Qn` 单独起一行写成 `Qn: <值>`，值取自声明的闭集。键写成 `Q1`、`Q2`（不
带前导零），每个键至少一个候选值；候选值只由文字（含中文）、数字、`_` 与 `-`
组成——有一项不合格即整次拒绝、零派发。取值只认紧跟：值必须紧跟该块 `Qn` 锚点
（中间只允许空白含换行、`*` 或 `**` 与反引号；标题形 `## Q1` 可带分隔符、允许
换行），且单独成词（前后不紧跟文字、数字、`_` 或 `-`），"Q1: 不是 PASS"这类句
式记未填；同一 `Qn` 多块取值不同也记未填。结论并列呈现在回执 `fieldValues`
（仍只标"字段值不同"，不出结论词）。

**组记录**：每次扇出后即在 `<项目根>/.wao/runs/consults/<consultId>.json` 落一份
组记录（席位-runId 映射，是意见到决策的回链锚点，供 decisions/declare 引用），
收集结束后覆盖为完整观察。链接工作树时落主工作树（决定 0111）。组记录不写 `runs/`
（防 metrics 聚合双计）、不写认证
台账、不产生任何 delivery 事件。席位子 run 本身是普通只读 run（`readOnly` 声明
+ 强制隔离），回复正文的唯一权威在各 run transcript，经 runId 回链。呈现尾部附
独立性三块砖事实表（厂族 / 非作者 / 会话独立性），全部 advisory、不下独立性
结论：厂族砖直读 registry 原始字段（`backend` + `provider` 标识：
`model.providerID`），不做族系归类判断
（判断权在 Lead）；会话独立性按席位如实写 `providerSessionRelation`（`resumed_own|fresh|unknown`，见上文续接段），没有路由事实的旧记录仍显示"未提供"。

**席位比预算慢时**：等待预算最长 10 分钟（`--wait-timeout` 默认 600000ms，范围
180000..600000，consult 自己的等待域，与 `runs wait` 的区间无关），席位可能较慢、预算留足（快慢特性见车道画像）。预算到期只是
不再等，席位照跑——`budgetExpired` 或空回执**不等于零输出**。扇出一完成，
`consult run` 就在 stderr 报出 `consultId` 与各席 runId：`consult wait
<consultId>` 接着等（各席到终态或窗口到期即返回，缺省 270000ms，可反复调用），
`consult wait <consultId> --until-settled` 等到每个已派发席位的 run 收口才返回
（收口判定与退出码同 `runs wait --until-settled`，见 `wao manual supervise "等待到收口"`，
含退出码 5 `runner_unproven`，点名席位与 runId。席位按组记录顺序**逐席串行等待**：前一席收口才检查下一席；任一席未收口（证明成立、报警、冲突、不可信或中断）
命令即退出，后面的席位不再检查，不是并行轮询；无 runId 的席位——派发
未成立——不等；未收口席位在 stderr 点名），
`consult show
<consultId>`（MCP 面：`run_consult {consultId}`）按当前转录重新推导，零派发。
要求窗口内交付，就在任务书里限制工作量（不跑测试、限命令数），代价是席位
自查深度，取舍归 Lead。每席 prompt 尾部始终带**席位级固定会审合同**（禁实现、
禁派发）；席位还收到控制面的只读执行合同（文件边界由它管）。**只读席位违规
自动判 FAIL**：只读观察投影在席位隔离树内观察到写入即该席意见判 FAIL
（`readOnlyViolation` 字段，记录与 `consult show` 可见）；不改写席位 run 的
自然终态；写在系统临时目录里的实验文件不算违规；未上报的写入（如 shell 重定向）
不计数——worktree 隔离仍是兜底。

## 场景 4e：审计席测试协议（WAO_ALLOW_NESTED_DISPATCH 命令级授权）

决定 0047 的防向下派发门拒绝 worker 上下文里的一切向下派发，因此派发族测试
（runDispatch / runManager 等直接构造 RunManager 的测试）在审计席位（验收会审
席、复核席）里会被整片拒绝。审计席位要在 worker 上下文里真跑这些测试，走正式
豁免口：`WAO_ALLOW_NESTED_DISPATCH=1`（`src/nestedDispatchGuard.js` 的设计内
行为，两臂全免——env 标记臂与 cwd 臂都不拦截）。约束如下：

**授权纪律（全部是协议要求，机器面已配合加固）**：

1. **Lead 授权、命令级作用域**：豁免只出现在审计任务 prompt 里的具体命令行
   （`WAO_ALLOW_NESTED_DISPATCH=1 npm run test:one -- test/run-lifecycle/runManager.test.js`
   形态），**绝不 setx、绝不进任何默认 env、绝不写进车道配置**——车道配置
   携带它会被 `buildChildEnv` 具名拒绝（processBackend.js 注入拒收，大小写
   不敏感），继承/凭据路径同名键一律剔除。
2. **审计回执最小证据块（四元组）**，缺一不可、可机查：
   - 命令原文 + brief 文件 SHA256（派发前 Lead 侧留档）；
   - worker 横幅行（`[canonical] NOTE: … Lead 豁免 …`——证明豁免确实生效且
     被如实报告）；
   - verdict 行（`# pass N / # fail M` 汇总行原文）；
   - 报告路径（必须 `os.tmpdir()` 之下，**禁止写进 worktree**——审计是只读
     角色，worktree 里落文件=越界写入）。
3. **豁免不旁路 busy/隔离**：席位仍是只读 run + 强制隔离，豁免只作用于
   防向下派发守卫的判定。
4. **协议外使用即事故**：任何在协议外观察到豁免被使用的场合（例如 worker
   自助启用），按安全事件上报 Owner——横幅行会如实打出豁免在场事实。

**审计任务书纪律**：给审计席（auditor/复核席）的任务书必须引用可机读锚点，禁止
转述交付内容——最低四要素：受审 commit hash（或 runId）、比较基线（base commit）、
受影响文件清单（或"git show 自行审阅"的指引）、测试证据所在提交。转述会让计划与
实际内容混淆，审计者发现不了差异。

审计席位的 PATH 上常是 v24 的 node，定向测试一律走 `npm run test:one`，由它
选对 Node 版本并配好子进程环境（怎么跑测试见 `docs/testing.md`）。

## 三席会审记录：`wao stage` panel 字段（决策 0023，advisory 非门禁）

方案（stage 2）与交付物验收（stage 4）可登记会审 panel 记录。组席规则见 `SKILL.md`；强烈推荐但非强制，跳过需登记显式理由：

```powershell
# 登记自报副审席位（registry 存在性校验；自报、未验证——评审旁证走 --artifacts 的转录文件）
npm run cli -- wao stage 2 --task "方案定稿" --panel-seats a,b --artifacts docs/plan.md
# 登记跳过理由（闭集码；与 --panel-seats 互斥，非法码 fail-fast）
npm run cli -- wao stage 4 --task "交付验收" --panel-skip-reason low_risk_small_task
# 裸跑查看 panel 分布 + skip 理由分布（pipeline 自省）
npm run cli -- wao stage --cwd <目标项目>
```

- 跳过理由闭集（SSOT：`src/waoStage.js` 的 `PANEL_SKIP_REASONS`）：`no_reviewer_available` / `low_risk_small_task` / `time_critical` / `owner_direct`。细节差异（如 provider 临时不可用）进 `--note`，不扩闭集。
- 组席与替补由 Lead 决定：`auditor` 不可用、超时或无 verdict 时可换另一条车道，不阻断 dispatch；仅项目权威明令必审时停为 governance block，不得称 WAO control-plane failure。Lead 先自审方案和结果，意见不替代 Lead 裁定；首轮任务书写明必改口径，必改须附现实触发场景，其余记备注，复核一轮后 Lead 收口。
- 其余 stage（1/3/5/6）带 panel 参数 fail-fast（panel 字段只在方案（2）/交付物验收（4）登记）；同一 stage 允许多条记录，返工/窄复核照常再登记。
- 席位不声明角色，对抗性是派生事实：带 `--reviewed-run <runId>` 登记时，按当时的 registry 车道配置 × 被审 run 的 `run.started` 钉住作者——审者车道与作者车道不同 = 对抗前提成立；席位与作者同车道 = 回避违反，大声提示（advisory，不阻断）。`--reviewed-run` 可给多个 runId（共同作者）；作者不可读或缺 `run.started` 时如实输出 unknown，不折叠成"无违反"。
- stage 2/4 落盘成功且无 panel 字段时输出 JSON 加性字段 `panelAdvisory`（未记录会审提示；exit 0 不变——非门禁）；stage 4 成功输出固定复述红线："评审意见是证据不是验收；`run_delivery_decide` 只由 Lead 调用"。panel 记录写进 STAGE 正文 frontmatter 与 `pipeline/map.md` 索引行第 5 列（无 panel 的旧行照常解析）。
- 会审就绪提示的两张面（数据源不同，勿混）：`wao onboarding` 的分级块按面切换——私有 `config/agents.json` 不存在时按车道表（车道表每条车道的默认接线 + 当前环境探测推导，标题标"车道表"）；存在且可读（或刚被 `--apply` 写入）时切到本机注册表（从合成后的生效条目 + 同一探测实现推导；标题标"本机注册表"，附"已配置 N 名 worker（真实状态以它为准）——完整体检见 `wao doctor`"指针行；私有 registry 存在但读取失败则退回车道表并标注来源不可读，不阻塞主流程）。`wao doctor` 的 `panel_readiness` 检查恒为已配置面——从你的 `config/agents.json` + doctor 既有探测推导（无效条目不进计数），仅当探测候选 ≤1 或已知族系不足两族时打印 INFO（三席且跨族才静默；registry 缺位沿"未配置（跳过）"INFO 模式；不计 DEGRADED、不改退出码）。
- 分级语义：候选=全部有效行（任何车道都可能任副审，临场帽子=派发时 role）；tier 按 ready 候选计数（探测口径，不声称已配齐可派发副审）：三席（≥2，推荐标准）/两席（恰 1，次之推荐）/零候选（跳过提示）。已知族系不足两族时仍判三席，但必附跨族系提示（doctor 不静默）。车道表里带 `dispatchHold` 的车道不算候选，连同暂停说明单列一行。`login_based`/`unknown`/`key_only_*` 不计入可用但如实展示（登录态型展示"登录态未验证"，serve 注入型展示"注入式认证（serve 探测不覆盖）"，探测未知展示"探测未知"，无 CLI 面凭据车道展示 key_only 面）；族系是推断标签，展示专用、非契约。

## MCP `run_consult`（多席只读会审）

`run_consult` 与 CLI consult 同一 service（扇出、组记录、席位只读子 run、council-diff 文本渲染的语义见场景 4d）。单工具双模式：

- **创建模式** `{brief, seats, perspectives?, fields?, reviewedRunId?, waitMs?}`：`brief` 是内联文本（编号问题 Q1..Qn + 输出格式契约）——MCP 面不接受文件路径；`perspectives` 同理内联（每席 `{agentId, text}`，只写"答题姿势"，禁止列期望结论）。每席一个 readOnly 子 run，席位 prompt = brief 逐字节 + 该席视角尾巴 + 固定会审合同。服务端有界等待 `waitMs`（区间与缺省见生成层描述；`0` 合法=扇出后立即取观察快照）；到期是观察截止（席位照跑、状态如实 running、`budgetExpired:true`），永不杀进程、永不重发。返回机械回执 `view:"receipt"`：`consultId`/`recordPath` + 每席 `{runId, runState, formatState, chars, pages, textFinal, dispatchError?}`（零正文、零摘要、零预览；视角全文与组记录在 recordPath）+ `fieldDiff`/`fieldValues` 闭集标记 + 三块砖独立性事实（registry 原始字段直读）+ 席位-runId 回链；回执帽 8KiB。`fields` 闭集声明字段（`{"Q1":["A","B"]}`）声明即合同：WAO 按声明在每席提示词追加格式行、按紧跟规则取值，标记面仍只产生"字段值不同"、永不出一致/分歧结论；审查会审的完整写法见场景 4d。席位 malformed/缺席/派发失败/到期任一混合都组装降级视图（部分成功），不中断其余席位；malformed（纯散文）= 观察事实（`formatState:unstructured`），零惩罚、零重发。
- **读取模式** `{consultId}`（可带 `expectedWorkspaceRoot` 指定项目，省略时用缺省绑定）：从组记录（该项目的 `.wao/runs/consults/<consultId>.json`，与 CLI `--cwd <工作区>` 同一落点；扇出后即可读）重渲染同一回执形状，零派发——读取路径不触碰 dispatch 通道；runState/formatState 按当前 transcript 真值重导出。
- **按席分页** `{consultId, seat, page?}`：返回该席最终正文单页（`view:"seatPage"`；`page` 默认 1）——每整页响应 ≤12KiB（序列化 UTF-8 字节，含外壳与转义）；行边界优先切页、单行超帽按码点硬切（不拆代理对）；各页按序拼接逐字节等于该席最终正文；每页携带全文 `textSha256` 版本锚（跨页不一致=正文在读取间隙变化，从第 1 页重读，不跨版本拼接）；`textFinal:false`（非终态席）标记分页边界会漂移。

**还有席位没到终态时的 `nextStep`**：有已派发、未终态、转录读得到的席位（有 runId、`runState` 不在终态闭集、不是 `missing`）时，MCP 回执（创建与读取）带 `nextStep`：对这些席位反复 `run_await_result`，再按 consultId 重读。模板的 MCP/CLI 两面形态与长度上限见 `wao manual supervise "等待到收口"`（MCP 回执另带一条按 consultId 的 CLI 等待）；席位 id 不出现，超长时改用不列 id 的版本。CLI 文本模式末尾加 `Next step:` 行（JSON 加 `nextStep` 字段）：`wao consult wait <consultId> --until-settled` 等到每席收口，再 `wao consult show <consultId>` 重读（收口判定与退出码见上文场景 4d 的等待段）。分页视图与全部终态都不带；`consult wait` 到期仍有席位在跑时 stderr 指向这一行，未终态席位全是 `missing`（转录读不到）或派发未成立时没有这一行，stderr 如实说明并指向 `consult show`。

输入闭集校验：模式互斥（`consultId` 与创建字段同给 = 固定拒绝）；`seats` 逐个 registry 存在性校验，缺席席指名拒绝（重复席、视角席不在 seats 同样指名拒绝）；`waitMs`/`fields` 键形状由 wire schema 拒绝。创建模式必传 `expectedWorkspaceRoot`——每个席位的 cwd 与组记录都以该目标为准，不读缺省绑定与进程目录；读取/分页模式可用它当场指定项目，省略才用缺省绑定，两者皆无时拒绝。以上输入拒绝都发生在任何派发之前（派发计数为 0）。之后的失败只回固定文案：创建模式是 `…before any seat was dispatched` 或 `…after seats were dispatched`（席位 run 可能在跑，用 `lead_preflight` 的 `recentRuns` 找）；读取模式区分找不到记录与记录在但渲染失败。

**与 CLI 的对应关系**：`wao consult run <briefFile> --seats a,b …`（brief 走文件；`--wait-timeout` 即场景 4d 的总预算）与创建模式同一 service；`wao consult show <consultId>` 与读取模式同一重渲染内核，但保持全量渲染（CLI 面不收窄）。参数与形状见 `docs/surface/mcp-tools.md`（生成层，随代码再生成）。

`run_consult` 是 advisory 动作工具（会派出真实只读子 run 并写组记录），不是观察工具——不进 `availableDrilldowns`/`semanticNotes` 目录；扇出成功 ≠ 验收成功，判断权在 Lead。
