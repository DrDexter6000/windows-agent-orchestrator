# 文档 SSOT 架构（Single Source of Truth）

> 状态：契约层。本文是 WAO 文档体系的**权威分类标准**。
> 适用对象：所有人类协作者 + 所有 coding agent（含 Lead / worker / 审计 agent）。
> 关联：`AGENTS.md §Read Before Changes` 是本文件的执行入口。

## 0. 这份文件管什么

两件事：每类信息只能写在哪类文件里（§1–§3），以及每类行动者动手前必须读哪些文件（§0.1）。同一事实写在几处，改一处其余就过时；过程记录和现行契约混在一起，读者分不清哪份是当前真相。这两种漂移都由这里的分类与 `test/isolation-infra/docs-consistency.test.js` 的守卫挡住。

---
### 0.1 tier-1 行动面阅读表——定义：某类行动者行动前不读就会产生错误行为的文档集合；它回答读时必要性，与回答写时归属的五类别正交

| action id | 行动面 | 必读文件 / 入口 |
|---|---|---|
| `repo-change` | Lead 与独立开发 agent（不带任务书）修改代码或文档 | **必读**：`docs/02-architecture.md` 前言与 §0（含改动→阅读索引）、`docs/ssot.md`、`docs/testing.md`、`docs/milestone-discipline.md` §2（验收 gate）、§5（不留技术债）、§6.6（修一处验证同类路径）；改生产代码（`src/`、`scripts/`、`bin/`）时加读 §6.1（真实运行证据）、§6.2（红绿纪律）与 §7（环境与状态测试），写或改测试时加读 §6.2 与 §7；改 provider、完成判定、metrics 或 silentTimeout 时加读 §6.7；拆任务时读 §1 与 §6.4，做技术债审计时读 §3、§6.3、§6.5，做重大方案取舍或关闭工作流时读 §8。**按改动读**：architecture 索引命中的节；`docs/milestone-discipline.md` §8–§9 在发版或收尾清退时读；`docs/troubleshooting.md` 在排障、改 delivery 失败模式或动 provider/CLI/cwd/runs 运维条目时读；`docs/surface/` 是生成层——改 MCP 工具、CLI help 或 transcript 事件后用 `npm run gen:surface` 再生成，不手改；改了 CLI 命令或 MCP 工具的行为、参数或输出，读 `docs/usage.md` 按事分页表里对应的手册页；`SKILL.md` 在改 Lead 操作纪律时读；`docs/roadmap.md` 在判断项目阶段或发版后回写时读；以上都没覆盖的文件，用 `git grep -n` 在 `docs/` 里搜它的文件名以及它实现的命令或 MCP 工具名，读写到的节（车道表、角色、画像、认证脚本这类改动多半还命中 `contract-edit`、`seat-certify`、`harness-certify` 行） |
| `worker-repo-change` | 带任务书的 worker（由 WAO 派发、按 Lead 任务书改代码或文档） | **必读**：`docs/02-architecture.md` 前言与 §0（含改动→阅读索引）及 §0 索引命中的节；`docs/testing.md`；`docs/milestone-discipline.md` §2（验收 gate）、§5（不留技术债）、§6.6（修一处验证同类路径；补丁交付说明自声明治标/治本；同类问题第二次先写归因）。**按改动读**：与 repo-change 行的“按改动读”相同（改 CLI/MCP 行为读对应手册页、改 delivery 失败模式或 provider 条目读 troubleshooting、改工具或 help 后再生成 `docs/surface/` 等，都随之覆盖）；另加：改生产代码时读 milestone-discipline §6.1、§6.2 与 §7，写或改测试时读 §6.2 与 §7；改 provider、完成判定、metrics 或 silentTimeout 时读 §6.7；改文档时读 `docs/ssot.md` §2–§4；任务书点名的文件照读 |
| `m12-containment` | 改 mechanical-containment 产品边界 | `docs/01-prd.md`、`docs/02-architecture.md`、`README.md`、`SKILL.md`、`.wao/decisions/0018-wao-mechanical-containment-no-auto-supervision.md` |
| `contract-edit` | 写当前接口、模型、状态、角色、技术债或进度 | 按所写内容读，不必全读：接口、模型、状态读 `docs/02-architecture.md` §0 索引命中的节；改产品边界加读 `docs/01-prd.md`；角色读 `docs/team-roles.md` 与对应 `config/roles/*.md`；车道或运行时组合（模型、接线、换 harness、同席迁移）读 `docs/team-roles.md` 对应节；技术债读 `docs/tech-debt.md`；进度读 `docs/roadmap.md`；改仓库级规矩读 `AGENTS.md`；改 Lead 操作纪律读 `SKILL.md` |
| `user-first-use` | 第三方 / 用户 agent 首次接入 | `README.md`、`AGENT_ONBOARDING.md`、`llms.txt`、`mcp bind` 输出 |
| `user-config` | 第三方 / 用户 agent 配置 | `AGENT_ONBOARDING.md`、`docs/usage/lanes.md`（本机值）、`wao onboarding` 与 `wao doctor` 输出、`mcp bind` 输出 |
| `user-troubleshoot` | 第三方 / 用户 agent 排障 | `docs/troubleshooting.md`（先看开头的快速索引，再读命中的节；未命中时按报错原文或症状搜正文）、`wao doctor` 输出 |
| `user-daily` | Lead / 用户 agent 日常使用 | `SKILL.md`、`docs/usage.md` |
| `harness-certify` | 给某 harness / LLM 做组件层单独验证（backend conformant / llm verified） | `docs/surface/certification.md`（生成层：backend 能力/配置表达力事实与台账指针；npm run gen:certification 再生成）、`docs/certification-runbook.md`（认证检查结果五态与能力轴分层，含组件层验证）、`docs/tech-debt.md`（在册限制须随结论一并标注，如 TD-183） |
| `seat-certify` | 给某席位/车道装配做组合层认证（certified / conditional / draft-only；台账键=车道内容指纹，席位名仅 provenance） | 无条件全文必读：`docs/certification-runbook.md`、`docs/team-roles.md`、`docs/tech-debt.md`。三份不得收窄，也不得按 Lead 裁量收窄（含不得以节选或索引替代）；多行动面命中取并集；正文显式依赖继续跟进；读取输出被截断必须补齐。追加依赖（非独立入口、非节选替代）：判读 containmentEvidence 或 sandboxEnforcement（越界写拦截活体取证）时连读 docs/02-architecture.md §4.6 Coder Delivery Contract（containment 事件合同）与 §4.1 状态机（终态判定）；判读身份头、历史身份投影、resume、续接或会话复用相关证据时连读 docs/02-architecture.md §1 的 canonical worker identity 条、§3.3 的历史身份投影段、§4.2 的 resume 段、§4.10 Expert Session Reuse，与 docs/usage/dispatch.md 的 MCP run_continue 节（续接资格拒绝）；车道表事实（四轴、默认接线、认证档位、别名）以 config/lanes.json 为数据权威（决定 0137） |
| `owner-decide` | 判断一件事是否只能由 Owner 决定（Lead 不自行决定，也不替 Owner 选） | `AGENTS.md`（新增第三方依赖与开发工具链）、`SKILL.md`（扩大工作：新子系统、协议、持久状态或预计超过半天的独立工作流；安全事故的完整修复）、`AGENT_ONBOARDING.md`（多份安装并存时收敛为唯一检出；新 MCP 宿主入表前的真机验证；删除覆盖 Owner 冻结契约的测试）、`docs/01-prd.md`（POSIX 车道重开）、`docs/02-architecture.md`（MCP 工具真删除式减面）、`src/registry.js`（backend 闭集增减成员）、`docs/team-roles.md`（车道组合与认证费用；旧通道已死时的原位迁移；打开 MCP 认证清单门禁）、`docs/certification-runbook.md`（上游 harness 升级与改变在册的暂停投入裁定；新组合的费用与承重用途；接受认证残余；放宽 strict 轴；effort 纳入派发身份；车道换代后测不到的 Owner 评分是否沿用；组件认证的参照夹具；manualOverride 旁路）、`docs/milestone-discipline.md`（缺陷延后与重大取舍的成本否决；真实运行时证据的豁免；发版 reliability 门槛的逐次豁免）、`docs/ssot.md`（§4：抬高文档字节上限）、`docs/tech-debt.md`（各条写明待 Owner 裁定或点名的剩余工作）、`docs/usage/lanes.md`（车道暂停派发说明 dispatchHold）、`docs/usage/delivery.md`（交付审查的只读 fallback 授权）、`docs/usage/supervise.md`（固定频率汇报；项目本地跨会话工作笔记）、`config/lane-traits.json`（车道画像里的 Owner 数据：原话、ownerRules、costTier）、`test/isolation-infra/docs-consistency.test.js` 与 `test/mcp-surface/m12-10-tool-surface.test.js`（SKILL.md 与 MCP 工具面的字节帽）、`src/dispatchResourceAdvisory.js`（wao/run_* 分支帽上调） |

## 1. 核心架构：五大类别

借鉴 Diátaxis（四象限文档法）+ ADR/RFC（决策记录）+ 项目实际，WAO 文档分**五个不可混放的类别**。每条信息**只能属于一个类别**，在所属类别的**唯一权威源**里定义，其余文件只写指针。

### 类别速查表

| 类别 | 回答的问题 | 性质 | 是否随代码演进 | 允许用文件夹+地图？ |
|------|-----------|------|--------------|-------------------|
| **契约 (Contract)** | "系统**当前**是什么" | 不可变约束、当前接口/行为 | ✅ 随代码同步 | 是（见 §1.1） |
| **决策 (Decision)** | "为什么这样定" | ADR，定下后归档 | ❌ 只追加不改写 | 是（见 §1.2） |
| **运维 (Runbook)** | "怎么用 / 出问题怎么办" | 操作步骤、诊断手册 | ✅ | 是（见 §1.3） |
| **过程 (Process Log)** | "当时发生了什么" | 事故复盘、里程碑审计、changelog | ❌ 时间冻结快照 | 是（见 §1.4） |
| **调研 (Research)** | "当时是怎么想的" | 早期草稿、推演、外部参考 | ❌ 不再维护事实 | 是（见 §1.5） |

**关键区分**：契约/运维是"活的"（改了要同步代码），决策/过程/调研是"死的"（定下/发生后冻结，只追加不回改）。把活文档的句子复制进死文档，是漂移的头号来源。

### 1.1 契约 (Contract) —— 系统当前是什么

**唯一允许定义接口、数据模型、状态机、行为契约的地方。** 别处引用只能写"见 `02-architecture.md §X`"。

**铁律**：状态机、事件、backend 接口、角色等当前事实只在唯一真值源定义；只有符合 §2 投影例外的第二份当前值陈述合法。

### 1.2 决策 (Decision) —— 为什么这样定

ADR 风格：一条决策一个文件，定下后归档，只追加"修订"不改写"决定"。WAO 已有 `.wao/decisions/` 层承载运行时决策（状态外化的产物）。**架构级重大决策**也走这里，编号续接。

| 位置 | 内容 |
|------|------|
| `.wao/decisions/NNNN-slug.md` | 单条决策（context / decision / consequences） |
| `.wao/decisions/map.md` | 决策索引（一行只放编号和标题，有形状守卫） |

**与契约的关系**：决策解释"为什么"，契约陈述"是什么"。契约随代码演进；只有在几个备选之间做了取舍时才写一条新决策（至多 8 KB，写背景、决定、被否方案、已知局限），不回改旧决策。一次改动做了什么、怎么验证、谁审的，写进提交说明。

### 1.3 运维 (Runbook) —— 怎么用 / 出问题怎么办

操作向、步骤向。Diátaxis 的 how-to + troubleshooting。

| 文件 | 内容 |
|------|------|
| `AGENT_ONBOARDING.md` | 安装与上手指南 + 贡献者路径 |
| `docs/usage.md`、`docs/usage/*.md` | 使用手册：`docs/usage.md` 是页面地图，`docs/usage/` 下每页对应一项操作任务（部署、车道、宿主、派发、监督、取结果、交付、会审、维护）；`docs/usage/transcript.md` 是 transcript 的入口说明页（事件清单真值源在代码登记表，页面指向生成层清单）；`docs/usage/results.md` 维护尚无生成层的 CLI 查询命令 JSON 输出形状；命令/参数参考在生成层；认证操作正文在下一行的文件，手册里只留具名标题与单向链接。页首 frontmatter 的 `read_when` 是"何时读"的唯一来源，地图里的页表是 `npm run gen:surface` 从它生成的投影（标记对之间勿手写） |
| `docs/testing.md` | 开发 WAO 时何时跑全量、何时跑定向测试，worker 交付的验证命令怎么写 |
| `docs/certification-runbook.md` | 认证操作正文唯一权威（`seat-certify` 阅读集合成员）：认证结果用于派发选择的边界、DSH 通道适用限制与能力交叉警告、接入新模型/新运行时、backend 能力对照表（指向生成层）、上游 harness 原语对照、认证与转录维护命令、delta 认证规程、五态与能力轴分层（含组件层验证）、认证与当前就绪、认证清单门禁（MCP 边界，默认关）；使用手册不保留第二份当前正文 |
| `docs/surface/mcp-tools.md` `docs/surface/cli.md` `docs/surface/transcript-events.md` `docs/surface/certification.md` | **生成参考层**：`mcp-tools.md`/`cli.md`（MCP 工具与 CLI 命令的参数/形状）权威源是代码（tools/list 与 CLI help SSOT），由 `npm run gen:surface` 再生成；`transcript-events.md`（转录事件类型清单）权威源是 `src/transcriptEvents.js` 的登记表 `TRANSCRIPT_EVENT_REGISTRY`（写入侧共用序列化守卫保证代码写出的每种事件都已登记），同样由 `npm run gen:surface` 再生成；`certification.md`（backend 能力轴与配置表达力三轴判定）权威源是 `src/backends/*.js` 类声明与 `validateAgentPolicy` 行为探针，由 `npm run gen:certification` 再生成。四者一律禁止手改，字节稳定由 `docsSurface.test.js` 守卫；改对应权威源后须再生成并提交 |
| `llms.txt` | 仓库根索引（llms.txt 惯例）：只放链接与一句话定位，不承载内容 |
| `docs/smoke-guide.md` | smoke 测试操作 |
| `docs/troubleshooting.md` | 诊断手册（provider/cwd/runs/completion/进程/backend） |
| `docs/milestone-discipline.md` | 发版（§9 检查单，0038 与 0109 的操作入口）/审计纪律（how-to 性质） |

**铁律**：坑/故障的"现象+做法"写这里；根因分析/教训写过程类别（事故复盘）。运维文档可指向事故，但**不复制事故正文**。

### 1.4 过程 (Process Log) —— 当时发生了什么

时间冻结快照。发生过就定格，不改写（除非修正事实错误并标注）。

| 位置 | 内容 |
|------|------|
| `docs/incidents/YYYY-MM-DD-slug.md` | 事故复盘（经过+根因+教训+修复指针） |
| `docs/changelog-*.md` | 变更日志 |
| `docs/archive/mN-audit.md` | 里程碑审计（历史快照，已归档；见 `docs/archive/README.md`） |
| `docs/archive/docs-ssot-audit.md` | 历史 SSOT 审计快照 |
| `docs/archive/m7-phases.md` | M7 完成后的 phase plan 历史快照 |

全部过程类档案的入口：`docs/archive/README.md`。

**铁律**：事故复盘**不维护修复进度**——修复状态用一行指针指向 `tech-debt.md` 的 TD 编号。`docs/archive/` 是过程类别的归档子目录（里程碑审计、整份旧台账与旧 roadmap 等冻结快照），头部由 `archive/README.md` 统一标注"非现行契约源"。

### 1.5 调研 (Research) —— 当时是怎么想的

早期草稿、外部调研、架构推演。**不再维护事实**，只追加"已被 X 取代"的标注。

| 位置 | 内容 |
|------|------|
| `docs/research/NN-slug.md` | 调研/推演草稿 |
| `docs/research/README.md` | 调研索引 + 阅读顺序 |

**铁律**：research 里的任何结论被采纳进契约后，research 文件加一行"✅ 已收敛至 02-architecture.md §X / PRD §Y"。research **不作为契约源**被引用。

---

## 2. 五条原则

Owner 定，适用于仓库里的每个文件。

1. **一处申明**。每一项事实陈述或规定要求，原则上只由一份文件申明。
2. **不重复**。除非技术必要，文件之间不出现重复内容。最要防的是：两处都能单独改，读者只看一处就可能照旧值行动。
3. **一处定义，处处指针**。别处要用就写指针，不复制。技术上必要的第二份陈述只有下表三类：每份都在原处写明投影自哪里；含数值、闭集或计数的，要有关系型守卫，期望值从权威源派生，不在测试里另抄一份；"有守卫"本身不让重复合法。读者不再需要、或源搬了家，投影随之收回。

   | 投影 | 权威源 | 怎么保持一致 |
   |---|---|---|
   | 生成参考层 `docs/surface/*`（见 §1.3）；其中 `certification.md` 是命名投影 `backend-capabilities` | 代码 | 再生成，字节守卫 |
   | `README.zh-CN.md`（中文镜像） | `README.md` | 版本、计数等承重字段有关系型守卫 |
   | 整份装进别人上下文、读者动手前必须照做又看不到链接目标的规则：`SKILL.md`（宿主 Lead）、控制面注入 worker 的执行合同、安装器在操作点的提示 | 原处写明的文件与节 | 只写这条规则本身，不复制完整语义、例外和推导 |

4. **不留孤儿**。原则上每个文件都要在 workflow 的某一环节被用到；用不到的考虑清除，不让无用的东西堆积、臃肿。例外：进了档案馆的历史文件可以保留，档案馆要有结构化的归档架构和大致的地图导向。被引用不等于在用；没人调用也不等于可删（例如低频高关键的认证）。可达性由 `test/isolation-infra/workflowReachability.test.js` 守卫、按需地图用 `npm run map`；守卫只证"可达"，不证"在用"。

5. **按读法设计结构，不靠压字**。文档的成本是读者为一件事要读多少，不是仓库里存了多少。新写、改写、拆分都先定结构，再谈措辞；现有文档在各自改写时逐步满足：
   - **分层取用**。每次整份装进上下文的入口（`SKILL.md`、MCP 工具说明、注入 worker 的合同）只放选对、用对所需的最少信息；按任务查阅的手写参考页（使用手册各页等）开头先有一节只指路——这页能做什么、最常用的命令、遇到什么情况读哪一节，不复述规则；细节放在能单独查到的节、子节或子系统文件里，读者用到才取。
   - **单节自身正文有预算**。使用手册按 `wao manual` 能定位的节（`##`、`###`）计量：每节从标题起、到它第一个可定位子节为止（没有子节就到本节结束），按 LF 换行计不超过 6144 个 UTF-8 字节；页标题到第一个 `##` 之间的页首同样计量。超了就拆：`##` 拆出 `###`，`###` 过长拆成同级节，或按 §3 拆页；拆分不改已有节名，指针照常可达。父节查询会连同子节一起返回，预算管的是单节自身，不是父节的返回总量。其他大文档同样先拆结构；它们的硬上限见 §4。
   - **压缩不得有语义损失**。前提条件、闭集、例外与拒绝时机不能丢；结构解决得了就不压措辞；确实需要更多篇幅时请 Owner 抬上限。
   - **专门的阅读要求优先**。要求整份读完的文件（如 §0.1 `seat-certify` 无条件全文必读的三份）、生成参考层、冻结的历史档案，各按自己的约定，不借"分层取用"改成索引或节选。

配套三条：

- **类别不可混放**。根因分析进事故复盘（过程），现象+做法进 troubleshooting（运维），接口定义进 architecture（契约）。跨类别只指针不复制。
- **过程文档只追加**。事故复盘、mN-audit、research、决定定格后不改写事实；修复状态、被取代状态一律用指针，不回改正文叙述。
- **活文档只写现状**。不再为真的就替换；不追加"改了什么、何时、哪一批"。

**改一条规则**：先定它的家再写；标识符、CLI 文案和注释只描述机制，谁决定、谁批准只写在家里。改之前，按它的领域符号（模块、命令、闭集名）和中英文说法，在代码、注释、测试、生成文档和决定索引里把现有表述查全（结果不截断），其余收成指针。档案、changelog、事故、调研和决定正文保持原样。

---

## 3. 一次改动写什么，以及写新文档前的强制流程

一次改动写：代码和测试；每项变了的事实，改它的家；只有在几个备选之间做了取舍才写决定；技术债开或关时台账一行（格式见 `docs/tech-debt.md` 表头）。普通开发批次的经过——改了什么、怎么验证、谁审的、run 与会审 id——写进提交说明，不写成文档；发版、事故、工作流收尾按 `docs/milestone-discipline.md` 与 `docs/incidents/` 的要求留记录。

> `AGENTS.md` 的 Documentation 一节指向本文 §2–§4。任何 agent（含人类）想新建 .md 文件时，**先回答三个问题**：

1. **这个信息属于哪个类别？**（契约/决策/运维/过程/调研）—— 不确定就属于已有类别的补充，不该新建。
2. **权威源是不是已经存在？** —— 95% 的情况答案是"已存在，应该改它而不是新建"。新建文件要说得出理由：现有文件装不下这类信息，或者现有文件大到读者无法整读、需要按操作任务拆页。
3. **我会不会复制别处的正文？** —— 会的话，改成指针。

**默认答案是"不新建"**。新建 .md 的合理场景：新的事故复盘（过程类别，按日期命名）；新的 ADR（决策类别，按编号命名）；一份参考文档大到读者无法整读时，按读者要完成的操作任务拆成各自完整的专题页。

认证操作正文单独成文件（`docs/certification-runbook.md`），是因为 `seat-certify` 要求无条件全文阅读一份自足的正文；使用手册在原位置只留具名标题与指向它的单向链接，不保留第二份正文。拆页的单位是完整正文，不是锚点清单或节选。

---

## 4. 当前守卫

SSOT 规则用 `test/isolation-infra/docs-consistency.test.js` 固化。文档上的测试只查四类：与代码一致、已退役的说法不复活、形状、读者离了就做不了的少数操作指令；只在它的权威家查，不要求同一句话出现在几份文件里；被保护的文字退役时，测试一起退役。守卫重点不是"文档质量打分"，而是防止已知漂移重新出现：

- 旧 worker 名不得出现在面向 lead/user 的入口文档。
- 状态机完整状态列表只在 `docs/02-architecture.md` 维护。
- transcript 事件登记表在 `src/transcriptEvents.js` 维护（冻结闭集；`src/transcript.js` 所有写出口共用的序列化守卫保证代码写出的每种事件都已登记，测试基建开严格模式）；生成清单 `docs/surface/transcript-events.md` 由 `npm run gen:surface` 产出，`docs/02-architecture.md` §3.2 与 `docs/usage/transcript.md` 只指向它，不维护表格。
- 技术债台账 `docs/tech-debt.md` 一条一行、列数与状态固定、行长有上限；每个技术债编号只在台账、已了结清单（`docs/archive/tech-debt-closed.md`）、已偿还归档三者之一有定义行，文档与代码里引用的编号都要有定义（测试夹具与冻结的归档不在检查面）。
- 决定索引一行只放编号和标题；新决定档有体量上限。
- 历史审计和 phase plan 必须在 `docs/archive/`，不能回到 docs 根目录充当活文档。
- seat-certify 入口：§0.1 的行无条件全文必读恰三个文件；多行动面取并集、正文显式依赖跟进、截断补读三项义务在场；containmentEvidence 或 sandboxEnforcement 连读 architecture §4.6/§4.1 是追加依赖指针，不是独立入口；改成索引、节选替代全文或按裁量收窄都会红。
- 认证正文迁出处：使用手册保留具名标题与指向 `docs/certification-runbook.md` 的单向链接，目标节必须真实存在；摘链接、改目标节名、删标题都会红。
- 使用手册：`docs/usage.md` 的页表与 `docs/usage/` 下的文件一一对应，每页开头指回地图，页内相对链接都能解析到文件；每节自身正文在 §2 第 5 条的预算内（尚未拆分的旧节具名列为过渡例外：只减不增，各自不得超过纳入时的字节数）；续跑拒绝原因与 `continuableOff` 的全集只在生成层，派发页不复抄；会审页的 resumeOff 原因清单与代码闭集逐项一致。
- roadmap：里程碑表里已完成的里程碑不回退；字节上限把它限在一张表的体量。
- 车道当前型号只写在车道表（`config/lanes.json` 的 `model.id`）：现行文档写车道绑定用车道名或 `<modelId>` 占位；描述具体型号的事实放进成对的 `<!-- model-specific -->` … `<!-- /model-specific -->` 就地标记（文档里提及标记语法须成对写出）。
- 字节上限：架构、排障、roadmap 等几份大的活文档各有字节上限（使用手册不设总量上限，按每节预算管）；上限红了先改结构（搬走、拆节、删去不再需要的内容），抬高上限由 Owner 决定。

历史审计矩阵不在本文维护；需要查当时发现和收束过程时读 `docs/archive/docs-ssot-audit.md`。当前项目状态以 `docs/roadmap.md`、`docs/tech-debt.md`、`docs/02-architecture.md` 和代码/测试为准。
