# Milestone 工作纪律

> 状态：强制执行。
> "milestone"现只指已全部完成的 M0–M13 历史系列（`docs/roadmap.md`：无进行中项）；现行开发单位是批次（沿 `docs/tech-debt.md` 台账推进）与发版周期（semver + §9 检查单），本纪律对两者同样强制，不允许跳过 gate 或遗留技术债。
> 各节适用：§2、§5、§7–§9 现行；§1、§3、§6 部分现行——task 拆分、技术债处置与实战经验按批次执行，`M<milestone>-<序号>` 记法与"每个 milestone 收尾"的语境随系列结束（§6.3/§6.7 仍被测试与决定引用）；§4 已无对象，全节收成指针。

## 1. Task 拆分要求

每个 milestone 在动工前必须拆成独立 task。每个 task 必须有：

- **task ID 和标题**（形如 `M<milestone>-<序号>: 标题`）
- **输入**：依赖哪些前置 task 或文件
- **输出**：产出哪些文件、改动哪些函数
- **验收 checklist**：可逐条勾选的检查项（不是"做好了"，是"验证了什么"）
- **验收 gate**：明确判定 task 完成的硬条件（通常是测试通过）

## 2. 验收 gate 的形式

gate 必须是可执行验证，不能是主观判断：

- 好："`node --test test/transcript/transcript.test.js` 全绿，且含 seq 单调递增的断言"
- 坏："transcript 扩展完成"

gate 类型按 task 性质选：
- 代码 task：测试通过 + lint/类型检查（若有）
- 文档 task：内容覆盖关键点（checklist 式）
- 重构 task：行为不变证明（旧测试全绿）+ 新能力证明（新测试）

## 3. 技术债审计（每个 milestone 收尾必做）

milestone 完成后，必须审计以下技术债类别。发现的技术债要么当场修，要么记入 backlog 并标明不修的理由和触发条件。

> 记入的地方只有一处：[`docs/tech-debt.md`](./tech-debt.md)，一条一行，格式与增删规则见该表表头。

| 类别 | 检查内容 |
|------|---------|
| **代码异味** | 动态 import 本可静态、重复代码、死代码、注释掉的代码 |
| **接口契约** | 函数签名与 spec 不一致、可选参数未文档化、错误处理不一致 |
| **测试覆盖** | 边界条件未测、错误路径未测、幂等性未测、并发未测 |
| **向后兼容** | 旧格式/旧路径是否被新代码正确处理（本 milestone 的行为变更是否破坏历史 run） |
| **依赖方向** | 上层是否泄漏到下层、模块边界是否被违反 |
| **未完成项** | plan 里列了但实际没做的、临时 hack 留了 TODO 的 |

## 4. 完成定义（milestone 级）

milestone 级完成定义已无对象（M0–M13 全部完成，不再新增）：发版门槛见 §9 与决定 0038；真实运行时证据见 §6.1、§6.7；工作流/阶段闭合见 §8 与决定 0034。

## 5. 不留技术债的原则

- 发现即处置：当场修，或经源头判断（含同类问题史检索）后按 Owner 批准的取舍延后并登记触发条件；同类问题第二次出现补丁前必须先写源头归因，不原地打第三个补丁（决定 0034）
- 每个临时桥接代码必须标注"何时拆除"
- 不允许"先跑起来再说"的未测代码合入

## 6. 实战经验

以下规则每个 milestone 必须遵守。

### 6.1 mock 证明"逻辑对"，真实 smoke 证明"系统能跑"

- mock 抓不到的缺陷真实存在：`.cmd` 包装器导致的 spawn 参数问题、流式输出 parts 追加的竞态。mock 派发用 `process.execPath`（真 exe），mock 消息一次性完整返回——碰不到包装器与流式追加这两个面。
- 规则：涉及外部系统（CLI 进程、HTTP serve、文件系统）的 milestone，收尾必跑真实运行时验证：smoke 只覆盖 claude-code 与 codex（见 `docs/smoke-guide.md`），其余后端以该车道的 `npm run reliability` 通过为准（§6.7），不通过只有 Owner 能豁免。改了 sentinel 碰不到的行为（stop、resume 等）时，按该改动的验收 gate 另取对应的真实证据。

### 6.2 红绿测试纪律

- 先写测试（红）→ 确认失败原因正确（是"模块不存在"不是"别的错"）→ 再实现（绿）。
- 规则：新模块必须红绿。重构（改现有代码）可用"旧测试全绿 + 新测试补充"替代。
- 环境状态读取面（runs/ 台账、.wao/pipeline 等 gitignored 状态）的测试另有专门纪律，见 §7。

### 6.3 技术债审计要逐文件，不只全局 grep

- 同一个异味（如"动态 import 本可静态"）可能在多个文件各出现一处；全局 grep 只找到第一处，逐文件审查才找得全。
- 规则：审计时打开每个改动过的文件通读，不靠关键词搜索偷懒。

### 6.4 "禁做"边界和"必做"清单同等重要

- 每个 sub-task 写明本轮不做什么（留待后续里程碑的项），防止范围蔓延。
- 规则：每个 sub-task 必须写"禁做"清单，和"必做"清单成对出现。

### 6.5 主动审计，不等用户要求

- 规则：milestone 收尾时主动走 §3 审计流程，不等用户要求。

### 6.6 修一处必须验证所有同类路径（跨 backend/跨 provider）

- 完成判定、provider、metrics 相关代码在每个 backend、每个 provider 各有一条路径。只修打红的那条、不同步其余同类路径，这种局部修复会被独立 reliability 测试（真实 provider）再次打红。
- 规则：涉及完成判定 / provider / metrics 的修改，必须问"同类路径（其它 backend、其它 provider）有没有同样问题"，全部验证才算完成。npm test 全绿 ≠ 实测可用。
- 规则（决定 0034 扩展）：补丁交付说明须自声明治标/治本；同类问题第二次出现 → 先检索 tech-debt/事故记录、写一段共同原因归因再动手，不打无归因的第三个补丁。

### 6.7 reliability 套件：完成判定/provider 路径修改的硬门槛

- `npm test`（mock）只验证逻辑对；`npm run reliability`（真实 provider）验证"系统能跑 + 输出对 + 真完成"，并输出 runtime+model certification。
- reliability 从生效注册表构建认证矩阵（车道 case 由车道表推得，自包含条目才用手写行；见 `docs/certification-runbook.md`），用 sentinel 方法（读文件再答，防背诵/防伪完成）+ 可配置 drills 认证 runtime/model。各画像（`--profile strict` / `--profile delta`）跑哪些检查、矩阵行能声明哪些 drill，见 `docs/certification-runbook.md`「delta 认证规程」；strict 画像不会只凭 sentinel 把 worker 标为 strict-dispatch capable。解析出 0 个认证 case 时显式失败退出，不空转报全绿。
- 规则：任何修改 completion 判定 / metrics 提取 / provider 错误处理 / silentTimeout 的交付，收尾必须跑 `npm run reliability` 全绿（矩阵构成以 `docs/certification-runbook.md` 为准——本文件不复制构成清单，防第二份陈述漂移；单席增量重认证的保留语义见下），不能只靠 npm test 报绿就声称完成。
- reliability 消耗真实 token，不进 CI；定位是"大改后/发布前必跑"，和 smoke 同级但更深。
- 单 worker 重认证不覆盖全量：`npm run reliability -- --agent X` 跑完增量合并——读磁盘旧 summary 的 cases，本次结果覆盖同 caseId（重认证刷新），未重跑的 worker 保留。可安全单跑修复一个 worker 而不丢失其他 worker 的认证结果。
- 单 worker 默认超时 300000ms（`--wait-timeout` 可覆盖）；strict profile 的 case 含 scorecard/isolation 等多个 drill，120s 在重 worker 上易卡边界。全量批跑时每个 worker 独立计超时（非全量总时长）。

## 7. 交付验证环境盲区纪律

> 背景：交付验证在 git worktree 跑验证命令，而 gitignored 环境状态（runs/ 台账、
> 真实 registry）在 worktree 不存在（`.wao/` 本地状态见 7.3 表 ⑧）。读这些状态的生产代码对交付
> 验证不可见——裸调测试读到的是"碰巧在场"的真实台账，只覆盖到环境的半边形状，
> worktree 验证全绿、main 集成终验才暴露未覆盖的形状（`registry validate` 的迁移
> advisory 读 `runs/reliability-summary.json` 即此形态）。闭合手段 = 合成夹具双形状
> 测试 + 读侧机械守卫 + 存量清扫，三件缺一不可。

### 7.1 双形状钉规则（与 §6.2 红绿纪律互指）

- 读环境状态的代码路径，测试必须用合成夹具把环境的两个形状都钉住：
  - 有状态形状：temp 写入合成状态文件（如 temp run-dir 写 reliability-summary.json），断言读到的行为；
  - 无/坏状态形状：空目录或垃圾内容，断言 fail-silent（零输出、不崩、exit 语义不变）；
  - 有阴性对照时加第三腿（新身份形状记录 → 零 advisory，证伪"有记录就报"）。
- 夹具一律写 temp 目录（`mkdtemp` + `--run-dir`/`--cwd` 显式注入），禁止指向仓库真实 runs/（静态守卫 `test/isolation-infra/staticRunsGuard.test.js` 是主层，`scripts/canonical-test.mjs` 动态快照是兜底层）。
- 规则：新增任何读 gitignored 环境状态的接线，必须同 PR 交付双形状测试；只测"worktree 里看得到的那半边"（无状态形状）不算覆盖。

### 7.2 断言精确匹配（防退化牙）

- 环境形状测试的断言必须精确匹配：`deepEqual` 逐字、恰 N 条——禁止裸 `match` 放过额外输出。advisory/warning 类文案逐字取生产代码现行字符串（如 `src/registry.js` certMigrationAdvisories），生产文案一改测试即红，文案漂移被强制过人眼。
- 自带防退化牙：谁把夹具改回默认路径（删掉 `--run-dir`/`--cwd`），测试在任何环境（main/worktree/CI）都红——因为合成台账不再可见，精确断言立即失配。
- 规则：环境读取面测试禁止"至少包含一条"式软断言。

### 7.3 环境读取面枚举表（可补不可漏）

| # | 面 | 读什么 | 测试现状 | 锚点 |
|---|-----|--------|----------|------|
| ① | `registry validate` 迁移 advisory | `<runDir>/reliability-summary.json` | 双形状矩阵钉（text+JSON：legacy/corrupt/阴性对照；无台账由 runs-none 用例覆盖）+ staticRunsGuard `validate-no-run-dir` 机械规则 | `src/commands/registry.js` 的 `registryValidateCommand`（接线）；`src/registry.js` 的 `certMigrationAdvisories`；`test/registry-roles/backendCapabilityValidate.test.js` + `test/isolation-infra/cliFormatJson.test.js` |
| ② | `registryInventory.buildCertMap` | `<runDir>/reliability-summary.json` | 已钉（服务层缺失/损坏/存在三形状 + providerKey 透传钉）——勿重复造轮子 | `src/application/registryInventory.js` 的 `buildCertMap`；`test/registry-roles/applicationRegistryInventory.test.js` |
| ③ | `onboarding --endorse-worker` 读台账 | `reliabilitySummaryPath = <config.runDir>/reliability-summary.json` | 已隔离（服务层测试注入路径） | `src/commands/onboarding.js` 的 `reliabilitySummaryPath` |
| ④ | 认证门 `--require-certified` 读 summary | `<runDir>/reliability-summary.json` | 已隔离（cli.test.js 认证门用例全部注入 `--run-dir`） | `src/runManager.js` 的 `RunManager.start`（`requireCertified` 分支）；`test/isolation-infra/cli.test.js`（`--require-certified` 用例） |
| ⑤ | `runs dashboard` 读 `.wao/pipeline/` | `resolveTargetCwd` 回退 `process.cwd()`，经 `getWaoStateDir` 得状态目录下的 `pipeline/`（链接工作树与 `.wao-worktrees/<run>` 里是主工作树的 `.wao/`，决定 0111；DECL-/STAGE- 曝光注入） | 已隔离（cli.test.js 的 runsDashboardCommand 用例与 `test/run-lifecycle/boundReadSweep.test.js` 的两处调用都注入 `--cwd <temp>`）；这一面还没有机械守卫，见 7.5 | `src/commands/runs.js` 的 `runsDashboardCommand`；`src/commands/shared.js` 的 `resolveTargetCwd`；`src/waoDir.js` 的 `getWaoStateDir` |
| ⑥ | `config/agents.json` 默认 registry | `config.registry` 默认 `config/agents.json` | 确认无测试裸用默认（registry 用例全部显式 `--registry`） | `config/default.json` 的 `registry`；`src/cli.js` 的 `hardcodedDefaults.registry` |
| ⑦ | 写面边界声明 | `frictionLog.js` 写 `<runDir>/../.dev/friction-log/` 及同类写面 | 不测（写污染风险高于盲区收益；向真实环境做写注入的方案已否决）——表内明写一行防静默漏 | `src/frictionLog.js` 的 `frictionLogDirFromRunDir` |
| ⑧ | 半 .wao 形状注记 | `.wao/decisions/` 被 git 跟踪；worktree 里只有 decisions；pipeline、handoff、会审组记录等本地状态经 `getWaoStateDir` 读写主工作树的 `.wao/`（决定 0111） | 环境差异以此为准——交付验证树与隔离工作树里，不带 `--cwd` 的本地状态读写面看到、写到的是主检出的真实 `.wao/`，测试照 ⑤ 注入 `--cwd <temp>` | `.gitignore` 的 `.wao/*` 与 `!.wao/decisions/` 两行 |
| ⑨ | `harness-inventory` 缺省 registry | `npm run harness-inventory` 缺省读 live `config/agents.json`（Lead 的盘点命令；认证 runbook「harness 版本巡检」②） | 确认无测试裸用默认——用例全部显式 `--registry` temp 夹具，探针/npm 查询/更新器日志读取走注入缝 | `scripts/reliability/harness-inventory.mjs` 的 `parseArgs`（缺省值）与 `collectRows`（注入缝） |

- 规则：每轮触碰环境读取面的 milestone，先重跑四个盘点 grep（reliability-summary / runDir 回落 / .wao 路径 / process.cwd()），枚举表可补不可漏；新面必须落行。

### 7.4 写面边界

- 测试只隔离读面，不测写面：向真实环境写（friction-log、runs/ 台账）的路径不做环境注入测试——写污染风险高于盲区收益。写面正确性由服务层纯函数测试 + smoke 覆盖。若某写面出现与 ① 同款的环境盲区实证（worktree 绿 / main 红），先在枚举表登记，再按 7.1 双形状规则立项。

### 7.5 机械守卫与后续触发

- 守卫落在 `test/isolation-infra/staticRunsGuard.test.js`（静态主层，零时间窗），规则闭集以该文件的 `RULES` 为准：五条拦测试把路径指向仓库真实的 `runs/`，两条管 registry validate/list 的读取面：
  - argv 形：单行出现 `"registry", "validate"` argv 形状而同行无 `--run-dir` → 红（`--run-dir` 须在 validate token 之后），失败消息带文件：行与修法指引；
  - 字符串形：模板串内 `registry validate` / `registry list` 后紧跟 flag 或插值而串内无 `--run-dir` → 红。
- 变异自证纪律：新规则落地必须临时造一处违规证明规则红、复原后绿。
- 读取面的规则只覆盖 registry validate/list。后续触发登记（出现下述任一情况时扩规则，不提前扩）：runs/dashboard 族出现不带 `--cwd` 的裸调用（单行 argv 规则认不出这一形状）、`registry list` 裸默认 run-dir（argv 形）、execSync 字符串形 spawn 的机械识别。
- 规则：机械守卫规则必须配合成源单元测试（规则红/合法形状不触发）+ 变异自证，白名单逐条带理由、失效即删。

## 8. 决策与收尾卫生（ADR 0034）

- 发版（含 PATCH）按 §9 发版检查单执行——决定 0038 与 0109 的操作入口（changelog 快照义务、README 版本守卫、tag 规矩的指针都在彼处，本条不承载流程正文，防同文件第二份陈述漂移）。
- 重大取舍（需立决定档级别的）方案对比必须含"重建/重写"行并附长期沉默成本；以成本/工作量为由删除该行越权——成本否决权只在 Owner。
- run 的树/分支收尾边界：交付分支 `wao/<runId>` 只经 `wao worktree reclaim` 的计划、进了已验证的 bundle 之后才删（谁判定见 `docs/02-architecture.md` §4.3「人工清退」）；ephemeral 只读轮的树是私有克隆，删前查克隆里有没有新提交、有则整个克隆保留+记事件；旧转录的链接树仍在释放成功后回收零独有分支。放行门与流程见 `docs/usage/maintenance.md`「管理历史 run」「批量清退」，本条只收拢边界指针。
- SKILL.md 受瘦身上限约束不承载正文；当前帽值与变更记录以 docs-consistency 的 SKILL 帽守卫为唯一权威，本条不重复数值，防第二份陈述漂移。
- 工作流/阶段闭合时跑 `npm run hygiene`（决定 0035 守卫库存 W1–W5）并把结果贴进闭合记录；红灯未处理不得宣告闭合。

## 9. 发版检查单（决定 0062）

> 定位：发版纪律的唯一权威家（ssot.md §1.3），规则、有序动作与证据落点都在本节。
>
> **版本号**（唯一来源：仓库根 `package.json` 的 `version`）。1.0.0 之前：升级要用户动手（删改命令、参数、MCP 工具或字段，已有输出含义变了，旧配置失效，宿主或 Lead 须改做法）升 MINOR 并附升级须知；其余向后兼容的改动（新增、修复、文档）升 PATCH；两类都有按 MINOR；把错值改对算修复。1.0.0 起按 semver：契约面破坏升 MAJOR、新增能力升 MINOR、修复升 PATCH。已发布的 tag 不改号。**1.0.0 门槛**：全量套件白天首过稳定（台账 TD-194 关闭）。**发版门槛**：打 tag 前全量 `npm test` 绿、`npm run reliability` 通过（第 4、5 步），无条件；deepseek-pro 常驻豁免，直到 Owner 说该模型真的更新上线（Owner 2026-11-29），其余车道逐次具名豁免。
>
> 其余文档提及发版只指回本节。每步执行后留证据记录（命令/日期/结果指针，落在当次 changelog 或发版收尾记录里）——空着即未执行。

**在哪做**：第 0–4 步在从 main 开的分支工作树里做，发版提交也在那里；全量绿后快进 main，第 5 步在主检出跑（它读主检出的私有注册表、写主检出的 `runs/`）；证据节提交后再快进、打 tag。

0. SSOT 核查（改号之前；Owner 2026-10-29："以后发布新版必须先检查SSOT"）：先跑机械部分——`npm run map`（报告里"完全不可达""只经弱边可达"两栏为空，"只经中边可达"逐条过目）与 `docs/testing.md` 的横切守卫组；绿了再做下面的人工判断。判断标准以 `docs/ssot.md` 为准，本步只写动作。范围是本周期的决定与提交改动过的事实。
   - 现状一致：契约与运维类文档、README、onboarding、SKILL、配置里的说明都反映本版事实，彼此及与代码不矛盾；已退役的能力不写成现状，示例里的命令、agent id 与路径真实存在。README 按整体结构核、不只核措辞：本版的主要能力每项都有交代，章节安排仍贴合现状（v0.13、v0.14 都漏了 Owner 看板）。
   - 体系完整：每项事实一个出处，没有非必要的重复；跨类别只用指针，该互相指向的责任与义务有指针锁定（`docs/ssot.md` §2）。
   - 人工判断按批次把本周期切成段，每段一份只读任务书、一场单席会审（`wao consult run <brief> --seats <lane> --fields Q1=PASS,PASS_WITH_NOTES,FIX_FIRST`）。不要在一份任务书里按席位分工：席位不知道自己是哪一席，v0.10.0、v0.11.0 都因此漏核过一段。任务书四问：Q1 结论、现状一致、体系完整、台账与决定；席位只读，不跑测试，不调付费运行时。
   - 升 MINOR 时另做一轮使用走查（Owner 2026-12-01）：站在宿主 Lead 的视角沿主要场景线（接入、派发与验收、出错排障、开发与发版、认证、Owner 决定点）走一遍，每步核对读哪份文件、跑哪条命令、照抄能不能成、出错有没有出口。怎么分工（如分线派只读 worker、结论交会审）由 Lead 定。
   - 发现的问题在第 1 步之前修完；查了什么、查到什么、怎么修的，写进当次 changelog 的证据节。`docs-consistency` 守卫只防已知漂移（`docs/ssot.md` §4），不能代替本步。
1. 改版本号：仓库根 `package.json` 的 `version`（唯一的版本源——CLI 与 MCP 从它派生；README 的版本面是第 2 步的手改字段）；升哪一位按决定 0109。先改号、后跑全量、最后打 tag：版本前缀类测试在改号后才会翻红。
2. 版本面手改同步（全量之前）：README 双语徽章/What's new 标题/快照链接是手写字段被守卫钉到 package.json，不是生成物——升号后必须先手改同步，否则下一步全量必红；同时建立本版的 changelog 快照文件（第 6 步只做追加定稿），并在 `docs/archive/README.md` 的快照表加一行（没有守卫钉住它）。
3. surface 再生成：本轮 MCP surface / CLI help 有变动 → `npm run gen:surface` 并提交 `docs/surface/*` 生成物（ssot.md §1.3 生成参考层纪律）；MCP tool-surface 的 wire 冻结面（字节 SSOT）变动走既有重冻流程并附变更注记。
4. 全量 `npm test` 绿。白天命中既有翻绿处置条件时：保留首红证据、按既有流程复跑后再进下一步——资格闭集与复跑规则以 `docs/troubleshooting.md` §8.1 为权威，本节不复制、不扩大为"任意失败皆可重跑"。
5. `npm run reliability`（真实 token）通过。做法：逐车道 `npm run reliability -- --agent <lane>`，每条一两分钟、token 不多，不必避开 GLM 高峰；跳过挂着 `dispatchHold` 的车道（整表跑不认暂停标记，会去探测它们），这些车道在发版开始时就问 Owner 是否豁免；不并发（TD-370）；最后 `npm run smoke`。发版门槛无条件（本节开头；§6.7 的交付级触发条件不能反向取消发版义务）。如实区分三种状态：通过 / 未完成（缺项登记，不得勾成通过、不得成为下一版先例）/ 豁免。单席增量重认证 ≠ 本次完整矩阵已跑（§6.7 保留语义）。越界写拦截的证据组成不在本节维护（决定 0084、0086）：见 `docs/certification-runbook.md`「delta 认证规程」的「越界写拦截的证据组成与已知上限」条。唯一开口 = Owner 逐次具名豁免：Owner 原话、对应具体版本与具体缺项（跳过哪些矩阵行/理由/日期），落在当次 changelog；不常驻、不沿用上一版；豁免记录状态是"豁免"，永不是"通过"。Owner 给过的常驻豁免只记在决定 0038 的修订条里（现有 deepseek-pro 一条），每版 changelog 照录。
6. changelog 快照定稿（每次发版，决定 0109）：`docs/changelog-<date>-vX.Y.Z.md`——只追加不回改，勘误以追加节补。节照上一版：主题分组、升级须知、本次发版自带的变化、SSOT 核查、reliability 豁免、发版门槛证据；总量与发版记录在打 tag 后追加。
7. 1.0.0 额外门槛判定（打 tag 之前）：TD-194 关闭，即全量套件在白天首过稳定（决定 0038 第 4 条可验证线）。0.x 阶段白天套件波动不阻塞发版（由 0038 第 5 条的复跑流程兜底），但阻塞 1.0.0。
8. 最终候选提交：全部证据（第 4/5 步）必须落在 tag 将指向的那个提交上——tag 只指向已验证工件。
9. 打 tag 并推送：annotated（`git tag -a vX.Y.Z`）→ 先推 main 再推 tag。轻量 tag 违规不重打（重打会改变已发布的 tag 对象），只在 changelog 勘误节登记。
