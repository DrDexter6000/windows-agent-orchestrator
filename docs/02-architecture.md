# 技术架构 Spec

> 状态：契约层。本文档定义 WAO 当前的**接口契约、数据模型、状态机、模块边界**，不含具体算法实现，随代码同步维护。
> **实现进度**见 `docs/roadmap.md`。
> 上游：`docs/01-prd.md`（需求）。
>
> **权威边界**：见 `docs/01-prd.md` §0。
> 等待类调用（MCP `run_await_result` / CLI `runs wait`）是 liveness observation，supervision 属于 Lead。certification/readiness 默认是 advisory evidence（MCP 边界可选打开认证清单门禁，见 `docs/certification-runbook.md`）。

---

## 0. 阅读约定

- TypeScript 风格的伪类型用于描述接口，但实现语言是 **JavaScript ESM**（无 TS）。

**按改动读**：前言（权威边界）与本节每次都读；其余按命中行读（§1 这类大节只读点名的粗体小标题）。行里列的是起点，不是全集：再用 `git grep -n` 在本文件搜改动的文件名与它实现的命令/MCP 工具名。其余文档何时读见 `docs/ssot.md` §0.1（带任务书 worker 看 `worker-repo-change` 行，其余看 `repo-change` 行）。

| 改动区域 | 触发 | 读 |
|---|---|---|
| Backend 与 parser | `src/backends/**`、`src/runEvent.js` | §2 全章 |
| registry / AgentDef | `src/registry.js`、`src/application/registryInventory.js` | §2.3 |
| kimi-web worker serve | `src/application/serveMaintenance.js`、`src/commands/serve.js` | §2.6 |
| 脱敏 | `src/secretRedaction.js` | §2.5「worker 环境与输出边界」、§3.1 |
| 转录 | `src/transcript.js`、`src/projectBuckets.js`、`src/transcriptEvents.js` | §3 全章 |
| 状态机与 stop | `src/application/runStop.js`、`src/application/runSettle.js` | §4.1、§1「retained-candidate recovery」 |
| RunManager 与派发 | `src/runManager.js`、`src/run/`、`src/application/runDispatch.js` | §4.2 |
| 隔离与清退 | `src/isolation.js`、`src/application/worktreeReclaim.js` | §4.3 |
| 后台 runner | `src/backgroundRunner.js` | §4.5 |
| 交付打包与重封装 | `src/delivery.js`、`src/application/runDeliveryRepackage.js` | §4.6、§4.7、§1「retained-candidate recovery」 |
| 交付验证与重验 | `src/deliveryVerification.js`、`src/verificationGate.js`、`src/application/runDeliveryReverify.js` | §4.8、§4.9 |
| 验收记录 | `src/application/runDelivery.js`、`src/application/lineageSupersession.js`、`run_delivery_decide` | §4.9 |
| 会话复用与续接 | `src/application/sessionReuse.js`、`src/application/runContinue.js`、`run_continue` | §4.10 |
| worker 输入与角色合同 | `src/application/roleContract.js`、`src/canonicalAgentId.js` | §1「Worker 输入不变量」「canonical worker identity」「worker evidence discipline」 |
| MCP 工具面 | `src/mcp/**`、`src/mcp/toolSurface.js`、`src/hostAdapters/hostDescriptors.js`、`src/application/runCorrection.js` | §1「MCP 工具面」「冻结工具面」「Self-Describing Results」「运行中显式纠正」 |
| CLI 与共享 application service | `src/commands/**`、`src/cli.js`、`src/cliHelp.js`、`src/application/**` | §1「L4 依赖方向」「共享 services」、§8 |
| 观察面 | `src/application/runActivity.js`、`src/application/runReadOnlyObservation.js`、`src/application/runScopeObservation.js`、`src/application/runStageProjection.js`、`src/ownerDashboardServer.js` | §1「可观测性」「只读 run 声明」「submitted-stage 与 Owner 详情」 |
| scorecard / metrics / 诊断 | `src/scorecard.js`、`src/metrics.js`、`src/diagnosis.js`、`src/application/runDiagnosis.js` | §6.1、§6.2、§6.3 |
| 配置 | `src/cli.js`、`config/default.json` | §8 |
| 新增或移动 src 文件 | `src/` 顶层新文件或子目录 | §1「L4 依赖方向」「方向规则（闭集，机器强制）」、§7 |
| 多步编排、会审与 playbook | `src/application/playbookCatalog.js`、`src/application/consultService.js`、`src/commands/consult.js`、`playbooks/lead/`、`run_consult` | §5 |

---

## 1. 分层总览

```
┌──────────────────────────────────────────────────────────────┐
│ L4 接口层    MCP Server (agent-facing primary)                │
│              CLI client (human/ops/debug/fallback)            │
│              事件/资源订阅                                     │
│              shared application services                       │
├──────────────────────────────────────────────────────────────┤
│ L3 编排层    已退役——多步编排归 Lead            │
├──────────────────────────────────────────────────────────────┤
│ L2 控制平面  RunManager · 状态机 · 调度器 · 隔离 · 恢复        │
├──────────────────────────────────────────────────────────────┤
│ L1 运行时抽象 Backend 接口 · Registry · Transcript            │
└──────────────────────────────────────────────────────────────┘
     横切：scorecard（门控审计）· metrics（可观测）
```

### 1.1 L4 依赖方向与方向规则

**L4 依赖方向**（`test/isolation-infra/layering.test.js` 全 src 方向矩阵机器强制）：

```
adapters ──→ application ──→ core ──→ backends ──→ shared（最底层）
```

- **adapters**（所有外部面/入口）：`src/mcp/**`、`src/commands/**`、`src/cli.js`、`src/ownerDashboardServer.js`（第三个网络面：loopback HTTP 观察边界）、`src/backgroundRunner.js`、`src/runnerBroker.js`。
- **application**（Lead use-case 服务层）：`src/application/**` 中不在 shared/core 成员例外清单内者。
- **core**（生命周期与真值）：`src/transcript.js`、`src/runManager.js` 与 `src/run/`、`src/delivery.js`、`src/registry.js` 及 `src/` 顶层其余非 adapter 非 shared 文件（含转录分桶路径权威 `src/projectBuckets.js`——新 run 写 `runs/projects/<slug>/<runId>.jsonl`，旧平铺只读兼容，定位一律经其三级解析链；与 transcript.js 同层=路径权威对）（diagnosis/isolation/scorecard/alerts/metrics/frictionLog 等）。
- **backends**：`src/backends/**`（runtime 适配与 parsers）。
- **shared**（共享内核/叶子工具，被所有层消费、零上向依赖）：`src/application/roleContract.js`、`src/application/credentialReadiness.js`、`src/application/ownerLiveness.js`、`src/application/timeoutPolicy.js`、`src/application/processStopVerify.js`、`src/cliHelp.js`（CLI help 单一常量源，供 adapter 与生成器消费）、`src/envPolicy.js`、`src/runEvent.js`、`src/secretRedaction.js`、`src/canonicalAgentId.js`、`src/projectIdentity.js`（项目身份规范化纯函数：cwd 规范化/稳定键/桶 slug 派生）、`src/waoCliPath.js`、`src/version.js`（CLI/MCP 版本常量，读 package.json 单一来源）、`src/keepAwake.js`、`src/runnerPrompt.js`、`src/exclusiveLock.js`（命名管道跨进程独占锁）、`src/entryPoint.js`（入口判断） + `src/hostAdapters/**`（出站宿主集成叶子，如 codexMcpConfig 委托 Codex CLI 管理 MCP 配置；其"adapter"指出站集成，非 adapters 桶的入站外部面）。
- `src/owner-dashboard/**` 是浏览器静态资产，不参与 Node import 图。

**方向规则（闭集，机器强制）**：**禁上向；任意下向（含跳层）与同层合法**。adapter 越过 application 直取 core/backends/shared 是声明合法的现状（呈现/入口层直连，application 不是收口点）。上向例外白名单为空（**恰 0 条**）：`application/sessionReuse.js` 经 CORE_MEMBERS 精确例外归 core 桶——它消费 `transcript.js`（core），是服务而非叶子，不能下沉 shared；registry/runManager 同层消费，runContinue/runDispatch/backgroundRunner 下向消费。守卫机制：冻结精确集合、双向 deepEqual、上限 12、变更须同步本图。未登记的新顶层文件或新子目录一律 fail-closed（不自动归 core）。

- MCP Adapter 和 CLI Adapter 只做 transport/input/output adaptation。
- Application Services 层是最小 Lead 闭环的 use-case 层。**共享 services**：
  - `registryInventory.js` — registry inventory SSOT，CLI 与 MCP 共用；每个 worker 的 `providerReadiness` 只投影静态事实、不做 live check（闭集与语义见 `docs/certification-runbook.md`「认证与当前就绪」）。
  - `runDispatch.js` — background 派发 service，CLI 与 MCP 共用。
  - `runStatus.js` — 只读 run status service。
  - `runCollect.js` — run collection service（非只读）。
  - `runDiagnosis.js` — 只读 run 诊断 service。
  - `runDelivery.js` — 只读 delivery 查询 + 持久决策：委托 `tryAppendDecision` 原子 first-decision-wins；`getRunDeliveryReadiness` 提供 bounded 只读 readiness wait + `projectDeliveryReadiness` 闭集投影，复用 `validateDeliveryFacts`（见 §4.9），CLI/MCP 共用；`isolation_failed` 闭集状态 + `isolationFailure:{code}` 安全投影 + `projectIsolationViolationCode`——终端 delivery-requested run 的唯一较高优先级 delivery 事实为恰好一条 run-bound `run.isolation_violation(code=workdir_escape)` 时 settle 为 `isolation_failed`，与 `deliveryFailure` 严格分离，无 candidateInventory/repackage/salvage/retry/stop/decision 面；缺失/多条/跨 run/malformed code fail-closed `ambiguous`。
  - `workspaceBinding.js` — host-authorized workspace proof SSOT。
  - `runStop.js` — workspace-bound 失控 worker 停止，CLI `stop` 与 MCP 共用。
  - `runList.js` — workspace-bound run 列表，CLI `runs list` 与 MCP 共用。
  - `runWorkspaceOwnership.js` — run 是否属于当前 workspace 的判定 SSOT。
  - `runWait.js` — long-poll 终态/活性等待，只读，CLI `runs wait` 使用；`summarizeLiveness` 是四值活性投影（terminal/progress/process_only/silent）的 SSOT，`runAwaitResult.js` 组合复用。
  - `runAwaitResult.js` — 只读 advisory composite：bounded wait + truthful observation + terminal compact，snapshot-only 无 serve fetch，复用 `runWait` 的 `summarizeLiveness`、`runCollect` 的 `reconstructItemsFromEvents` 与 `runCollectProjection` 的 compact，零 audit append；必填可空闭集 `readFailureReason`（`READ_FAILURE_REASONS` 单一 SSOT，MCP schema enum 由它构建；read_failure 给 transcript_parse_failed/legacy_event_shape/snapshot_unavailable 机器码，observed=null）。`outcome` 闭集含 `attention`。
  - `ownerLiveness.js` — owner 心跳新鲜度 SSOT（`isFreshHeartbeat`/`checkOwnerLiveness`），`runWait`/`runAwaitResult` 共用。
  - `runDeliveryReview.js` — exact delivery commit proof + bounded/redacted diff projection，CLI/MCP 共用。
  - `runCollectProjection.js` — run_collect 的共享安全投影 + cursor codec + 分页，CLI 续读与 MCP 委托同一投影，无第二算法。
  - `runDrilldowns.js` — 有界 Lead 渐进式披露元数据 SSOT：静态闭集 catalog（七键）+ 纯事实选择 + 硬上限；六个观察工具的输出携带（schema REQUIRED）`availableDrilldowns`，MCP schema 枚举与上限由同一模块派生；只披露、不调用、不决策、不广告 mutation/control 工具，字段永不含 transcript/provider/仓库文本。entry 读法、`readOnly` 标注与代表性披露见 `docs/usage/results.md`。

  CLI `runs delivery` / `runs diagnose` / `collect` / `status` 均委托共享 service。非 use-case orchestration 仍在 `src/commands/*.js` 中。
- 业务规则只写一次，在 application services 层。**禁止 MCP Server 通过 shell 调 CLI 并解析文本输出。** MCP adapter 直接 import 并调用 application service。
- RunManager / transcript / delivery / Backend 不依赖 MCP——MCP 是 L4 adapter，不是 L1-L2 dependency。`src/mcp/**` 是唯一允许 import `@modelcontextprotocol/sdk` 与 `zod` 的位置（由边界测试守卫）。`src/application/**` 不得 import `src/commands/*`、`src/mcp/*`、MCP SDK 或 zod。分层方向矩阵（禁上向，上向例外白名单为空）由 `test/isolation-infra/layering.test.js` 机器强制。
### 1.2 MCP 工具面

- **MCP 工具面**（当前 inventory，一行可列多个工具；17 个工具的完整清单见 `docs/surface/mcp-tools.md`）：

  | 工具 | 性质 | 契约要点 |
  | --- | --- | --- |
  | `run_dispatch` | destructive / delivery-capable / 就地预检 | 目标只能来自必传 `expectedWorkspaceRoot`（canonical Git root 证明后作 server-owned `cwd`；缺参或不过即拒）。派发前就地跑同一合同预检（`run_dispatch_contract_check` 并存）：合同级问题在副作用前按固定文案拒绝；advisory 码随 `contractAdvisories`（闭集码 + 固定说明，零提醒不带键，畸形整组丢弃）。带交付后台派发自动建谱系根；在途纠偏按能力推导。 |
  | `run_dispatch_contract_check` | 只读 advisory | 同源输入（`expectedWorkspaceRoot` 可选）、同一 application 校验；只预检不派发，省略 `executionProfileId` 时列 `availableProfiles`（id + 命令计数）。`contractValid` 只反映 delivery/profile 机械合同，不预评 expectations/资格/凭据，不是门禁；`workspaceScope` 如实标注本次检查的项目。 |
  | `run_status` / `run_collect` / `run_diagnose` | 只读 / 非只读非幂等 / 只读安全诊断 | 均委托共享 application service。 |
  | `run_delivery` | 只读查询 | 可选 `waitMs`（`[1000,300000]` ms）触发 bounded readiness wait，返回闭集 `readiness`（`waiting_for_packaging\|waiting_for_verification\|reviewable\|packaging_failed\|isolation_failed\|not_requested\|ambiguous`，规范 §4.9）；CLI 与 MCP 共用 `getRunDeliveryReadiness`，review 的 exact-proof 不因等待放松；省略时 point-in-time 兼容。 |
  | `run_delivery_decide` | destructive | 持久 Lead 决策，first-decision-wins。 |
  | `lead_preflight` | 只读聚合 | advisory 预检（工作区绑定事实、worker 清单、active runs、车道画像）；workers[] 为完整 `AGENT_ENTRY`（含 `costTier`；`use` 设了才带；默认值省略，细则见 `docs/usage/host.md`），全部有效席位不设上限；可选 `detail:"certificationEvidence"`（证据服务失败整次 fail-closed）、`recentRuns`（`{limit≤100,activeOnly}`，`runList.js` 含 `unresolvedCount`）、`expectedWorkspaceRoot` 仅本次调用（`call_target`），不写共享状态。 |
  | `run_stop` | destructive / workspace-bound | 停止失控 worker，委托 `runStop.js`（CLI/MCP 共用）。 |
  | `run_await_result` | 只读 composite | 终态/活性等待 + compact（窗口见 `docs/usage/supervise.md` 的 MCP 等待节；CLI `runs wait` 走 `runWait.js`）。 |
  | `run_delivery_reverify` | 审计式重验证 | 委托 `runDeliveryReverify.js`（CLI `runs delivery reverify` 与 MCP 共用）：同一未变 commit 重跑原始 assertion（逐字节不可改），Lead 只能追加 setup；可重入/崩溃安全，每链至多一条 outcome，每交付至多两条链（第二条须 `attempt: 2` 且第一条以可重验码失败）；永不自动 accept/reject；原始/effective verification 与 reverify 链事实保留。 |
  | `run_continue` | 交付或只读 / Lead 授权 | 对终态可续运行授权 ONE 回合：`turn:resume` 续同一 provider-native 会话（§4.10）；交付复用父 retained worktree、打包新 child delivery，只读仍只读。首轮由带交付或只读的后台派发自动建立（Git 顶层、无覆盖、后端可复用会话、预算与槽可用）；子 `delivery` 可省：继承父 `run.started` 合同事实，不扩大 scope。资格检查覆盖输入/delivery、父身份/终态/acceptance、谱系与 provider session、workspace/delivery、backend+model、角色、能力、retained worktree、并发占用，先于 mutation。转换幂等事务化；spawn 前失败恢复父 worktree、清 child transcript、释放 claim；外部漂移不覆盖。WAO 不推断 correction/scope/verification/retry/acceptance；child delivery 的 review/decide 仍归 Lead。 |

  opaque uuid、Lead id、workspace 路径、active lineage runId 永不出现在 MCP 输出。
### 1.3 读面与纠偏的应用服务

- **只读 run 声明（advisory，无硬门）**：`run_dispatch` 顶层 `readOnly:true` / CLI `run --read-only` 是 Lead 的**声明**而非门——链路"声明 → 强制隔离 → 观察"。`runDispatch.js` 与 `RunManager.start` 双层拒绝 `readOnly × delivery`（`read_only_delivery_conflict`）；强制 ephemeral 隔离（覆盖 isolate flag；非复用轮是源仓私有克隆，只隔离默认工作目录，显式写源仓路径挡不住；§4.3①），复用轮在 `<runDir>/.lead-workspace/clones/` 的按代私有克隆里跑（§4.10）；非复用轮建树失败 fail-closed（typed `read_only_worktree_required`，不降级原 cwd），start 恰一次写 `run.read_only_declared`（空 payload，幂等 append 唯一写入点）。`composeReadOnlyExecutionContract` 前置进 `task.roleContract`：start/resume 同拼法；resume 只认本 run 绑定声明事件，不支持 `supportsRoleContract` 的 backend fail closed，只读 resume 在 `run.started` 记下的隔离树里执行；合同不进 `rolePin.sha256` 或复用角色哈希。`runReadOnlyObservation.js` 在同一快照投影 `readOnlyObservation`（闭集 `no_writes_observed | writes_observed | unknown`，`source:"transcript_file_events"`，`observedFileCount`/`writtenPaths`（脱敏 repo-relative，≤25）/`writtenPathCount`/`writtenPathsTruncated`）；权威 = 各恰一条绑定 `run.started`（绝对 worktreePath）与声明事件；不可求值/缺失/歧义 → `unknown`（fail-closed）。**诚实口径与 Owner 约束**：报当前快照；`no_writes_observed` 是"未观察到写"；`complete:true` 仅终态且全部可求值；越界写不停止、不失败、不改写自然终态——纯 advisory，终审归 Lead。未声明 run 输出字节不变；细节见 `docs/usage/supervise.md`。
- **可观测性**两个消费者面共用同一事实投影：`runActivity.js` 单快照读取并做 workspace/runId 绑定，`runActivityProjection.js` 负责七类活动事件、脱敏、控制字符清洗、有界 excerpt 与冻结 cursor；MCP `run_activity` 用紧凑 Lead 页面。`ownerDashboardServer.js` 是独立观察边界：只绑 `127.0.0.1`，核对 Host 与数据接口 `Sec-Fetch-Site`（无口令，同机其他账户可读），严格 GET/query/CSP/no-store，只复用上述 services；`wao dashboard` 找或拉起本运行目录常驻实例（`status`/`stop`/`restart`），服务 `/v2` 静态 UI（`/` 302 到 `/v2/`；旧界面退役）。`ownerReadModel.js` 每 5 秒刷新，`ownerAttention.js` 从同一快照推导事项，供 `/api/overview|workers|attention|worker*|artifact|period`（含 `worker/stream`）与 `/api/quota`（车道页额度）。Owner 页面只读，不直接解析 JSONL，合同见 `docs/usage.md`。看板速度：读模型按 basis 累计 `modelRequests`；`/api/period` 按车道×basis 给 speed（总输出÷总时长，decode/step/turn 分开；turn 只计 `excludesToolTime:true`）；`/api/worker` 给近 5 分钟 tokensPerSec（按 `endedAtMs`，非 ts）；均排除 `generationMs<=0`，页面取 decode→step→turn 带 basis。`runScopeObservation.js` 投影 `scopeObservation`（闭集 `within_declared_paths | outside_declared_paths | unknown`，`source:"transcript_file_events"`，`observedFileCount`/`outsidePaths`（脱敏 repo-relative，≤25）/`outsidePathCount`/`outsidePathsTruncated`）：`complete:true` = 快照终态且每条确认 `file_written` 在恰好一个有效合同权威（绑定 runId 的 `run.started` 绝对 worktreePath + 非空合法 `delivery.allowedPaths`）下可求值；不证明完整性、语义、验证或验收，也不表示仍在运行。运行中按当前快照报 `within_declared_paths`/`outside_declared_paths`（`complete:false`）；权威缺失、歧义、畸形或路径不可求值 → `unknown`。Windows containment 按平台大小写折叠，输出先 exact-secret 脱敏再 bound。
- **运行中显式纠正**：`runCorrection.js` 是 workspace-bound application service，也是唯一纠偏入口。在途通道是内部事实：派发服务按后端 `supportsInFlightCorrection` 推导 `correctable`，写进 `run.background_submitted.correctable`（旧运行无此事实=无通道；resume 从它恢复，恢复不了就拒绝续跑）。有通道时 `run_correct` 以 bounded `correctionId` + prompt 把 Lead 明确指令追加到原 run，由 runner 串行 claim 送入同一 provider 进程；无通道时 Lead 可显式 `stopThenContinue:true` + `observedSeq`：先做与 `run_continue` 同一份只读预检（不停），再 `run_stop`，最后走原 `run_continue` 完整复验（已停未续如实回报）。requested/claimed/delivered/delivery_failed/rejected 是转录事实；queued≠delivered≠executed。不换 worktree、不扩大 delivery contract、不自动 stop/retry/accept；语义归 Lead。
- **submitted-stage 与 Owner 详情**：`runStageProjection.js` 从单 run 快照投影 `accepted | spawned | active | terminal | unknown` 事实阶段，只由 durable submitted/started/activity/terminal facts 建立，不预测进度、不判断产品语义。Owner 看板（`/v2`）用读模型阶段投影把未进入 active 的运行显示为 Starting；侧栏异步响应按选择代次丢弃迟到答案。
### 1.4 其余要点：工具面冻结、结果自描述、三钟分离、恢复与边界

- **冻结工具面**：WAO 暴露**恰好 17 个 always-registered MCP 工具**；"always-registered" = 任何完成 MCP 接入的宿主连接后全部工具可独立调用。接入通路闭集与宿主能力由 `src/hostAdapters/hostDescriptors.js` 冻结描述符表唯一承载；host-neutral stdio 片段（`mcp bind`）是兜底接入。这是**呈现层**，不是权限/路由/runtime-name 适配器：代码里没有按 Claude/Codex/Kimi/OpenCode 的分支，也不依赖 `tools/list_changed` 或运行期动态注册。字节稳定性**分层**：`name` 与注册顺序逐字节冻结；`inputSchema`/`outputSchema`/`annotations` 由 description 剥离 SHA-256 契约哈希锁定（仅 additive + 显式重冻结记录）；`description` 可修订，受字节天花板约束、每次修订附 Lead 复核记录；演进 additive-first。减面两级：L1 降级（工具撤出工具面，能力由现有工具或 MCP resources 承接）由 Lead 裁定并记决定；L2 真删除能力本身须 Owner 明示。字节预算：description、wire、hostVisible 三条冻结线以 `test/mcp-surface/m12-10-tool-surface.test.js` 为准，只在 Owner 批准的批次重冻，硬顶归 Owner；工具已按工具模块化（`src/mcp/tools/<tool>.js`）；注册顺序由 `src/mcp/server.js` 的注册调用顺序固定，构造时与 `toolSurface.js` 的冻结顺序自检。红线（不做）：精简/完整两套工具面、动态隐藏工具、通用 meta-tool、跨工具 `$defs`/`$ref`、先删 output schema、放宽枚举、控制面内嵌代码沙箱、自动化批量验收或重派。单一冻结来源 `src/mcp/toolSurface.js`（frozen 17 + 唯一性/计数/被删工具不回面；server.js 构造期 deepEqual 自检）；playbook catalog 不在工具面内，由 MCP resources（`wao://playbooks` summary + `{id}`）承载。stdio argv parser 把残留旧 profile 参数当未知 flag 忽略；`--registry`/`--run-dir`/`--workspace-root` 解析逐字节不变；`DRILLDOWN_TOOLS` 均在 17 内。没有跨调用共享项目选择：目标由每次 `expectedWorkspaceRoot` 给出，绑定事实由 `lead_preflight.workspace` 给出；等待由 `run_await_result`、`run_delivery` 带 `waitMs` 与 CLI `runs wait --until-settled` 承担。
- **Self-Describing Results**：恰好三个 standalone MCP 成功结果——`run_await_result`/`run_delivery`/`run_diagnose`（CLI `runs wait` 同一目录，source 键 `run_wait`）——携 REQUIRED `semanticNotes`（1..4 条），每条恰三键 `{id, meaning, doesNotMean}`（id 冻结 namespaced 闭集值；meaning 一句确定性事实；doesNotMean 0..2 条确定性非含义）。无 `scope`/`semanticsRef`，详情 URI `wao://semantics/{id}`。SSOT `src/application/runSemanticsNotes.js`（冻结目录 + 纯 selector，无 runtime/backend 分支、无动态模型文本、不回显 transcript/provider/path/prompt/command/session）；事实输入取自 `OBSERVATION_OUTCOMES`/`TERMINATION_SOURCES`/`DIAGNOSIS_CATEGORIES`/delivery readiness·verification。application 层强制 1..4 条、每串有界、id 唯一、精确三键、目录成员、≤2048 字节 UTF-8（空数组 fail closed）；未知 source tool fail closed；未知/缺失值退化到 `observation.unknown`/`termination.unknown`/`diagnosis.unknown`，永不动态回显（未知/缺失 observation outcome 不误归 `observation.point_in_time`）。selector：`observation.read_failure` 排除终止 note；终止来源闭集 completion/execution_deadline/manual/provider/backend/control_plane/unknown；delivery note 明确 passed **不是** acceptance、**永不建议** accept/reject/repackage，已请求未 settle（`deliveryRequested:true`/`deliveryAvailable:false`/无 verification·failure）投影 `delivery.waiting` 而非 `not_requested`；diagnosis 只述事实、不给处方。只读 resources：`wao://semantics`（summary；与 `wao://playbooks` 同等）与 `wao://semantics/{id}`（ResourceTemplate；未知/畸形 id 返回固定安全文本且不回显请求 id）。MCP adapter 在严格 output parse 前 attach notes；output schema 的 `id` 用有界 shape（namespace pattern + 长度，派生自 SSOT），`ID_SET` 仍是 catalog 唯一权威、每个 selector 只发 catalog id。错误响应固定且无 structuredContent（BASE 拆分在 `src/mcp/tools/run_delivery.js` 供 standalone 派生）；工具描述只说 semanticNotes 自解释、详情在资源。
- **三钟分离**：(1) **派发侧等待窗（waitTimeout，默认禁用；观察预算而非执行死线）**——Lead 一次调用愿等多久；到期只写 `run.observation_deadline_reached` 并通知（前台 CLI 打印指引；CLI `runs wait` 窗口到期 exit 0 即此形），**绝不终止 worker**——终止只剩 Lead 显式 stop 与硬安全线（tokenBudget/workdir_escape）。(2) **后端请求超时**——单次后端调用（HTTP/进程 spawn/collect 拉取）的网络/IO 超时，与 run 生命周期正交，按 `config.timeout` 链生效。(3) **Lead 观察等待（`run_await_result` / CLI `runs wait` 的 `waitMs`）**——long-poll 阻塞上限（区间、缺省、`--until-settled` 收口与 `nextStep` 见 `docs/usage/supervise.md`），只决定一次调用等多久。三者解耦：到时只返回 liveness/通知让 Lead 决策，不杀 worker。
- **retained-candidate recovery**：`run_delivery_repackage` 支持 `disallowed_scope`、`backend_failed`、`process_missing` 三类闭集 provenance。`backend_failed` 仅在绑定 delivery run 以 `backend_error|backend_stream_ended` 唯一失败、runtime 已 `run.stop_verified`、无冲突事实、worktree 仍在 exact base 且完整非空 inventory 可证明时投影；`process_missing` 覆盖两形：已请求 delivery 且 detached runner/provider 进程被保守证明消失的 run，仍处 `pending|submitted|running` 时为非终态候选（存活判据见 `docs/usage/delivery.md` 候选清单），由 `run_delivery_repackage` 先原子结算（`run.process_missing_confirmed` + 到 `failed`）再打包；被 `runs settle` 结算成 failed 后仍保留候选。带续跑历史（`run.rerun`/`resume_claimed`）的非终态 run 不是候选——先 `runs settle`，其后 repackage 接受历史 rerun。WAO 只机械保全并重封装；`allowedPaths` 与语义接受仍由 Lead 提供，系统不自动扩域、重试、恢复 provider session 或作 decision。
- **repackage CAS 政策错误**：`transcript.js` 的 `RepackageCasPolicyError` + 冻结 `REPACKAGE_CAS_POLICY_CODES` 是 application `REPACKAGE_REJECTION_CODES` 的子集；application 在审计边界内按类型和码双判转换。CAS 锁内读失败直接重抛；未知码/普通错误不转换，事件集不变。
- Backend 只负责 worker runtime。
- Skill 是 Lead 指导层（`SKILL.md`），不在运行时依赖图中保存状态。
- Transcript 是 run truth SSOT。等价的 state-changing operation（无论来自 MCP 还是 CLI）必须调用同一 service，产生相同 transcript durable facts 和 outcome；read-only query 不制造 transcript 事件，返回语义等价的结构化结果。

### 1.5 依赖方向与 Worker 输入不变量

**依赖方向**：上层依赖下层，下层不知道上层。横切层只读 transcript + 发事件，不参与调度决策。

**Worker 输入不变量**：
- Lead 的 `SKILL.md`、roadmap、跨 worker 上下文和编排职责**不得注入 worker**。
- Worker 接收 bounded task prompt。
- Worker 可以接收稳定 role contract 和必要安全/运行时约束。
  - **角色合同注入**：由 backend 能力声明驱动——RunManager 仅当 `backend.supportsRoleContract === true` 才允许带角色（严格相等，其余类型 fail closed），**不按 runtime 名称分支**。`systemPrompt` 经 `resolveRoleContractPath` **相对 WAO 安装根**解析（从模块 URL 推导，非 `process.cwd()`），故同一 registry + 角色文件可用于任意目标项目。**加载时序**：start 在创建 transcript 和 spawn 前；resume 在读取既有 transcript 后、任何 append/spawn 前（失败时 transcript 字节不变）。不支持注入的 backend 配 `systemPrompt` 在这两个时点 fail-closed：start 抛错，resume 显式抛错而非静默返回 null。注入方式：claude-code `--append-system-prompt <内容>`（恰一次，用内容不用路径消除 TOCTOU）；codex `-c developer_instructions=<安全 TOML>`（append 到 developer message，不替换 base）；kimi-web 固定分隔组合 role+task（role 在前，各恰一次，prompt 级引导，非系统级权限隔离）；deepseek-acp per-dispatch `--patch` personaPrefix；zcode 拼进 `session/send` content 前缀。逐 backend 条件见 `src/backends/factory.js`（生成面 `docs/surface/`）；差异只在 backend 内。Lead/model 不能经 MCP/CLI 覆盖角色（strict schema 不收 `systemPrompt`/`roleContract`/`rolePath`）。**WAO 不把角色合同保存为 `prompt.sent`/控制面输入**——transcript 只持久化原始 task prompt（worker 输出可能引用或复述角色内容，故不宣称 transcript 永远不含角色正文）。
  - **canonical worker identity**：身份闭集 SSOT 是 `src/canonicalAgentId.js`（`isValidCanonicalAgentId` + `safeProjectAgentId`：`[A-Za-z0-9._-]`、1..128；dependency-free、root-level）。`composeRoleContractWithIdentity` 是唯一组合函数，**只接受已验证 canonical id**——非法 id（含 newline/whitespace/injection）不得以任何形式进入提示词（直接拒绝加身份头，只返回角色正文）。start/resume 同走它，结果一致、角色合同恰注入一次；只有配了角色合同的 agent 加身份头，未配 systemPrompt 行为不变。身份头不伪装成 Lead task prompt（`prompt.sent` 仍只存原始 task prompt）。registry normalization 用同一 SSOT：非法 registry id 在 transcript/spawn 前以**固定安全错误**拒绝（不回显恶意 id；是配置合法性校验，非语义门禁）。`extractCanonicalAgentId(events, expectedRunId)`：**只有每个事件都有与 `expectedRunId` 一致的 `runId` 且同一个合法 canonical agentId** 才返回该 id；缺失、冲突、非法或跨 run 一律 `"unknown"`（不抛错、不伪造、不是自动停止门）。status/wait/collect 传入请求 runId，复用各自已读的同一快照（不额外读 transcript/registry/文件系统）。`run_dispatch`/`run_status`/`run_await_result`/`run_collect` 的 output schema 用共享长度/字符合同声明 `agentId`、根对象 strict，返回 `OUTPUT.parse(payload)`；malformed/extra/超长/injection 折叠为既有固定安全错误。显式 lane+role 与别名派发的身份头由解析出的 lane/role 生成（`lane=<laneId> role=<roleId>`，接线席位名不入头），`run.started` 同步记 `laneId`/`roleId`/`resolvedFrom`；resume 对 explicit 与别名 run 从这组钉住事实重建（缺失或不合字母表即 `identity_pin_invalid`）；legacy 派发保持 agentId 头。
  - **worker evidence discipline**：`composeRoleContractWithIdentity` 在身份头与角色正文之间恰一次注入固定的控制面证据纪律块（`WORKER_EVIDENCE_DISCIPLINE`；唯一正文在 `src/application/roleContract.js`，本段只述语义）。(1) **WQ-01 grounding**：对仓库路径/端点/符号/模块/API 形状/测试行为做具体断言前先查仓库证据，最终报告给出支撑的 repo-relative 路径/符号/测试；未验证断言标 unverified/uncertain。(2) **WQ-02 async/state**：改动 async/有状态 UI 或 query-gating 行为时，枚举适用状态（normal、loading、error、missing、unparseable、stale-data-plus-error）并测每个适用状态及高风险组合；省略须说明不适用。该块是 **worker 执行/汇报纪律，不是语义验收规则**：不引入 parser、scorecard、自动重试/打回、自动门或接受决策，**Lead 仍是唯一语义裁判**。只对已有非空 role contract 且 agentId 合法的 worker 生效（start/resume 同一 SSOT，恰一次）；无 role contract 或非法 agentId 行为不变；随既有 roleContract transport 注入，不新增能力门，也不强制不支持角色注入的 backend；六种正式 canonical 身份的组成串除 agentId 外逐字节一致（无 runtime/席位分支）。
- Transcript 与控制面仍由 WAO/Lead 所有。

---

## 2. L1：运行时抽象

> **本章是 "runtime-agnostic" 承诺的技术落点**（定义见 `docs/01-prd.md` §1）。
> 强承诺：控制平面（L2）不针对具体 runtime 写分支——同一套 RunManager / 状态机 /
> scorecard，对所有 runtime 一视同仁。加新 runtime = 写一个 Backend 类 + parser，
> 控制平面一行不改。本章定义的就是这个承诺赖以成立的接口契约。

### 2.1 Backend 接口（核心）

五个 runtime（claude-code / codex / deepseek-acp / kimi-web / zcode）实现同一接口；上层只面对接口，不碰传输细节（HTTP/stdio）。

```js
interface Backend {
  spawn(agent: AgentDef, task: TaskInput): Promise<RunHandle>;
  messages?(...): Promise<MessagePage>;          // HTTP serve 型
  healthCheck?(serveUrl: string): Promise<HealthResult>; // HTTP serve 型
}
```

```js
interface RunHandle {
  backendSessionId: string;              // backend 侧会话标识
  messageId?: string;                    // 投递消息 id（若支持）
  events(signal?, opts?): AsyncIterable<RunEvent>; // 屏蔽 HTTP 轮询 / stdio 流式
  abort(): Promise<void>;
}
```

> **能力标志（provider 中立契约）**：Backend 声明静态布尔能力，闭集七轴：`supportsRoleContract`（角色合同 argv 注入）、`supportsSessionReuse`（provider 原生会话复用）、`supportsInFlightCorrection`、`replayByRespawn`、`reportsTokenUsage`、`reportsCommandExitCode`、`enforcesWriteSandbox`。RunManager 在 spawn 前 fail-closed 校验（严格 `=== true`，未声明读 false）；共享编排只读布尔值，不按 runtime 名/agentId 分支；逐 backend 值见 `docs/surface/certification.md`。

### 2.2 RunEvent（统一事件流）

无论 kimi-web 的 REST 轮询、claude-code 的"读 stdout"还是 ACP 的
JSON-RPC 通知，在 Backend 实现内部被翻译成**同一个事件序列**。

```js
type RunEvent =
  | { kind: "message", role: "user"|"assistant"|"system", parts: Part[] }
  | { kind: "tool_use", tool: string, input: unknown }
  | { kind: "tool_result", tool: string, output: unknown, isError: boolean }
  | { kind: "command", command: string, exitCode?: number }   // shell 命令（证据链）
  | { kind: "write_intent", path: string, toolCallId: string,
      correlationStatus: "tracked"|"missing_tool_call_id"|"duplicate_tool_call_id"|"pending_limit" }
                                                               // 未确认的写入意图（containment telemetry）
  | { kind: "file_written", path: string, toolCallId?: string } // 已确认写入（证据链）
  | { kind: "thinking", text?: string, truncated?: boolean }
  | { kind: "runtime_activity",
      status: "initialized"|"streaming"|"provider_retry"|"process_active"|"files_changed"|"serve_active" } // payload-free
  | { kind: "model_request", basis: "decode"|"step"|"turn", outputTokens: number, generationMs: number, firstTokenMs?: number, endedAtMs?: number, excludesToolTime?: boolean }
  | { kind: "metrics", tokens?: TokenUsage, costUsd?: number, durationMs?: number,
      usageScope?: "run"|"session"|"unknown", firstRequest?: { input?: number, cacheRead?: number } }
  | { kind: "done", reason: "completed"|"failed", error?: string, marker?: "completed_empty" };
```

```js
interface Part { type: "text"; text: string; }
interface TokenUsage {
  input?: number;
  output?: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
}
interface MessagePage { data: Message[]; cursor: { previous: string|null; next: string|null }; }
interface HealthResult { ok: boolean; status?: number; error?: string; }
```

**关键**：`command`/`file_written`/`tool_use`/`tool_result` 供 scorecard 证据链；`write_intent` 为未确认写入意图（delivery 无法关联/重复/超上限 fail closed），同一 `toolCallId` 成功结果才确认 `file_written`；由 Backend 提取。thinking ≤4000（头1000+尾3000），先脱敏后截断、不存 signature、非产出。`runtime_activity` 是闭集零 payload 活性投影：不透传 stream delta/retry error/session/model id/延迟。`done.marker` 闭集 `{completed_empty}` 只挂 completed：传输成功却无效应（非空白 assistant 文本/command/file_written/tool_use/tool_result）；thinking/runtime_activity/metrics 只算活性不算效应。`model_request` 非产出/体征，不进 Lead 面，只供 Owner（§1）；step=请求开始→完成（含首字等待、不含工具），decode 需可信首字+终点，turn 扣工具并集带 `excludesToolTime:true`，残缺或扣后≤0不发。abort 的 aborted 属 RunManager 状态机（§4），非 done reason。`cacheRead`/`cacheWrite` 与 `reasoning` 不同维度；cache creation 不算 reasoning。`tokens.input` 保留上游原值；后端类 `inputIncludesCacheRead` 定缓存占比分母（含 `cacheRead÷input`；不含 `cacheRead÷(input+cacheRead)`；未知→未知）。后端类 `outputIncludesReasoning`（true output 含思考/false 另加/unknown）：预算/`usageTotals` 仅 true 不另加，余者另加；`model_request.outputTokens` 按此折成含思考量。`usageScope` 标 `run.metrics` 本运行（`run`）/会话累计（`session`）；旧转录缺此字段按 `legacyUsageScope`（缺省取 `usageScope`），否则按记下数。`firstRequest` 仅看得到逐请求用量时出现，记首个请求 input/cacheRead。

**assistant message 分段**：一条 assistant message 对应上游一**段逻辑发言**，按发生先后发出（叙述与最终回答分开；ACP 等流式分片先在适配器合并）。**最后一条非空** assistant message 即运行回答，读取端（会审、compact、`collect --final`）取它。不承诺 message 与工具事件穿插顺序；"completed 却没有回答"按整轮判（整轮无一段非空发言才算），各 backend 据此收口、不伪造。停止时未落盘发言不保证记录（可能丢失或在终态后），各后端一致。

### 2.3 AgentDef（registry 条目规范化后）

```js
interface AgentDef {
  id: string;                    // canonical：[A-Za-z0-9._-]，1..128
  backend: "claude-code" | "codex" | "deepseek-acp" | "kimi-web" | "zcode";
                                 // 闭集：成员增减属 Owner 决策
  cwd: string;                   // 非空字符串
  serveUrl?: string;             // kimi-web 必填（连同 model.id、tokenEnv）；kimiHome/serveWorkspaceDir 可选（绝对路径）
  tokenEnv?: string;             // kimi-web 必填：bearer token 的 env 名
  binary?: string;               // 进程式可省（走 PATH）；zcode 必填：zcode.cjs 绝对路径（桌面更新会改安装路径）
  args?: string[];               // 额外启动参数；zcode 的 model.id 必填，<providerId>/<modelId>（恰好一个 "/"，两段非空）
  credentialEnv?: string;        // deepseek-acp 必填：只声明 env 名，值不进 registry
  // deepseek-acp：dsh --profile acp --patch <containment>，角色合同非空时再加 --patch <role-contract>；model 块只收 {id, providerID}；
  // reasoning.effort 只收 low/high/max（其余 validateAgentPolicy 拒绝）
  sessionReuse?: "lead_workspace" | null;
  // 闭集；null/缺省=每次新 provider 会话。同一 MCP Lead 会话在同一 Git workspace 再问同一专家时复用
  // provider 会话/cache，但每次仍开新 WAO run/transcript 独立监督。
}
```

`registry.js` 的 `normalizeAgent(id, agent)` 是条目规范化单一真相：校验 id 形状、backend 闭集成员与各 backend 必填字段，错误固定安全、不回显原始 id。`readRegistry` 句柄含 `listAgents()`/`getAgent(id, overrides)`（坏条目抛）、`effectiveEntries()`（未 normalize 部分投影），同次合成带 `laneView()`/`laneProfiles()`/`laneById()`/`dispatchHolds()`/`dashboardHiddenLanes()`/`laneUsages()`；走 `listAgents()` 的 CLI `registry list`/`serve`/`run` 与 MCP 按车道+角色派发，坏条目整体失败；CLI `registry validate` 逐条 normalize、汇总问题，有则 exit 1；MCP `lead_preflight` workers 走部分投影（`docs/usage/host.md`）。

**生效条目**：任何路径的注册表都与本安装 `config/lanes.json` 合成——车道四轴
（backend、model.id、model.providerID、reasoning.effort）与默认接线（wiring）来自车道表，
`laneOverrides[id]` 的顶层键整键替换；`agents` 里的自包含条目永不合并；
`ownerRules`/`lanePolicy` 只进车道视图/名册 join（`docs/usage/lanes.md`）。撞车道 id 报 `registry_migration_required`。表不可用即抛
`lanes_merge_unavailable`，不回退旧值。一次请求只读一次车道表；后台 runner 只认派发方传的
`--lanes-merge sha256:<hex>`，缺参或表已变就在起跑前拒绝。只读面与执行链（派发/续接/
纠偏/停止/会审/会话释放）都在入口合成一次句柄往下传；暂停说明来自 `dispatchHolds()`。

部分投影：`getRegistryInventoryWithIssues({registryPath, runDir, registry?, ...})` 逐条 normalize——有效条目经共享 `projectInventoryEntry` 与严格路径**逐字同形**投影；失败条目投影为一条有界安全 issue（闭集 `code ∈ {invalid_id, invalid_configuration}`；`agentId` 仅 canonical 时投影否则 `null`；不回显原始 id/error/配置/路径/凭据；上限 `REGISTRY_ISSUES_CAP=32` + `issuesTruncated`）。返回 `{agents, issues, issuesTruncated}`。整表源不可读或非法 JSON 仍由 `readRegistry` 抛错——另一类失败，绝不伪造成部分结果。MCP `lead_preflight` workers 走此路径。WAO 始终 advisory：部分结果从不 auto-stop 派发、不换 worker、不把坏条目标记 healthy。

### 2.4 Backend 工厂

`src/backends/factory.js` 的 `backendFor(agent)` 是唯一构造工厂：闭集每个成员返回
对应 backend 类（kimi-web 构造可注入 fetch；claude-code / codex /
zcode 注入 waoCliPath；deepseek-acp 零参构造），未知 backend 抛错。
所有构造点（backgroundRunner / commands 层）共用它；构造零副作用。
`backendCapabilitySnapshot(agent)` 静态构造并读取闭集能力声明（未知 backend →
null，能力面不猜）。

### 2.5 ProcessBackend（进程式 runtime）

驱动"一个进程 = 一次会话、stdout 流式产出"的 runtime（claude-code / codex）。
zcode 是独立的 `ZcodeBackend`（`src/backends/zcode.js`），不继承本类。

**zcode 自动收口口径**：只在运行**完全没有生命体征**时自动收口；有生命体征就没有自动上限。本运行起的后台命令或子代理没结束，或结束通知还没答复，都不算完成。快速出口：本轮主轮请求 `failed` 且 `retryable:false` 或已到 maxAttempts，5 秒宽限内链尾没被新请求换掉，失败后的快照仍未完成 → `done(failed)`，文案带上游摘要；`turn.terminal` 不加速。三道收口门：零 part 阶段的 silentTimeout 与 120 拍思考预算（未配置前者时）；已有产出后的停滞预算 `min(600s, max(300s, 3×本轮已恢复的最大静默间隙))`。生命体征（任一成立即不收口）：快照落了新 part 或既有工具调用落了新证据；最近 60s 收到模型流分片（含本运行的子代理）；工具子进程（含作业）30s 观察窗内 CPU ≥20 ms/s、I/O ≥64 KB/s 或有进程新生/退出；同一观察窗内工作目录改动/未跟踪清单、mtime 或大小变化；本轮主轮请求的上游重试已安排（`model_retry_scheduled`）且在其退避窗内。凭子进程、文件或重试退避续命时各落一条 `runtime_activity`（`process_active`/`files_changed`/`provider_retry`，每种至多每分钟一条；模型流每分钟一条 `streaming`）；重试安排的作废与去重见 `src/backends/factory.js` 的 vitalSigns。观察得出"没有活动"后再看一拍仍无进展才收口；错误文案写明读数（模型流/子进程/文件变化），停滞门文案含 `no vital signs, bounded exit`，上游状态已知时附有界摘要；进程快照失败下一拍重取，停滞门静默满 600s、零 part 门连续三次才按取不到处理；非 Windows 且非 git 目录时子进程与工作目录两项不适用、立即收口。协议错误、传输关闭等"证据不可信"失败立即收口；轮询只留一个 `session/messages` 在途、不设超时，一拍没应答按无进展计。判读见 `docs/troubleshooting.md` §6.9。

```js
class ProcessBackend implements Backend {
  constructor({ parserClass, buildArgs }) { ... }
  async spawn(agent, task): Promise<RunHandle> {
    // 1. 启动子进程：spawn(binary, [...args, ...buildPromptArgs(task.prompt)], { cwd: agent.cwd })
    // 2. 用 parser 把 stdout/stderr 流翻译成 RunEvent
    // 3. 进程隔离：Node 内置 Windows Job Object（父进程终止 → OS 杀全部子进程树，
    //    §4.3）+ abort 时 taskkill /pid /T /F 主动杀树
    // 4. 返回 RunHandle，events 来自 parser 的输出流
  }
}
```

**parser** 是 ProcessBackend 的核心差异点：不同 runtime 的 stdout 格式不同，格式
逻辑全在注入的 parserClass（`src/backends/parsers/`：claudeCode / codex /
lineStream）。提取不到结构化证据（如 tool_use）时降级为 message 事件，不让整个
run 失败——降级而非崩溃。

**parser 契约**：
```js
interface StreamParser {
  feed(chunk: Buffer|string): RunEvent[];   // 喂入 stdout chunk，吐出解析出的事件
  flush(): RunEvent[];                        // 流结束时收尾
  failureReason?(): { runtime, message } | null; // 可选：非零退出且没产出 done 时拼进报错的失败原话（先脱敏后截断）
}
```

`EventQueue` 必须先排空消费者暂停期间到达的事件，再兑现 closed：快速子进程可能在
RunManager 等待 transcript I/O 时就产出 `message` + `done` 并退出；队列已 closed
不构成跳过 `done` 的理由。

**完成收口兜底**：进程式 backend 流结束无显式 done 时按 exit code 收口：0 → `done(completed)`，非 0 → `done(failed)`（`run.error` 如 `process exited with code 1`）。exit 0 只证明传输完成，不是可用产出证据：可用效应与 `completed_empty` 标法见 §2.2；此类 completed 由诊断归类 `no_effect` + `completed_empty`（`DIAGNOSIS_CODES` SSOT 在 `src/diagnosis.js`，经 `isValidDiagnosisCode` 配对；**failed** 的 no_effect run 仍 `code=null`，正常 completed 仍 `none/null`，有效的 tool-only/command-only/file-written 完成仍判 `none`）。ProcessBackend 在流边界对"成功但无可用产出"直接打 `completed_empty`（parser `done(completed)` 与 exit-0 兜底两条路径都生效）。判读见 `docs/troubleshooting.md` §6.3。

**静默门（silentTimeout）**：解析顺序为调用参数 → registry 条目 → 全局配置（§8）。进程式 backend 读流超过该时长仍无 parser 事件 → `done(failed)`（"silent timeout"）；kimi-web 提交后超过该时长本轮 turn 仍未出现 → silent fail，未配置时连续 8 拍不见本轮 turn 同样失败收口（turn 出现后由无进展出口接管，见 `src/backends/factory.js` 的 vitalSigns）。判读见 `docs/troubleshooting.md` §6.6。

**worker 环境与输出边界**：
- 进程式 worker 不整体继承 `process.env`：backend 只拷贝固定 OS/runtime 允许名单、分配给该 backend 的凭据通道、非密钥名 `agent.env` 与 WAO 控制变量。
- `agent.env` 禁止密钥形状名字；registry 只声明继承的凭据通道名，不存凭据值。
- 显式分配的凭据通道值一律脱敏（不管通道名）；密钥形状环境名（含代理 URL）下不短于 8 字符的值，在事件进 RunManager 内存前、JSONL 落盘前、raw-capture/stdout/stderr 诊断汇里精确匹配脱敏。raw capture 用 UTF-8 流式脱敏器：跨 chunk 或码点字节拆开的值也能移除。
- backend 可声明纯字符串 `runtimeEnv(agent, task)` 控制变量，不承载凭据。Claude Code 用它禁用内建 subagent、fork 与 auto-memory（只留 `--agents` 给的只读 `investigator`），并仅在 delivery mode 禁用 runtime 自带 Git instructions（`CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1`），避免绕过 WAO 的派发与 commit 所有权；claude-code backend 启用 `--include-partial-messages`，init/streaming/provider retry 投影为 `runtime_activity`（stream delta 固定间隔采样；规则与 cache 口径见 §2.2）；普通一次性 run 用 `--no-session-persistence`（显式 session reuse 不用）。
- 这是暴露面收敛，不是强隔离边界：同一 OS 身份下 worker 仍能查看自己的运行时凭据或凭据文件。强隔离需要 broker/身份边界。

#### 2.5a DeepSeekAcpBackend（DSH ACP 集成面）

`DeepSeekAcpBackend`（`src/backends/deepSeekAcp.js`）驱动上游 shipped 的 `dsh --profile acp --patch <containment>`（角色合同非空时再加 `--patch <role-contract>`），经 stdio 讲 ACP（JSON-RPC 2.0、换行分隔）；`binary` 缺省 `dsh`。车道配置见 `docs/usage/lanes.md`，车道组合与认证见 `docs/certification-runbook.md`「DSH 通道适用限制与能力交叉警告」，wire 证据与复现资产见 `scripts/reliability/dsh-acp/`（evidence/*.json）。

- **协议面**：`initialize`/`session/new`/`session/prompt`/`session/close`（abort 加 `session/cancel`）。`session/prompt` 响应只在整轮结束到达，spawn 在握手后返回 handle；过程事实经 `session/update` 通知投影。`session/request_permission` 必须应答且受会话与终态约束：非本次绑定 sessionId 或终态已排队 → cancelled（绝不 allow）并留痕；通过会话与终态检查后，首个 `allow_once`/`allow_always` 选项须带字符串 `optionId` 才选中（否则走 reject 或 cancelled）；仅 reject 类或未知 kind → 选中 reject（无 reject 可选 → cancelled）；无可选项 → cancelled。应答以 system message 入队转录（不是 usable effect）；终态已排队后到达的应答，审计消息可能来不及落盘。
- **containment**：操作员安装的 `~/.wao/runtimes/dsh-acp/wao-contain.patch.yml`（依据 = `scripts/reliability/dsh-acp/wao-contain-safe.patch.yml`）在 preflight 与 spawn 双重校验；缺失或不匹配 → 拒绝派发（fail-closed）。WAO 只 detect/invoke/report；compose 层 `disabled` 是唯一真 containment，不是 OS 级沙箱。
- **角色合同**：per-dispatch OS temp 独占目录（`wao-dsh-acp-*`）里的 `--patch` 覆盖 `system-prompt.personaPrefix`，结构化序列化（标量经 JSON 转义），无凭据、不进 transcript；backend finally/stop 清理，启动时 best-effort 清扫陈旧孤儿目录（只删本前缀，不碰 runtimes/ 与会话存储）。
- **事件投影**：`agent_message_chunk` → assistant message；`agent_thought_chunk` 成段落带正文 thinking（段内有界 streaming）；`tool_call`（title 即真名）→ tool_use，写类另发 write_intent，shell 终态发 command（无退出码）；`tool_call_update` 终态 → tool_result，write 类**关联成功**才发 file_written，pending/in_progress 不当成功；toolCallId 缺失/空 → 关联不可靠（§2.2）：不发 write_intent/file_written，降级 tool_use 留痕；缺 id 的终态 update 留痕丢弃、不发 tool_result；重复 toolCallId 的 tool_call 拒覆盖待确认路径（保首个）留痕；同 id 重复/乱序终态取首个、余者忽略留痕（handle.anomalies）；usage_update 是上下文占用观察，不计 metrics——本轮用量读 dsh 会话文件，读不到就没有。未绑定 sessionId 的 update 丢弃；未知 sessionUpdate/status → fail-closed failed。
- **终态映射**：`end_turn` → completed（无可用效应补 `completed_empty`）；ACP `stopReason` 为 `cancelled`/`refusal`/`max_tokens`/`max_turn_requests` → `done(failed)` 加错误文本（状态转移原因 `backend_error`）；未知 stopReason → failed；断链（终态尚未排队时 transport close）→ 补 failed。
- **tripwire（检测非阻止）**：wire 上出现 `subagent`/`subagent_fork`/`spawn_teammate` 工具调用即终态 failed——副作用可能已发生。
- **能力与 policy**：七轴逐值见 `docs/surface/certification.md`（含 `supportsSessionReuse=true` 的 lane/delivery 范围、`supportsInFlightCorrection` 决定在途纠偏通道）。关联面事实：会话复用挂 transcript SSOT（opaqueUuid→routing 条目 runId→前任何 `session.created.backendSessionId`），resume 信封只带前任 WAO runId，ACP sessionId 由 spawn 按 runId 绑定读取器取回、in-process 送达（绝不进 argv）；关联缺失/损坏/上游拒绝一律 fail-closed，不静默新会话。`validateAgentPolicy`：model 只收 `{id, providerID}`，其余子字段拒绝；未配 model 时新会话取 profile 缺省，resume 沿用恢复会话的模型。model 与 reasoning effort 只在配置时于 session/new 后、prompt 前经 `session/set_config_option` 下发并核对回显（未配置项跳过），响应未确认即 fail-closed；resume 用 session/resume 的 configOptions 只读核对，不符即拒；下发与应答以 system message 转录。reasoning effort 只放行六值闭集 ∩ ACP 四档（off/low/high/max）= low/high/max，其余固定文案拒绝。

### 2.6 KimiWebBackend 的 worker serve

kimi-web 车道指向一个本机 `kimi web` serve（`serveUrl`）。WAO 对这个 serve 的生命周期只做两件事，其余（状态、清扫、回收）是 `wao serve` 的手动命令，操作见 `docs/usage/lanes.md`「kimi 车道的 worker serve」：

- **按需拉起**（`src/backends/kimiServeStart.js` 的 `ensureServeRunning`）：车道声明了 `serveWorkspaceDir` 时，每次派发在建会话之前探一次回环端口；只有"连接被拒"才拉起。按端口的启动锁去重，有活着的 serve 进程就只等不拉，拉起后核对子进程落在哪个端口，落错就请它优雅退出。
- **空闲退出**（`src/backends/kimiServeIdleWatch.js`）：WAO 自己拉起的 serve（按需拉起、`serve recycle` 重启）带一个看护进程。启动看护的函数由调用方注入：kimi-web backend 交给按需拉起，serve 命令交给 recycle；只给本次拉起、应答正常、落在目标端口上的那个子进程配。
  - **判定：** 默认与归档两面会话列表都没有 busy / main_turn_active，且会话 id 集合不变，算空闲；读不到的拍不算空闲。
  - **关停：** 连续空闲满 30 分钟，抢同一把启动锁并复核仍空闲；关停前再核对端口上的实例仍是被看护的 pid，才请 serve 优雅关停。启动锁是命名管道独占锁，持锁进程退出即释放，不按时间接管；拉起后还没就绪的子进程另记一条按端口的待就绪记录，它还活着时后来的派发只等不拉。
  - **退出：** 看护的退出原因是闭集 `IDLE_WATCH_EXIT_REASONS`。

两者都不杀进程。serve 的子进程环境剔除密钥类变量、`WAO_*`、`CLAUDE*` / `ANTHROPIC*`，并注入 `WAO_IN_WORKER=1` 与有效主目录（`stripServeEnvVars` / `kimiServeChildEnv`）。

---

## 3. Transcript（数据持久化）

每个 run 一个 JSONL 转录文件，每行一个 JSON 事件；Transcript 是 run 事实的唯一权威，恢复、scorecard、metrics、诊断都从事件重建，不依赖内存。新 run 写 `runs/projects/<slug>/<runId>.jsonl`，旧平铺 `runs/<runId>.jsonl` 只读兼容，定位一律经 `src/projectBuckets.js` 解析链。事件类型登记表见 `src/transcriptEvents.js`（人读清单为生成层 `docs/surface/transcript-events.md`）；迁移操作见 `docs/usage/transcript.md`。

### 3.1 事件结构

```js
interface TranscriptEvent {
  ts: string;            // ISO timestamp
  runId: string;
  agentId: string;
  type: string;          // 见 §3.2
  seq?: number;          // 单调递增序号，恢复定位续读；legacy 可缺席
  ...payload;
}
```

信封字段（`ts`/`seq`/`runId`/`agentId`/`type`）是权威的，payload 字段不能覆盖它们。payload、转移批次与转移 reason 在 append 前经过同一 secret redactor。

### 3.2 事件类型清单

事件名与说明的唯一可编辑真值源是代码登记表 `TRANSCRIPT_EVENT_REGISTRY`（`src/transcriptEvents.js`，冻结闭集）：每个事件一行——何时写、载荷约束、闭集指针、兼容说明，必要时带 legacy 标记。人读清单由生成层 `docs/surface/transcript-events.md` 承载（`npm run gen:surface` 再生成，字节新鲜度由 `docsSurface.test.js` 守卫）；`docs/usage/transcript.md` 指向同一清单，不维护第二份表格。

写入侧守卫保证"代码写出的每种事件都已登记"：`src/transcript.js` 的所有写出口（公开 `append`、`transitionState` 接受/拒绝两套批量、决定/repackage/verification/reverify/correction 的各 CAS 方法）共用一个事件序列化入口，序列化前查登记表。测试基建显式开严格模式（`WAO_TRANSCRIPT_EVENT_STRICT=1`，经 `buildCanonicalChildEnv` 对两个测试入口统一设置）：写出未登记类型立即抛错；被吞掉的异常写出由进程退出钩子置非零退出码。生产默认关闭：绝不丢弃事件，至多对每种类型警告一次。

`run.message` 不是落盘事件类型；它只是传给 scorecard 的 message 快照，因此不进登记表。

### 3.3 Transcript API

```js
class JsonlTranscript {
  constructor(filePath, context: { runId, agentId, initialSeq? }) {}
  async append(type, payload?): Promise<TranscriptEvent>  // 自动加 ts + seq
  async appendReadOnlyDeclared()                           // 只读声明恰一次（幂等）
  async appendUnlessTerminal(type, payload?)               // 未终态才写；已认领终态 → {accepted:false, state}
  async transitionState(from, to, reason, options?)        // 原子终态仲裁（first terminal wins）
  async tryAppendDecision({ decision, reason })            // 原子 first-decision-wins
  // 其余 tryAppend*/tryClaim* 同款：append lock 内读-判-写
}
async function readTranscript(filePath): Promise<TranscriptEvent[]>
function findLatest(events, type): TranscriptEvent | undefined
function findLatestBound/findFirstBound(events, type, runId)  // runId 绑定读取
function findState(events): RunState        // 优先 run.state_change，legacy 按末事件兜底
function findLastEventSeq(events): number   // 续读点；legacy 无 seq 返回 0
```

终态仲裁与 stop 副作用所有权见 §4.1；delivery 决定面见 §4.9。

**历史身份投影**（读取侧消费 `run.started` 自带事实，`src/application/identityProjection.js` 纯函数）：历史 run 的车道身份从 `run.started` 的 backend/model/providerID/providerKey 派生，不从当前注册表回填；转录没记角色的 roleId 为空（如实未记录）。名字不在当前车道表里的（含车道化之前的旧席位名）显示为 unknown。

---

## 4. L2：控制平面

### 4.1 状态机

```
pending ── backend.spawn 成功 ──→ submitted ── 首个事件 ──→ running
running ── done 且 reason="completed" 且 scorecard 通过 ──→ completed
running ── done 且 reason="failed"，或 scorecard（hard）不通过，
          或硬安全线（budget_exceeded / workdir_escape 等）──→ failed
running ── abort() / stop ──→ aborted
```

```js
type RunState =
  | "pending" | "submitted" | "running"
  | "completed" | "failed" | "aborted" | "timed_out";
```

`timed_out` 不是可达终态：等待窗到期只通知、不终止监督（§1「三钟分离」）。状态值保留在类型与 `TERMINAL_STATES` 中，仅为读取 legacy 转录（findState/诊断/投影不得回归）。

**转移规则（代码判定，绝不依赖 LLM）**：
- `pending→submitted`：`backend.spawn` 成功返回
- `submitted→running`：收到首个非 `done` 的 backend 事件。`message` 记 `first_message`；其余事件（`metrics`/`thinking`/`runtime_activity`/`command`/`tool_use`/`tool_result`/`file_written`/`write_intent`）记 `first_event`。`metrics` 落 `run.metrics`，其余落 `run.event`（`model_request` 不触发 running）。首个事件就是 `done` 时直接收口，不经过 running。
- `running→completed`：收到 `done` 且 `reason==="completed"` **且 scorecard 通过**。scorecard 默认 warn：无 rules 时默认 `requireEvidence:warn`，不通过仅记 `scorecard.warn` 不转 failed（仍 completed）；`--scorecard-mode hard` 升级硬闸、`off` 关闭。
- `running→failed`：`done` 且 `reason==="failed"`，或 scorecard 不通过（hard 模式），或硬安全线触发（`budget_exceeded`/`workdir_escape` 等）
- `running→aborted`：`abort()` 调用

reason 写入侧闭集 SSOT：`STATE_CHANGE_REASONS`（`src/transcript.js`）。CLI `retry` 把任务重新派发为新 run，不把旧 run 转回 pending。

**每次转移写 `run.state_change` 事件**，含 `{ from, to, reason }`。

**跨进程终态仲裁**：`JsonlTranscript.transitionState` 在 append lock 内原子完成（读→查终态→分 seq→批 append）。**first terminal wins**：本运行已有终态（本 runId 的 terminal `run.state_change` 或 legacy terminal fact；外来 runId 不算；事件范围 = 本 runId 事件加首条非空 runId 前的无 runId 前缀，legacy terminal fact 只在该范围无状态转移时兜底）时，后续转移（含 `running`/`submitted` 复活）被拒并写 `run.state_change_rejected`。写入侧另有 `expectedLastSeq`/`targetSinceSeq` 锁内守卫（`observed_seq_changed`/`target_changed`），被拒同落审计。RunManager/Run 决定合法转移；Transcript 只管原子提交与终态不可逆。

**stop 副作用所有权**：`stop` 先 `transitionState` claim `aborted`，只有 accepted winner 做破坏性副作用（taskkill / backend.abort），loser 零副作用。`run.stop_requested` 经 `attemptEvents` 同批提交（accepted: stop_requested → run.aborted{verification:"pending"} → state_change；rejected: stop_requested → state_change_rejected），不提前单独 append。winner 后追加 `run.stop_verified`（进程死或服务端会话静默）或 `run.stop_unverified`（可能仍活 + raiseAlert）。`verified` 以后置 PID 存活检查为准（exitCode=0 不单独即 verified，PID 可复用/僵尸）：`isPidAlive` 仅 `ESRCH` 为 false，`EPERM`/未知为 true；taskkill 后 `waitForPidExit`（5 轮×200ms，可注入）补偿 PID 回收延迟，耗尽仍 alive → unverified + raiseAlert。两类事件记 `outcome`/`taskkillCalled`/`taskkillExitCode`/`processAliveBefore`/`processAliveAfter`（进程路径）或 `backend`/`method`/`taskkillCalled`（服务端路径）。

**停止路由按会话事实决定**（不按 backend 名）：`proc_<pid>` 占位 id 与"provider 原生会话 id + `session.created.hostPid`"走进程树击杀；有 `serveUrl` 的走服务端中止（解析不出不 claim）；resume 重放（`run.rerun` 晚于 `session.created`）后取新进程；三者皆无 → 拒绝并提示手动结束 worker。Lead 面 stop（MCP/CLI）必带 justification：`reason`（6–400 字符）与 `observedSeq`（决定时位置）；其后 worker 事件超 2 分钟或有续跑认领/重放 → 拒绝、零事件零副作用；快照后认领前由锁内 `targetSinceSeq` 再挡（`target_changed`：有审计、零终态、零击杀）。不带 justification 是内部/机制测试路径，不检查。

**无效 PID 边界**：`stop` 在 claim 前验证 process session PID（`Number.isInteger(pid) && pid > 0`）。无效 PID（`proc_not-a-number` / `proc_0` / `proc_-1`）不进 `processStop`、不 claim 终态、不 taskkill，保持原状态；记 `stop_requested` + `stop_unverified{outcome:"invalid_pid"}` + raiseAlert。CLI 输出 `stopped:false / outcome:"invalid_pid" / terminalAccepted:false / terminalState:<原状态>`，据此区分 metadata 损坏与进程已退出（`already_exited`/verified）。`isPidAlive` 可注入（`probe=process.kill`），测试不依赖真实 PID。
### 4.2 RunManager

```js
class RunManager {
  constructor({ config, readRegistry, transcriptDir, backendFor,
                packageDeliveryFn, verifyDeliveryFn,
                userEnvReader, createWorktreeFn }) {}

  async start(agentId, options): Promise<Run>
  async resume(runId, options): Promise<Run | null>
  async abort(runId, reason?): Promise<void>
  async abortAll(reason): Promise<void>  // SIGINT / 进程退出时 abort 全部活跃 run
  list(): Run[]
}

interface Run {
  runId: string;
  agentId: string;
  state: RunState;
  transcript: JsonlTranscript;
  waitForCompletion(opts): Promise<WaitResult>;
  abort(reason?): Promise<void>;
}
```

`packageDeliveryFn`/`verifyDeliveryFn`/`userEnvReader`/`createWorktreeFn` 等为可注入测试缝。

**start**：一切可判定的拒绝都在任何转录写入、worktree、spawn 之前（fail-closed、零副作用）——嵌套派发门、registry 读取与 `validateAgentPolicy`、角色合同能力门（`supportsRoleContract === true`）、delivery 校验（须 persistent worktree）、sessionReuse/correctable 能力门、readOnly×delivery 互斥、派发 cwd 存在性、凭据可用性、调用预算 preflight（`preflightInvocation`）。通过后：建 transcript（runId 校验 + 分桶 decide-once）→（如隔离）建 worktree（不复用会话的只读 run 是私有克隆）→ append `run.started` + `state_change(pending)` → `backend.spawn` → append `session.created` + `state_change(submitted)` → 注册 activeRuns → 返回 Run。options：`prompt`/`cwd`/`tags`、`isolate`、`scorecard`/`scorecardMode`、`fireAndForget`、`requireCertified`/`certFreshnessDays`、delivery（§4.7）、`sessionReuse`（§4.10）、`correctable`、`readOnly`、`modelOverride`/`reasoningOverride`（与 requireCertified、sessionReuse 互斥）、`taskType`/`retryOf`。

**resume**：读 transcript（分桶解析链）；已终态 → null。读取按 runId 绑定（`session.created`/`run.started`/`prompt.sent` 取绑定首条；无信封 legacy 拒绝）。delivery run 从 `run.started` 重建上下文并经 `prepareDeliveryRequest` + `proveLinkedWorktree` 复验，失败 → null。顺序：读快照记最后 seq → 预检 → `resume_claimed`+`expectedLastSeq` 原子认领（→ submitted）→ spawn → `run.rerun` 未终态才写。认领被拒为 `ResumeClaimConflictError`（observed_seq_changed/terminal/rerun_rejected）：不起进程或清理新进程（abort+核验+dispose）再抛；spawn 后抛错同款清理。scorecard rules、model/reasoning 覆盖、角色（`run.started.rolePin` 路径 + 正文 sha256，不符即 `role_contract_drift`——零 respawn、转录字节不变）从该 run 持久化事实重建。`run_continue` 以谱系根 `run.started` 事实重建子 run（身份材料见 §4.10），角色正文变了或不可加载即 `role_contract_drift`；explicit/alias 父档同样可续，子运行按根钉住的车道+角色经与显式派发同一解析重建（runner `--lane`/`--role`），不回退席位默认帽。

**事件消费循环**（`start`/`resume` 内部启动，不阻塞调用方）：
```
for await (const ev of handle.events):
  transcript.append("run.event", ev)
  if state===submitted 且 ev 是 message/证据事件: state → running
  if ev.kind === "metrics": 预算闸检查（tokenBudget）
  if ev.kind === "done": 根据 reason 转到终态
  if ev.kind === "command" / file_written / tool_*: 记录证据（供 scorecard）
```

### 4.3 隔离

| 维度 | 机制 |
|------|------|
| 文件 | 每个 run 一棵独立树（`<sourceCwd>/.wao-worktrees/<runId>`，分支 `wao/<runId>`）：ephemeral 只读 run 是源仓的私有克隆（分支在克隆里），其余是 git worktree；按策略保留或清理，上了锁（`git worktree lock`）的树，回收、清退、`wao worktree remove` 与 `runs verify-commit` 的临时树清理都不删；`.wao-worktrees/` 是 git exclude 稳定规则：创建首个 worktree 前在仓库本地 `.git/info/exclude` 写入恰好一条根忽略规则（不编辑 tracked `.gitignore`、不隐藏任意 worker 产出、树删除后保留；保留既有 exclude 字节含 BOM/CRLF/LF、对已存在的精确规则幂等；`git worktree add` 失败保留不回滚，仅 exclude ensure 自身 write/read-back verify 失败才回滚到调用前字节；与 host activation 的 marker block 互相独立） |
| 进程 | Node 内置 Job Object（被动 OS 级：父进程终止→子进程全杀）+ `taskkill /T /F` 主动 abort；隔离与击杀不实现自定义 Job Object；zcode 停滞门另挂一个只观测的作业，仅 Windows |
| 网络 | 没有按 run 分配端口的机制 |

**Worktree 策略与回收路径**（config 可选；解析优先级见 §8）：回收路径四条。① `ephemeral`（readOnly 非复用强制隔离）——源仓私有克隆（`git clone --shared`，自有 config/refs/工作树登记；`run.started` 记 `worktreeForm: "private_clone"` 与完整 `worktreeBaseCommit`）。终态且停止确认后（未确认记 `run.worktree_release_skipped`）先查证据再删：除 `refs/stash` 外全部引用与 HEAD 可达、基点不可达的提交在源仓对象库都找得到（只认对象在哪）、HEAD 附着 `wao/<runId>`、克隆里无别的工作树登记，才删整个目录（不查脏，删不掉记 `still_present`）；否则保留并记 `run.worktree_branch_kept`（`uniqueCommits` 或闭集 `reason`）。Run 构造前退出（pending 被拒、认证门、fire-and-forget 护栏、spawn 失败）没有可核验句柄，走同一处置；spawn 后才被拒的不删。无 `worktreeForm` 的旧转录按链接树处理：释放树并回收零独有提交的 `wao/<runId>`（`git branch -d`，best-effort）。未删克隆在回收计划归 `tree_protection`/`private_clone` 保留。② 交付验收——accepted 只记裁决、不释放；线系树与上游会话留着供续接，由下文人工清退回收。③ `runs lineage-close`——释放成员树（分支保留）。④ 终态自动回收（只删树，分支一律保留）——普通 `persistent` 树在终态收尾（停止验证后、`run.cleanup_done` 前）释放；适用对象：派发时无 sessionReuse 路由、不是 run_lineage 成员、无绑定 `run.delivery_created`（打包成功的交付——undecided/rejected/accepted——一律不碰；打包失败且树全净的在适用对象内）。删除条件全部成立才删：路径取自本 run 绑定的 `run.started.worktreePath` 且身份可证（父段 `.wao-worktrees`、目录名即 runId、路径链无 symlink/junction、在 git worktree 登记、非源工作树、真实路径等于绑定 `run.started.cwd` 下 `.wao-worktrees/<runId>`、与绑定源仓库同 common git dir）；绑定终态已落盘且停止已确认；内容全净——`git status --porcelain=v1 -z --untracked-files=all --ignored=matching` 为空（ignored 产物也算内容；skip-worktree/assume-unchanged/子模块等清点不了的形态保留）；HEAD 附着 `wao/<runId>` 且等于分支 tip（detached/漂移保留）；树下无嵌套运行树（在册或未登记但有内容）；不在使用中——删前扫全部转录：别的未终态 run 的 `run.started.cwd` 或 `worktreePath` 在本树内（真实路径比较）→ 保留（`tree_in_use`，带占用者 runId）；无可用 `run.started` 的未终态 run，提交时 cwd 在本树内也算占用；位置证不了、存储读不出或解析出错也保留，记 `occupancy_unprovable`。任一条读不出或不成立就保留并记闭集原因（`run.worktree_release_skipped{reason}`）。删前不跟进链接遍历整棵树，有目录链接（git 删树会跟进去）、悬空链接或读不出的目录就不删，否则 `git worktree remove` 不加 force；没删、失败或删后仍在都记 `still_present`；强删用不跟进链接的 `rmSync` 加定向清本树登记，树根本身是链接时不动；`persistent` 不满足条件时保留便于检查产出。

**人工清退**（`wao worktree reclaim`）：自动路径之外的树（含已裁决交付的线系树及其上游会话）与 `wao/*` 分支，批量清退走计划。计划只读生成并打印 sha256，`--apply` 须带同一 sha256；分支先全量进 bundle，删前逐项复核（步骤与保留闭集见 `docs/usage/maintenance.md`）。由 Lead 逐条审阅计划并判定是否 apply，宿主仓由该仓的 Lead 判定；用户只对两件事点头：标"删除即丢弃未提交内容"的项须逐项事先同意（有不同意就不 apply、调整后重新生成计划；bundle 只保全分支历史；树里的受控改动与未忽略新文件删前另存进记录的 `dirty/`，被忽略的文件不存），以及删除 bundle。Lead 只执行计划里的回收项与生成时 `--include` 点名的 `include_required` 项，其余保留类不动，拿不准的列给用户；事后汇报回收了什么、bundle 与记录在哪、哪些保留、跳过或失败。

**运行目录里的私有克隆及其回收**：会审席的谱系克隆在 `<runDir>/.consult-lineage/clones/`，只读复用轮的按代克隆在 `<runDir>/.lead-workspace/clones/`（都不在被审仓里），不走上面四条自动回收，只由 `wao worktree reclaim` 的 `lineageClones` / `leadWorkspaceClones` 面回收：直接扫目录（覆盖所有源根）；回收项、保留原因与 apply 步骤见 `docs/usage/maintenance.md`，合同见 §4.10。

**cleanup**（终态时确定性执行，幂等，失败记事件不抛错）：serve 类 backend 会话兜底 abort + 停止验证（验证失败告警，不阻断终态）；上游会话卫生（能力声明的 backend、仅 completed 的 run 释放上游 provider 会话；failed/aborted 的会话留作取证）；backend `dispose` 回收自建临时工件（如 native OAuth 隔离目录）；append `run.cleanup_done`（清理失败写 `run.cleanup_error`）。

### 4.4 调度 / 限并发（未实现）

没有调度器、信号量与优先级队列：并行度由调用方决定。

### 4.5 可重入单进程与后台 runner

WAO 的两种进程形态（前台 CLI 与 detached runner）共用同一 RunManager/transcript 生命周期：

**可重入单进程（CLI）**：每次 CLI 调用读 transcript 恢复状态；前台 `run` 存活期间持有活跃 run，Ctrl+C abort。后台 run（CLI `run --background`、MCP `run_dispatch`）由 detached runner（`src/backgroundRunner.js`）承载：分离子进程（经 WMI 启动桥脱离宿主作业；提示词经 stdin 交接）驱动 `waitForCompletion` 并写转录，派发进程退出不影响它。runner stderr 落 runDir 的 `.runner-<runId>.stderr`（退出码 0 且为空时删除）：只作诊断证据、不参与状态判定，原样落盘，展示时脱敏、限长。运行、交付验证与全量期间保持唤醒，持有期间按用户屏保设置代启屏保（`keepAwake.js`；`WAO_KEEP_AWAKE=0` 关闭）。

### 4.6 Coder Delivery Contract v1

控制平面（而非 worker）把 isolated worktree 的产出打包成 atomic delivery commit；worker 只准备变更，不创建 commit。

**模块边界**：`src/delivery.js` 是 deep module，只依赖 Node built-ins，不 import CLI / RunManager / transcript / backend / role 模块。Git 通过 `execFileSync("git", args)` 结构化参数调用，**禁止 shell-built command string**。

**API（v1）**：`inspectDelivery(input) -> proposed DeliveryRef`（只读、fail-closed）；`packageDelivery(input) -> committed DeliveryRef`（re-inspect + stage + one commit）。

**DeliveryRef v1**：`{ schemaVersion:1, kind:"git_commit", runId, baseCommit（full hash）, deliveryCommit（null = proposed，打包后 full hash）, branch:"wao/run_...", worktreePath（解析后的绝对路径）, changedFiles[]（仓库相对路径，unique、字典序）, verification:{ status:"pending"|"passed"|"failed"|"unavailable"（初始 pending）, commands[]（无可跑验证时为 `[]` 并同时带 unavailableReason；请求规格里两者二选一）, 可选 append-only：setupCommands[]（Lead 环境准备，先于 commands）、setupResults[]（每条 setup 的安全事实）、environment:{tempPerAttempt}（布尔、无路径）、failedPhase?:"setup"|"assertion"（failed 时）、verificationTimeoutMs?（每命令预算） }, acceptance:{ status:"pending"|"accepted"|"rejected"（初始 pending）, reviewerType:"lead_agent" }, integration:{ status:"pending"|"integrated", targetCommit }（初始 `{status:"pending", targetCommit:null}`） }`。

**写入边界**：delivery execution contract 把 process cwd / `WAO_TARGET_CWD` 声明为唯一授权 workspace。RunManager 对 `write_intent` 与已确认 `file_written` 原始路径做词法 + realpath 边界判断（解析 junction/symlink；win32 先归一 MSYS 盘符路径）。Write/Edit/MultiEdit 先产生带 opaque `toolCallId` 的 `write_intent`（写入完成前发；kimi 只从在途帧发；claude-code 缺 id、重复或超帽时照发但不记 `tracked`，按无法关联处理），匹配的成功结果才确认 `file_written`（路径：kimi/zcode/codex 取完成帧，claude-code/deepseek 取意图）；run 完成时仍有未确认意图也 fail closed。越界、无法关联或无法证明在 worktree 内 → `run.isolation_violation(code=workdir_escape)`，packaging 前转 failed。物理位置无法证明时短暂重试（最多 3 次），`physical_outside` 同样复核（真越界会一直在），仍不能证明则附闭集 `errorCode`、闭集外原码与相对路径；写后 ENOENT 只在同一 `toolCallId` 已有一条判在树内的 `write_intent`、原文路径完全一致、ENOENT 来自目标本身（根目录解析失败不算）、路径不带不受支持的前缀、无 `..` 段且每段是规范 Win32 段时放行一次（写了又删）；只有 `file_written` 而无该意图仍拒绝。越界原因另附闭集 `destination` 与脱敏上报路径、解析后落点、最后一次 realpath 的物理落点与物理越界层级；诊断与看板显示。物理落点与上报路径走同一脱敏：遮盖已知值与支持的凭据形状、折叠当前用户主目录、转义控制字符并限 300 字符；其他用户名、主机名、业务目录名可能保留。该机制不解析命令文本，也不等同于 OS filesystem sandbox；backend 未报告的写入只能靠后续 artifact proof 发现。`enforcesWriteSandbox` 车道（codex）每次调用显式 workspace-write：可写面 = 工作目录 + 系统临时目录，活体证据 `sandboxEnforcement`。后端可声明 `deliveryContractSupplement` 追加合同条款（codex：可读取本轮生图缓存并拷进授权路径），start/resume 同样附上。

**readiness 投影联动**：`isolation_failed` 与 `isolationFailure:{code:"workdir_escape"}` 的投影与判定见 §1 `runDelivery.js` 条目。

**worker 可见的授权清单**：`composeDeliveryExecutionContract({allowedPaths})`（`src/application/roleContract.js`）把 AUTHORIZED WORK SCOPE 块附加到 delivery execution contract——单行 `AUTHORIZED_PATHS_JSON`（`encodeAuthorizedPathsJson` 转义行分隔符与 DEL/C1，恒为一行，路径伪造不了合同字段）逐字节声明精确写路径契约（segment-boundary 大小写敏感匹配 + 越界时 `SCOPE_EXPANSION_REQUIRED` 上报而非编辑）。块只声明 scope，不替换或放松 packaging containment。合同还固定声明：工具写入（含临时文件、探针、scratch，scratch 放 `.wao/runs/`）只落在授权 workspace 内、其余写手段不豁免（测试命令在系统临时目录下建的仓库与文件除外）；不读凭据与密钥库、不枚举环境变量（可用变量并报告是否设置）；已启动的命令、子代理与后台任务收齐输出与退出状态、停掉自起进程后再作答，停进程只经启动它的工具或确切 pid，不按模式匹配（runner 命令行带 run id）。续修轮：claude-code 与 codex 的会话级通道续接时不采用新值，二者声明 `resumeKeepsSessionInstructions`，由 `ProcessBackend` 把本轮 roleContract 以 `[WAO control plane]` 开头重述在提示词前，放宽的 allowedPaths 才到得了 worker；首轮交付合同（带授权清单时）与只读合同末行预先写明该重述来自同一控制面、替换此前各份（codex 不让用户消息改写 developer 级指令，没有这句会拒收），只读合同那句还写明不带只读合同的重述当轮不再只读（同一角色先只读、后普通派发会复用原会话）；`prompt.sent` 仍只记 Lead 的提示词。

**worker 可见的验证清单**：交付开始、每轮续修与 resume 重放时，`composeTaskPromptWithDeliveryVerification`（`src/application/roleContract.js`）把本轮生效、WAO 之后要跑的验证命令（`prepareDeliveryRequest` 规范化后，含 profile 展开，setup 在前）以单行 `VERIFICATION_SETUP_COMMANDS_JSON` / `VERIFICATION_COMMANDS_JSON`（与 `AUTHORIZED_PATHS_JSON` 同一编码器）和可选 `VERIFICATION_TIMEOUT_MS` 接在任务正文末尾，块头另有一条：只跑任务需要的测试，任务书没要求不跑全量（清单由 WAO 事后跑）。它不进角色合同与交付合同（走命令行、预算紧，合同哈希钉住续修），不进 `prompt.sent`；启动预算预判看加块后的正文。命令原文随正文到模型方：凭据只经环境变量引用。

**两道 containment 门**（时序分明，机械判定，不裁决语义、不自动 stop）：

1. **观察到的**写路径位于 isolated worktree **之外** → `run.isolation_violation(code=workdir_escape)`，在 packaging **之前**转 failed（readiness `isolation_failed`，无 packaging/decision 面）。
2. 位于 worktree **之内**但与 `delivery.allowedPaths` 不匹配或越出 path-segment boundary → packaging **期间**以 `disallowed_path` 拒绝（retained candidate 保留，`run_delivery_repackage` 无模型重封装）。

**Packaging ownership**：worker 不创建 delivery commit。打包前索引先重置到基线（`git reset -q`，不动工作树；重置失败照旧 `pre_staged_changes` fail-closed），重置的暂存路径清单（有界，截断如实标注）作 DeliveryRef 的 `stagedResetPaths` 随 `run.delivery_created`（失败时随 `run.delivery_failed`）落转录。随后重新 inspect 只 stage inspected 授权路径（`git add -A -- <changedFiles...>`），再用 Git **plumbing** 创建 commit：`git write-tree` 捕获 staged index tree → `git commit-tree <tree> -p <baseCommit>`（message 经 stdin，identity 经子进程 env 传 `WAO Delivery <wao-delivery@local>`）→ `git update-ref refs/heads/<branch> <candidate> <baseCommit>` 原子 CAS 更新 branch ref（expected-old-value 防并发）。

**Hooks 不参与机械打包**：`commit-tree` + `update-ref` 是 plumbing 命令，**不执行任何 repository hooks**。Git hooks 属于项目验证策略，由 `DeliveryRef.verification.commands` 显式执行；机械 packager 确定性地把已检查的 index tree 变成 commit。不改 git config，也不签名。

**Post-commit integrity gate**：`update-ref` 后统一验证八项不变量——(1) HEAD === candidateCommit；(2)–(7) 都按不可变的 candidateCommit 读：(2) parent = baseCommit，(3) `baseCommit..candidateCommit` 恰好 1 个 commit，(4) `candidateCommit^{tree}` === write-tree 输出，(5) committed files = inspected changedFiles（精确集合等价），(6) commit message 精确为 `wao-delivery: <runId>`，(7) author/committer 精确为 WAO process identity，(8) worktree 干净（`git status --porcelain=v1 -z --untracked-files=all` 为空）。ignored 文件不出现不影响成功。全通过才返回 DeliveryRef。

**Packaging failure cleanup**（三类失败路径）：
- **staging mismatch**：`git reset -q --` 恢复 index 到 base，保留 working-tree；验证 HEAD 在 base、index 为空。
- **commit-tree / update-ref CAS 失败**：同上恢复并验证（CAS 保护，branch 未动）；candidate object 不可达。
- **post-update-ref integrity 失败**：`git reset --mixed -q --end-of-options <canonicalBase>` 把 branch HEAD 移回 base（不用 `--hard`、不用 `clean`），保留所有 working-tree 文件内容，重新验证 HEAD === baseCommit 且 cached diff 为空；只有验证成功才声称 restored。

rollback 本身失败时抛 `deliveryCode=cleanup_failed`（保留原始失败类别/摘要，不吞错误、不虚报恢复）。

重复 packaging（HEAD 已在 delivery commit）被 base mismatch 拦截，不创建第二个 commit。

**Fail-closed**（inspection + packaging 均适用）：empty diff、disallowed path（不在 allowedPaths 或 path-segment boundary 越界）、non-Git path、primary checkout（非 linked worktree）、detached HEAD、wrong branch、base commit mismatch、ephemeral/non-persistent isolation、invalid runId（ref 注入/路径遍历）、invalid allowedPaths（空 segment/重复分隔符/根 "/"、"."、".."、绝对或盘符路径；**单个尾分隔符在写入口归一化放行**，段边界前缀语义见 isPathAllowed）、invalid baseCommit（`--` 开头 option 注入）、whitespace-only verification — 均拒绝，不静默改写。仅 packaging 另拒 pre-staged changes（重置失败或被忽略的暂存新增）。

**生命周期**：
```
worker output → delivery_created → verification_passed|failed → lead_accepted|rejected → integrated
```
worker 进程完成 ≠ code delivery 完成。

### 4.7 Run delivery mode 集成

**RunManager.start() option**：

```js
delivery: {
  mode: "git_commit_v1",             // 可省：唯一支持的模式，缺省即它
  allowedPaths: ["src", "test/"],     // 文件或目录，按字面匹配，目录放行其下全部；含 * ? 的条目被拒（不是通配）
  verificationCommands: ["npm test"], // 或 verificationUnavailableReason: "..."
  verificationSetupCommands: ["..."], // 可选：assertion 前顺序执行的环境准备命令
  verificationTimeoutMs: 600000       // 可选：per-command 执行预算（整数 [1000,7200000]）
}
```

`delivery` 缺席：不产生任何 delivery Git 调用或事件，行为同普通 run。`delivery` present：`mode` 缺省 `git_commit_v1`，并要求 `{type:"worktree", strategy:"persistent"}` 隔离。worktree 创建前经 `prepareDeliveryRequest()` 验证（SSOT 在 `src/delivery.js`，字段/闭界/MCP zod 同源）；非法值在副作用前拒绝：`allowedPaths` 为 `invalid_allowed_paths`，其余 `invalid_verification`。CLI `run --delivery-spec-file` 内容是**内层 delivery 对象**，不带 `{"delivery":...}` 外层包装（那是 MCP `run_dispatch` 参数形状）；同一 SSOT 解析，带外层包装被拒并附 INNER 提示。worktree 创建后、spawn 前捕获 base commit。`run.started` 扩展 `delivery:{mode, baseCommit, allowedPaths, verificationCommands|verificationUnavailableReason, verificationSetupCommands?, verificationTimeoutMs?}`（后两项仅声明时出现）。`resume()` 从 `run.started.delivery` 重建 context 并重新经同一 SSOT 校验。

**Packaging 时序**（`waitForCompletion` completed 路径内）：

```text
backend done:completed
  → scorecard (如有 rules)
  → hard scorecard failed: failed 路径，不打包
  → re-check external terminal
  → if terminal exists: loser result, no package
  → packageDelivery(deliveryContext)
     → success: transition completed
     → failure: transition failed
  → transition accepted: 返回成功/失败合同
  → transition rejected (race): 返回既有终态 + delivery/deliveryError 事实
```

**Terminal arbitration**（`transitionState`，first-terminal-wins）：
- `run.delivery_created` / `run.delivery_failed` 作为 `attemptEvents` 写入：无论 transition 被接受还是输给先到的外部终态，delivery 事实都落在同一原子批次——不存在"delivery commit 已创建但转录无事实"的窗口。
- `run.completed` / `run.error{phase:"delivery"}` 是 `factEvents`：只在 accepted transition 中写入。
- Race（外部终态在 packaging 期间先赢）：返回 loser result，携带 `delivery`/`deliveryError`；不回滚已创建的 DeliveryRef（isolated recoverable artifact）。

**`waitForCompletion` result contract**：
- 每个非抛出的 terminal result 都带一致布尔：`completed`、`failed`、`aborted`、`timedOut`——恰好一个为 true 且与终态一致。
- 成功：`{completed:true, failed:false, aborted:false, timedOut:false, messages, evidence, metrics, delivery}`——`delivery` 是完整 DeliveryRef。
- 打包失败：`{completed:false, failed:true, aborted:false, timedOut:false, messages, evidence, metrics, deliveryError:{code, message, errorClass?}}`——结构化非抛出；`errorClass` 为可选键，取值闭集的单一权威在 `src/deliveryErrorClass.js`。
- budget 超限、abort、hard scorecard fail 返回同一结构化 terminal 形状，且不调用 packager。accepted 的 backend failure 是例外路径：持久化 `run.error` + terminal `failed` 后抛出。
- 等待窗到期不是终态（见 §4.1）：定时器只写 `run.observation_deadline_reached` + 回调 `onObservationDeadline`，不 abort、不产生 `timed_out`；到期后终态仍是自然的 completed/failed（或外部 stop 的 aborted）。`timedOut:true` 只对 legacy timed_out 转录出现（loser 沿用既有终态）。到期事实在 CLI/runner 结果上以 `observationDeadlineReached:true` 呈现（additive）。

**事件排序**：
- 成功：`scorecard.checked`（如有）→ `run.delivery_created` → `run.completed` → `run.state_change completed`（seq 连续）。
- 打包失败：`run.delivery_failed` → `run.error phase=delivery` → `run.state_change failed`（seq 连续）。

**终态与候选投影只认本 run 的信封**：`run_delivery`（point-in-time 与 `--wait-ms`）的 `terminalState` 只由本 run 自身信封事件计算：外 run/伪造终态行不可见，不可归属按 `pending` 非终态处理。同一绑定保护四个面：候选投影（`backend_failed` / `process_missing` / isolation 结算门）只由本 run 事件门控，外 run 的 `completed`/`failed` 尾条既不能把真实 failed 读成 completed，也不能为非 failed run 武装候选门；runManager 采纳外部终态与后台 runner 启动/解析失败的 `run.error`+`failed` 落盘都只认带 runId 信封的写入，外 run 伪终态不压制失败事实、不跳过打包。合法全绑定 transcript 上过滤器恒等。诚实边界：绑定只杀跨 run 注入与错读；同 runId 伪造追加 = `runs/` 写权限攻击面，读侧无解。

`packageDeliveryFn` 构造函数参数（默认 `packageDelivery`）仅供测试/组合注入，非通用 service container。

### 4.8 Delivery Verification 集成

**两个正交维度**：Run terminal state（`completed`/`failed`/`timed_out`/`aborted`）与 delivery verification status（`passed`/`failed`/`unavailable`）互不覆盖：`run.completed` = worker lifecycle done（backend 干净退出）；verification `failed` 可在 `run.completed` 之后 fail 而不改变 terminal state。

**生命周期时序**（`waitForCompletion` 成功路径内，packaging 之后；打包与终态的写入次序见 §4.7）：

```text
_runCleanup() (session abort; persistent worktree 不删)
  → _verifyDeliveryResult(deliveryRef)
     → 同机验证闸 gate.acquire() 先于任何 spawn（排队不计入预算；
        fail-open / kill switch / HELD 继承时无闸直通）— verifyDelivery 内部
        try/finally 恰好 release 一次
     → verifyDelivery(deliveryRef)    // exact-artifact proof + commands
     → transcript.append(verification_passed|failed|unavailable)
  → return {completed:true, delivery:verifiedRef, verificationFailed?, verificationUnavailable?}
```

**同机验证串行化闸**（`src/verificationGate.js`）：机器级租约（`%LOCALAPPDATA%\wao\verification.lease`，经 `machineGatePaths.js` SSOT）把生产路径的交付验证与直连 canonical 全量串行化——粒度 = 整个 verifyDelivery 命令序列 / 一次 canonical main()。持有方每约 30 秒心跳续期；心跳陈旧约 90 秒、或单次持锁超过 130 分钟即允许接管。入闸：run 内验证（`waitForCompletion`）、`runs delivery reverify`、`run_delivery_repackage`、`runs verify-commit`（经 `createCallerGate`）与 canonical 全量（`scripts/canonical-test.mjs`，经 `createVerificationGate`）。只有依赖默认验证器的调用方入闸（注入 `verifyDeliveryFn` 的测试/内部复用零牵连）；`gateEngaged()` 收口 kill switch（`WAO_VERIFICATION_GATE=off`）与防自锁（HELD 继承不认领）。基础设施故障一律 fail-open；排队/等待/降级不改变验证语义、不计入执行预算、不新增失败码；`runs gate` 只读查询 + 人工破锁出口（`--release`）。运维见 `docs/usage/delivery.md` 场景 4b；症状见 `docs/troubleshooting.md` §8.1。

**Verification 的 proof 纪律**（`src/deliveryVerification.js`）：

1. **所有结果前先 proof**：passed/failed/unavailable 任何结果产生前，都必须先调 `assertCommittedDeliveryRef(deliveryRef)`。unavailable 路径（零 command）也不例外——脏/伪造的 worktree 必须被 `artifact_mismatch` 挡住。
2. **每命令后 re-proof**：每个 attempted command 结束后（exit 0、非零、timeout、launch error），都先重新执行完整 proof，再分类命令结果。
3. **artifact_mutated 优先**：若命令同时失败并造成 artifact mutation，`artifact_mutated` 优先于 `command_failed`/`command_timeout`/`execution_error`。
4. **不 reset/clean**：verification 不修改被命令改动的 worktree 状态（proof 是只读的）。
5. **setup 阶段与环境合同**：Lead 可选声明 `verificationSetupCommands`，在 assertion 命令前**顺序**执行；setup 与 assertion 分开验证、持久化与投影，setup 失败投影为闭集 `setup_failed` / `setup_timeout` / `setup_environment_error`（**不**伪装成 assertion `command_failed`），不泄漏命令体/路径/stderr。每条 setup 与 assertion 后都 re-proof，tracked artifact 或 lockfile 漂移 = `artifact_mutated`（setup 漂移时 assertion 不执行；`failedPhase` 标记阶段）。每次 attempt（每一条 setup 或 assertion 命令各算一次，同一轮里也不共用）创建唯一 temp 目录并注入 `TMP`/`TEMP`/`TMPDIR`，不复用、不用 worker temp，只持久化安全布尔事实（`environment.tempPerAttempt`；少见的 `mkdtemp` 失败时回落系统临时目录继续执行，该值为 `false`）。**依赖不继承**：worker/worktree 的 `node_modules` 等 ignored/untracked 依赖不会自动进入 exact verifier——需 Lead 声明 `verificationSetupCommands` 准备。命令只来自 Lead。
6. **per-command 执行预算**（`verificationTimeoutMs`，可选）：`prepareDeliveryRequest`（SSOT）校验闭界 `[1000, 7200000]` ms、缺省 `300000` **仅字段缺失时**应用（缺失时 `run.started.delivery`/`delivery_created` ref/outcome ref 都不出现该键）。它是 exact verifier **逐条** setup/assertion 命令预算（与 `runs wait`/`run_await_result` 观察窗口正交，**不是** observation budget）。持久值在所有转发面保留同一字段：start/resume（resume 重新经 SSOT 校验，持久值损坏 → 拒绝 null，零副作用）、profile 折叠、MCP dispatch/continue/CLI 转发、dispatch 就地预检、`run_delivery_repackage` 原值重建与 verifier 调用（缺失交默认值；存在但损坏在 inventory/Git/transcript/verify 前拒绝）、reverify 继承（省略 `timeoutMs` 继承 ref 预算，持久值损坏 fail-closed；显式值过共享闭界）。超时投影为闭集 `command_timeout`/`setup_timeout`；**无自动加宽、无自动重试、无自动 stop/decision**。
7. **读不出 ≠ 被改动**（一次临时 git 读失败曾被记成 `artifact_mutated`，按规矩不能再复验）：**确定不一致**（读成功但 HEAD/分支/工作树/toplevel/确实 detached 不符；抛 `DeliveryError`/`artifact_mismatch`，带 `failureStep`）照旧 `artifact_mutated`；**读不出**（git 进程本身失败；抛 `DeliveryReadError`，带 `readStep`）先重试（500/1500ms，共 3 次），任一次读成功即按结果判定。**退出码不是判据**：Windows 上文件被占用时 git 也以 128 退出，与"真不是仓库/真不存在"同码——topology 先看工作树目录（没了 = 不一致），再看 `<worktree>/.git`（在 = 读不出）；主路径分支读取用完整 ref 名（避开同名 tag 歧义）；commit 内核三次 `rev-parse` 失败一律按读不出（内核只加 `readFailureStep` 标记）。三次都读不出：命令自身成功记 `execution_error`/`setup_environment_error`，命令自身已失败保留原码（`command_failed`/`command_timeout`/`setup_failed` 等）——不新增码，绝不判 `artifact_mutated`。原因（步骤 + 不一致内容或 git 摘要 `(exit N)`，≤200 字符单行，不写环境变量/凭据，worktree 路径写 `<worktree>`；读失败说明不下定论，也可能是仓库真坏了）入 `verification.failureDetail` 并随验证事件进转录；MCP 摘要面不变。

**Transcript 原子可信语义**（`Run._verifyDeliveryResult`）：

并发控制（`_verificationComputePromise` / `_verificationAppendPromise` 合并 in-flight Promise）：

- verifier 计算经 `_verificationComputePromise` 合并：任意并发只执行一次，所有 caller await 同一实例。
- outcome append 经 `_verificationAppendPromise` 合并：任意并发最多成功 append 一个 outcome event。
- append 失败时所有等待者收到同一错误，promise 清空以允许显式重试；重试不重跑 verifier（用 `_pendingVerificationResult`）。
- append 成功后 `_verificationRecorded=true`，后续调用幂等返回 `_recordedVerificationResult`；不引入"未落盘却返回 pass"的 fallback。

错误分类（`_computeVerification`，strict `instanceof DeliveryError` 识别，不接受伪造的 `{name:"DeliveryError"}`）：

- `DeliveryError`（artifact_mismatch 等已知 proof 失败）→ verification failed result，**保留原 failureCode**（不降级为 execution_error，不原样抛出）。生成 `{delivery: {...ref, verification:{status:"failed", failureCode, verifiedCommit, results:[]}}, outcome:"failed", failureCode}`，由 `_verificationAppendPromise` 写入唯一 `run.delivery_verification_failed`；waitForCompletion 返回 `completed:true + verificationFailed:true`，run terminal 保持 completed。
- 未知 verifier 内部异常映射为 `execution_error`（不 re-throw）；**只有 transcript outcome append 失败向调用者传播异常**。不泄露原始 message/stack/stderr/secret。

**身份 SSOT**（`src/delivery.js`）：

author + committer 身份的比较只有一处（`assertWaoIdentityFields`）：`verifyPostCommitIntegrity`（packaging，`commit_integrity`）与已知提交的证明（`assertCommittedDeliveryRef` 经内核、交付恢复，`artifact_mismatch`）都用一次 `git show` 同时读消息与身份，先比消息再比身份。

`verifyDeliveryFn` 构造函数参数（默认 `verifyDelivery`）仅供测试/组合注入。

### 4.9 Lead Acceptance Record

**公开 CLI**：`runs delivery` 只读查询 / `--accept | --reject` / bounded wait / `review` / `reverify` 子命令；参数与输出形状见 `docs/usage/delivery.md` 与生成层 `docs/surface/`，本节只定义验收决策合同。

**只读查询**返回从 transcript 重建的结构化视图：runId、终态、最新 DeliveryRef、verification 状态/failureCode、acceptance 状态与已有决策事件。Transcript 是 SSOT，不建额外 current-state 文件。

**派生被取代**：运行已打包、未裁决、已收口、谱系未关闭，且沿已证明的续修父边有后代带合法采纳时，只读查询给出 `supersededByRunId`；不写事件，`acceptance` 仍 `pending`。父边证明与不推导情形以 `lineageSupersession.js` 为准。

**决策前置条件**：
- 必须存在 exactly one committed delivery（有 `run.delivery_created`；有 verification event，或符合下述有界 pending 拒绝形态）。
- `--accept` 和 `--reject` 互斥。
- `--reason-file` 必须是非空 UTF-8 文件（不支持 inline reason，避免 PowerShell quoting drift）。
- `--accept` 要求 run terminal `completed`，且 effective verification `passed` 或交付**声明无可跑验证**（created ref 的 `verification.commands` 为空数组、`unavailableReason` 去空白后非空，恰一条绑定原始 `run.delivery_verification_unavailable`，转录无任何 `run.delivery_reverification_*`；三处判定共用 `src/transcript.js` 同一谓词）。唯一例外 **recovery accept**：终态 `failed` 的 run，若其持久失败恰为一条绑定的 `run.delivery_failed`（code `disallowed_path`）、已被绑定到 created commit 的 model-free repackage 取代、且原始 verification `passed` 或声明无可跑验证，可以接受；不把终态 failed 改写成 completed。
- `--reject` 允许 passed/failed/unavailable verification，但仍要求 committed delivery。
- **有界 pending 拒绝**：`--reject` 额外允许「verification 仍 pending 且无任何 `run.delivery_verification_*` outcome」，但仅当最后一条**绑定**的 `run.state_change` 是 → completed，或 → failed 且有效的重新打包来源在（legacy 末事件推断不算：追加的决策事件会把推断状态打回 running），且 `run.delivery_created` 的 DeliveryRef **显式**声明 `verification.status:"pending"`（缺失/未知/谎称终态的 legacy ref 无资格）。该出口不推断验证进程生死、不中断验证、不伪造结果（迟到 outcome 的读法见下文）；`--accept` 对 pending 报 `verification_failed`；`run_delivery_reverify` 与 repackage 资格不变。验证进程在 pending 期间死掉时，`runs wait --until-settled` 的出口见 `docs/usage/supervise.md` 等待器一节。
- 决策本身不执行 merge/reset/checkout/cherry-pick/push/branch deletion。accepted 只落裁决事实，不释放资源：线系 worktree 与上游 provider 会话留着供续接，由 `wao worktree reclaim` 回收（会话释放 best-effort，失败只记结果，绝不逆转 accepted）。

**事件**：append exactly one of `run.delivery_accepted` / `run.delivery_rejected`。
事件含新 DeliveryRef（acceptance.status 变为 accepted/rejected，其余字段不变）+ `deliveryCommit` + `reviewerType:"lead_agent"` + trimmed reason。
不重写已有 `run.delivery_created` 或 verification 事件。pending 拒绝的决策 ref 显式保留 `verification:"pending"` + `acceptance:"rejected"`——这正是读面校验的唯一合法 pending 决策形态。

**原子 first-decision-wins**（`JsonlTranscript.tryAppendDecision`）：在已有 cross-process append lock 内：读事件 → **先经共享事实权威校验** → 返回已校验的已有 decision（`{accepted:false,existing}` loser，先于任何新动作）→ append at most one decision event → 返回 `{accepted:true,event}`。此原语窄，不泛化为编排引擎。append 失败原样传播；不在 durable write 前 report acceptance。CLI JSON 区分 `decisionAccepted:true`（winner）与 `decisionAccepted:false` + existing（loser）。

**共享纯事实权威**（`src/transcript.js::validateDeliveryFacts(events, options)`）：
读面（`gatherDeliveryView` / `projectDeliveryReadiness` / `run_await_result` 终态 outcome）与锁内写面（`tryAppendDecision`）复用**同一**校验器，无第二套决策/重建算法。窄模式经显式 options 进入，默认单参调用行为字节不变（reverify/repackage 等单参消费者不受影响；`resolveRunDeliveryReviewTarget` 以 `{expectedRunId}` 进入绑定模式）：

- `{expectedRunId}`（runId 绑定模式）：核心类别（`run.delivery_created` / 原始 outcome / `run.delivery_accepted|rejected`）绑定到请求 runId——**外信封事件被忽略**（属别的 run，不是冲突），但**先计数全部绑定事件再做 payload 检查**：重复、孤儿（有 outcome/decision 无 created）、或畸形的绑定事实一律 `delivery_malformed`。每个被消费的 ref 必须携带**canonical 且一致**的 `(runId, baseCommit, deliveryCommit)`；在场的顶层 `deliveryCommit` 与 `verifiedCommit` 必须一致（缺失的历史可选值不发明、不视为冲突）。原始 outcome 事件以 **closed-set 事件类型为状态权威**：内嵌状态缺失或仍为 `"pending"`（快照滞后）时以类型为准；内嵌状态声称**另一个终态或未知值**则是冲突。新写入的 decision 快照使用已经校验的 effective verification 状态，不照抄旧 outcome 的缺失/pending 状态；历史事件不改写。写入器在同一锁内用本校验器检查拟追加结果，只有追加后仍合法才写入。
- `{allowVerificationPending:true}`（pending 感知模式）：额外接纳「恰一条绑定可用 created + 零 outcome」为 valid-with-pending——但**仅当** created ref 显式声明 `verification.status:"pending"`。legacy 缺失状态（或无 outcome 却谎称终态）保持旧 `delivery_unavailable` 拒绝，不获得 pending 拒绝资格；读面仍照旧读作 pending（零漂移）。

**已有 decision 的校验**（绑定模式下唯一一条时）：
- 身份匹配（与 created 同一 canonical `(runId, base, deliveryCommit)`）；在场的顶层 `deliveryCommit` 与 `delivery.verification.verifiedCommit` 各自与 created 一致（两者都可缺）；内嵌 verification 状态必须**在场且已知**（缺失/未知恒冲突）；acceptance 印记与事件类型一致——**窄 legacy 例外**：缺失或 `"pending"` 印记仅在「非 pending 快照且有更早匹配原始 outcome 或合法 reverify 背书」时允许（legacy C2）。
- 每个 decision 都须在其前缀中已有同一 created；未来追加的 created 或 reverify 请求不得反过来证明过去的决定。新动作的终态权限只从当前 run 的绑定事件中读取。
- **非 pending decision** 必须在其 transcript 前缀（append 序，seq 缺失允许）有更早的匹配原始 outcome 或完整合法 reverify 链背书；accepted 必须背书为 passed，或快照 unavailable 且更早原始 unavailable 背书、交付声明无可跑验证。
- **pending decision** 只能是 reject：显式印 `rejected`、created 显式声明 pending、决策前的前缀满足有界 pending 拒绝的终态资格（写面与读面同一判据）、且无原始 outcome（**之后的迟到 outcome 合法**）。pending accepted 永不合法——迟到的 pass 也不能洗白（读面 fail-closed `ambiguous`，写面拒绝其充当已有决策）。合法 pending 拒绝后的迟到 passed/failed/unavailable 在读面**如实显示原始 outcome**，acceptance 恒 rejected；reverify 链（projectReverifyChain：外信封 reverify 事件恒 malformed、绝不预过滤、资格不变）与 pending decision 互斥。

**读面语义**（point / readiness / await 三面一致）：
- malformed ⇒ `ambiguous`（或查询 throw），无 success 字段——await 的终态 outcome 以共享视图判定为准，不建第二状态机。
- **迟到 outcome 作为 verification 事实，已校验 decision 作为 acceptance 事实**；原始与 effective verification（reverify）保持区分。
- **pending 拒绝把 readiness 落为 `reviewable`**（存在持久决策）而 verification 仍 `pending`——不新增枚举/字段；legacy 缺失状态仍读 `waiting_for_verification`。
- `run_delivery_review` 的 exact-proof 资格不变（仍要求 verification outcome；pending 拒绝形态对 review fail-closed）。

---

### 4.10 Expert Session Reuse

同一 MCP Lead server 实例在同一目标项目再次询问同一**配置了 `sessionReuse: "lead_workspace"`** 的专家（非 delivery）时，WAO 复用 provider 原生会话保留上下文/cache，同时**每次仍开全新 WAO run/transcript** 独立监督。未配置的 agent 行为不变。`deepseek-acp` 同样 `supportsSessionReuse=true`（关联事实与 fail-closed 读取见 §2.5a）。

**复用身份（provider 中立）**：`MCP server instance identity + 目标 cwd + canonical agentId + 车道指纹 + 本次派发角色正文 sha` 经 sha256 派生**不透明 UUID v4**（设 version/variant 位）。该 uuid 是唯一进入 provider 的标识：Claude Code 首轮 `--session-id <uuid>`、续轮 `--resume <同一 uuid>`（原语见 `docs/certification-runbook.md`「上游 harness 原语对照（实测）」）。**绝不**把原始 Lead id / workspace 路径 / session id / agentId 经 MCP 返回或写入 provider payload——只留在 dispatch 进程。Host/MCP 重启产生新 identity，即新 provider 会话；不宣称跨 Host 重启永久续用。

**严格非 delivery**：delivery 派发**总是**开全新 provider 会话，不复用 delivery worktree/session。生效政策经 `effectiveSessionReuse` 分级（显式 role 读 `config/roles.json[role]`；lane-only/裸派读席位兼容来源）；未登记角色不复用。

**SSOT**：`src/application/sessionReuse.js`（纯计算 + 有限路由事实）。决策矩阵 `resolveReuseTurn`：无历史→`first`；路由条目损坏（不可解析/形状坏，含 epoch 非非负整数）→**拒绝**（绝不静默 first）；prior 非 terminal→`busy`；prior 严格 === completed 且绑定 `session.created`（backendSessionId 非空字符串）→`resume`（信封带前任 runId）；prior failed/aborted/timed_out（或不可投影）→弃档：覆写 `first` 且 epoch+1（中毒会话不接着用）；绑定 `session.created` 但 backendSessionId 缺失/空/非字符串→拒绝；completed 无 `session.created`（崩溃）→`first`（epoch 保持）；prior transcript 缺失且新鲜（<5min）→`busy`；缺失且陈旧→`first`+epoch+1。**fresh 逃生口**：per-dispatch `fresh:true`（CLI 一次性会话本就永远 fresh）强制 `first`+epoch+1；槽忙时照常 `first`——独立槽与 uuid，共享槽不动，收口后照旧续接。`first`/`resume` 在 per-key 文件锁内 claim slot（`{runId, updatedAt[, epoch][, standalone][, clone][, priors]}`，epoch 缺席=0）；resume 信封 `{mode, opaqueUuid, turn, priorRunId}` 只带前任 WAO runId；provider session id 由 spawn 权威经 `resolvePriorProviderSessionId` 从前任何转录取回、in-process 送达——**绝不进 argv**。

**epoch（会话代数）**：派生材料在 epoch ≥ 1 时追加代数行（epoch 0/缺席与旧 uuid 逐字节相同——存量零迁移）；keyHash **绝不**携带 epoch（槽位跨代数稳定）。换代数=换 provider 会话；epoch 只活在路由条目与派生材料，不进转录审计事件（只读复用轮换克隆代时，`run.session_reuse` 的 `cloneGenerationSwitch` 记换代原因与前后代数）。roleSha 取**本次派发角色**正文 sha（roleId→`config/roles/<roleId>.md`，无角色=`"none"`；席位 `systemPrompt` 仅 legacy 兜底）——同车道换帽必换键、必 first。只读轮材料另加执行树标记（非只读轮不变），两种派发各有槽与会话。

**只读复用轮的执行树**：只读复用轮跑在与槽同寿的按代私有克隆 `<runDir>/.lead-workspace/clones/lw-<key16>-e<代数>`（分支 `wao/<同名>`，同代同目录，续接 cwd 不变）。槽锁内（锁名取槽键前 16 位，回收同锁）先判占用（有运行的 `run.started` cwd 或 worktreePath 在克隆内且停止未核验，或转录读不全 → busy），再按会审克隆同一套证明身份、对齐冻结 HEAD，不过即换代（跳过有目录无记录的代数）。新代入槽后才处置旧代（槽 `priors` 至多 16 条）：干净、索引无隐藏标记、无独有提交才删，否则留给回收面（§4.3）。runner 采用前复核路径、名字、分支、HEAD 与叶目录非链接（`lead_workspace_clone_identity_mismatch`）。

**delivery 续接的 native id 绑定与缺证据 fail-closed**：delivery+sessionReuse run 的 `session.created` 保持唯一进程身份（`proc_<pid>`，process_missing 恢复按它解析 PID）；运行期 wire 广告的 native provider id（codex `thread.started`）由 runner 在终态分派前追加独立绑定事实 `run.provider_session_bound`（见 §3.2；不猜 id、不把 opaque UUID 当 native id、不写凭据）。共享读取器 `resolvePriorProviderSessionId` / `resolvePriorProviderSessionIdFromEvents`（spawn 权威与 `run_continue` 预检同一 SSOT）优先采信绑定事实并校验 runId 信封、唯一性、native 非空且非 `proc_` 占位、与原 spawn 身份一致；坏/重复/冲突拒绝，绝不回落旧值。无绑定事实时保持既有 native `session.created` 兼容读取；值可用性由 backend-owned 纯钩子 `backend.canResumeWithRecoveredSessionId` 判定（无 factory 分发表、共享层不按 backend 名分支、非认证能力轴）：codex 对 `proc_<pid>` 占位 fail-closed（`RunManager.start` 固定拒绝、`run_continue` 返回 `no_provider_session`，均在 claim/worktree/child transcript/spawn 之前）；claude-code 恒 true（resume 编译 routing.opaqueUuid，不消费取回 id）；非进程式 backend（ACP）无该钩子、原语义不退化。非 delivery 复用 run 的晚补 `session.created` 写侧兼容（读取侧 LAST-bound）。历史 Kimi/Codex proc-only 父 run 不可续接（不迁移旧数据）。

**谱系续接身份（run_lineage）**：`run_continue` 与首轮 `continuable` 根共用推导——`canonical workspace + canonical agentId + ROOT runId + 根运行车道内容指纹 + 根运行角色正文 sha256`（无角色=`"none"`）经 sha256 派生 opaque uuid v4 与路由键，**不含 Lead 会话**。材料取自根 `run.started` 的车道轴与 `rolePin`，不按当前 registry/角色库重算；配置不同由 `worker_configuration_changed` / `role_contract_drift` 拒绝。派发与续修用同一执行角色（`resolvedRole` 优先，否则 `resolvedRoleId`）生成 `--role` 与冻结材料；runner 起动前用当前 registry/角色库重算复核，不等即 `reuse_material_mismatch` 在 spawn 前收口（按 agentId 与按车道+角色同款）。宿主重启仍推导同一 provider 会话，忙碌门按谱系判定。专家复用（`lead_workspace`）不受此条影响。无其他会话路由的只读后台派发也建谱系根，续接仍只读（按根记录重建执行树、拒绝 delivery），见 `docs/usage/dispatch.md`。

**会审席谱系续接（consult_lineage）**：会审每席默认续接上一轮的 provider 会话——独立于 `lead_workspace` 与 `run_lineage` 的第三条路由（`consultLineage.js` / `consultSeatRoute.js`）。键 = 首轮 consultId + 谱系源根（仓库主检出，由公共 Git 目录推出；非 `.git` 形状照旧用证明根）+ 席位 + 车道指纹 + 角色 sha，槽与锁独立（`<runDir>/.consult-lineage/`），槽记代数、最后认领、`active|retired`、是否建过克隆、更早各代与源根；槽不存在=无槽，损坏=`slot_unusable` 弃档换代，其他 I/O 错=零派发 `resume_uncertain`。克隆在 `<runDir>/.consult-lineage/clones/consult-<key16>-b<代数>`（分支 `wao/<同名>`）：路径只由 runDir+槽键+代数推导、从不读槽、不在被审仓；建克隆前逐段 lstat，遇链接零派发（`clone_root_link`）。会审开始证明目标根为 Git 顶层并冻结 HEAD 为 `targetSha`；席位以 `snapshotGitHead` 派发，校验以实际执行树 HEAD 为准（源仓前进不拒席位；交付派发保留源 HEAD 门）。能力在生效凭据预检后判定；不支持的降级席位走普通只读派发并记 `resumeOff`。认领在槽锁内先判父轮关系（父轮 = `follows` 同名席位 runId）：`busy` / `parent_superseded`（先于退役判定）/ `resume_uncertain` 零进程、不改槽、不自动重发；其后退役代、`fresh`、槽损坏、无会话 → 新一代 + 具名 `resumeOff`；父轮终态有会话就续接；cleanup 未落且仍新 → `busy`，`aborted` 已收尾但停止未核验 → `parent_stop_unverified`，无会话 → `parent_has_no_provider_session`；锁/存储/克隆登记出错零派发。槽锁是按键命名的 Windows 命名管道独占锁（进程退出即释放）；克隆建立/更新/回收都在锁内。更新或删除前证明身份（各段真目录非链接、git 顶层与分支是推导值、`origin` 恰一条且是源根、HEAD 等于槽记 SHA），任一不符保留（HEAD 不符：更新换代，回收先备份）；更新：干净 → 已有目标提交（借源仓对象库）不再 fetch，没有才精确 fetch SHA → `checkout -B` → 复核 HEAD，失败保留原目录并换代。回执每席二选一：`resumedFrom {runId, consultId, round}`（后端确认接回同一会话才有）或 `resumeOff {reason}`（闭集 `CONSULT_RESUME_OFF_REASONS`，原因与处置见 `docs/usage/consult.md`）；`providerSessionRelation`：确认续接为 `resumed_own`，有新开原因且已启动为 `fresh`，其余 `unknown`。续接轮只追加一条消息（两版 SHA + 本轮简报），只读合同每轮重述一次；`RunManager.resume` 拒绝重放此类席位。回收见 §4.3。

**能力驱动 fail-closed**：backend 若无法表达所配置的复用策略，detached runner 在 provider spawn 前失败（`backend.supportsSessionReuse !== true` 即抛错），绝不静默开新 provider 会话。初始 background transcript 可记录 startup failure；不得误报成已复用成功。

**有界审计**：仅落盘 `run.session_reuse {mode, turn}`（换代另带 `cloneGenerationSwitch {reason, from, to}`）。MCP 输出不返回 backendSessionId / Lead id / workspace path / prompt / argv / PID / provider payload；`lead_preflight` workers 如实投影复用模式（没配省略）；busy 时固定文案（等 terminal，或 `fresh: true` 并行；克隆被占不提 fresh），不回显 runId 或 opaque uuid。

**routing-request truth**：`run_dispatch` 输出闭集 `providerSessionRouting`（`not_used|first_turn_requested|resume_requested`），仅由本次选定的 `routing.turn` 派生（first→`first_turn_requested`、resume→`resume_requested`，其余与 `accepted:false` 恒 `not_used`），是**路由请求**真相、**不是** provider 会话成功证明；绝不暴露 routing mode、opaque uuid、Lead id、workspace、argv 或 provider payload，是否真 resume 看后续传输/终态证据。闭集由 `runDispatch.js` 的 `PROVIDER_SESSION_ROUTING` SSOT 派生，MCP `z.enum` 直接引用，越界值折叠为固定 dispatch error。

**CLI 行为**：CLI 是一次性进程，无稳定 Lead 会话，因此 CLI 派发可复用专家时一律走 `first`（一次性 leadSession → 唯一 key、无历史 → 首轮）。MCP server 是唯一提供稳定 Lead 会话的调用方。

---

## 5. 多步编排

WAO 不提供 DAG 执行或"预先声明、由控制面推进"的多步计划（原 workflow/DAG 层已退役；读侧仍识别旧 `wf_*` 转录）。多步编排由 Lead 组合原语：consult 做并行研究与核验（`run_consult`）；带交付规格的派发做实现加验证（`run_dispatch` + 验证、会审、裁定）；`run_continue` / `run_correct` 做续接与纠偏。验收与语义决策始终归 Lead。重复流水线在宿主侧写脚本，不在控制面再建状态机；"A 跑完自动接 B"由宿主定时唤醒 Lead 决定（不变量 4）。

**Lead Playbook Catalog（只读、不执行）**：`playbooks/lead/*.json` 是可选 Lead 决策脚手架（evidence gate、adaptation point，由 Lead 保留/跳过/修改），经 MCP resources `wao://playbooks`/`wao://playbooks/{id}` 与 CLI 只读消费，SSOT 在 `src/application/playbookCatalog.js`。Catalog 不派发、不执行、不推进 phase、不验收。

---

## 6. 横切层

### 6.1 scorecard（证据链门控）

```js
export async function checkScorecard({ events, cwd, rules, inferCommandExitCode = false })
// → { passed, checks: [{ name, passed, evidence, detail? }] }
```

scorecard 不碰 backend，`requireFiles` 会查磁盘；**判定来自程序检查，不来自 LLM**。

- 检查项（`CHECK_NAME` 冻结、全仓唯一登记处：`hasDoneEvent`/`hasEvidence`/`hasAssistantText`/`acceptance`/`commandsPassed`/`filesExist`；未登记/重名在构造端抛错，run_status 与 MCP wire enum 同源派生）：`hasDoneEvent` 恒发（`run.completed` 在场）；`requireCommands`（命令存在且 exitCode=0，包含匹配；退出码缺失时是否从 tool_result 推断由 backend `reportsCommandExitCode` 门控，默认不推断）；`requireFiles`（file_written 证据或磁盘存在，尾部路径匹配）；`requireEvidence`（至少一条证据；`--read-only` 零证据 run 豁免；`completed_empty` marker 只解释不翻案）；`requireAssistantText`（非空 assistant 文本）；`requireAcceptance`（Lead 独立验收脚本，exit 0 = 通过，stderr 透传 detail）。
- **与状态机**：不通过且 `mode:"hard"` → `run.error` 并 `running→failed`；`mode:"warn"` → 只记 `scorecard.warn`，不阻塞完成。每次检查落 `scorecard.checked`。
- **默认**：无显式 rules 时按 `scorecardMode`（默认 warn）——`warn`/`hard` → `{ requireEvidence:true, mode }`；`off` → null。优先级：`options.scorecard` > `agent.scorecard` > 模式默认。CLI `--scorecard-mode hard|warn|off`，用法见 SKILL.md。

### 6.2 metrics

```js
aggregateRunMetrics(events, runId = null)   // 单 run：{ state, tokens, durationMs, costUsd? }
aggregateSummary(runs, runIds = null)        // 跨 run：{ totalRuns, byState, successRate, totalTokens, avgDurationMs }
```

报表读取按 runId 信封绑定收窄（`boundReportScope` 单一定义处）：带信封 transcript 只见本 run 事件；无信封 legacy transcript 保持历史读法；`--summary` 以文件名 stem 为权威 runId。duration = `run.started.ts` 到最后一条绑定事件；tokens/costUsd 取最后一条 `run.metrics`。

### 6.3 diagnosis（只给证据）

`src/diagnosis.js` 的 `diagnoseFailure` 只输出事实证据（`{ category, code, evidence }`），不给处方：retry、换 worker、接管或放弃都由 Lead 定。类别闭集 `DIAGNOSIS_CATEGORIES` 与码闭集 `DIAGNOSIS_CODES` 的权威在该文件（MCP schema 从中派生）；`provider_capacity`（终态的限流、配额耗尽与上游满载）与 `no_effect`（有活动无产出）是不同类别。码表与读法见 `docs/usage/results.md`「MCP `run_diagnose`」。

---

## 7. 目录结构与模块边界

模块清单以代码为准（`git ls-files src`）；文件职责写在文件头注释、JSDoc 与导出常量里，层级与依赖方向见 §1「L4 依赖方向」。`config/` 见 §8，测试组织见 `docs/testing.md`。

边界规则（现状）：
- 运行时差异留在 backend/parser 后（不变量 3），共享编排不按 runtime 分支。backend 名以带引号字面量出现在 `src/` 的每个消费点，由 `test/isolation-infra/backendSwitchCensus.test.js` 逐文件普查（`factory.js`/`registry.js` 另走全集检查）；新消费点要么登记轴向意图，要么改走 SSOT；`diagnosis.js` 按各 runtime 报错文案分类，不在普查范围。
- 状态定义与终态仲裁（`transitionState`，first-terminal-wins）在 `src/transcript.js`；`runManager` 与 `runStop`/`runSettle`/`runDispatch`/`backgroundRunner` 都经它转状态（§4.1）。
- 隔离按维度分处（§4.3）：文件维（worktree/私有克隆）在 `src/isolation.js`；进程维靠 Node Job Object + stop 时 `taskkill /T /F`（`runStop.js`），不在 `isolation.js`。
- CLI/MCP adapter 委托共享 application service，业务规则只写一次；非 use-case 编排在 `src/commands/*.js`（§1）。

---

## 8. 配置

默认值来自 `src/cli.js` 的 hardcoded defaults；`config/default.json` 中的同名键覆盖默认值。生效键集与默认值：

```jsonc
{
  "registry": "config/agents.json",
  "runDir": "runs",
  "stateDir": ".wao",
  "pollInterval": 5000,
  "waitTimeout": null,            // 派发侧等待窗：null=禁用；到期只通知不终止（观察预算，非执行死线）
  "timeout": 30000,               // 单次后端请求超时（ms）
  "defaultIsolation": "none",     // "none" | "worktree"
  "silentTimeout": null,          // 静默无响应早失败：null=不启用，数值=ms
  "debugMode": false              // friction log 调试开关：config 显式值优先于 WAO_DEBUG=1 env
}
```

优先级链：CLI flag 覆盖 config，config 覆盖 hardcoded defaults。
隔离解析优先级：`--isolate` flag > `agent.isolation` > `defaultIsolation`；strategy（`persistent`/`ephemeral`）只能在 agent 配置对象里设置，flag 与 config 路径恒为 `persistent`。
`stateDir` 只提供名字（默认 `.wao`）：链接工作树里除 `decisions/` 外的本地状态落到主工作树的同名目录；命令行显式给的 `--state-dir` 按 cwd 解析、不重定向。
