// src/transcriptEvents.js
//
// Transcript 事件类型登记表——事件名与说明的唯一可编辑真值源。
//
// 分工：事件名与说明只在本登记表编辑；人读清单由生成层产出
// （scripts/gen-surface.mjs → docs/surface/transcript-events.md）；
// 写入侧守卫（src/transcript.js 所有写出口共用的序列化入口）保证代码
// 写出的每种事件都已登记；docs/02-architecture.md §3.2 与
// docs/usage/transcript.md 只指向生成清单，不维护表格。
//
// 边界：
//   - `run.message` 不是落盘事件类型（Run 把 message 快照传给
//     scorecard，不写进 transcript），因此【不】登记——它不是漏登。
//   - `run.timed_out` 标 legacy：没有现行生产写出点，仅为读取旧转录保留
//     （findState/诊断兼容面）。
//   - workflow 事件登记四个具体名字（不登记通配），标 legacy：只出现在旧
//     转录（workflow 层已由决定 0094 退役，不再有写入方），读侧仍识别。
//   - 本模块零相对出边（node only）；消费方 src/transcript.js（写入侧
//     序列化守卫）、scripts/gen-surface.mjs（渲染生成清单）与测试。
//
// 严格模式（WAO_TRANSCRIPT_EVENT_STRICT=1，测试基建显式设置；生产默认关）：
//   - 写出未登记类型立即抛错（见 transcript.js 的共用序列化函数）；
//   - 违规同时记入本进程清单，退出钩子在进程退出时把清单打到 stderr 并
//     置非零退出码——有几处写出会吞掉异常（观察截止的追加、上游会话
//     释放），靠这一步被测试抓红；
//   - 未开启时绝不丢弃、拒绝或推迟任何一条事件：最多往 stderr 打一次
//     警告（每种类型一次），照常写盘。

/**
 * 登记表。每条：具体事件类型名 + 说明（何时写、载荷约束、闭集指针、
 * 兼容说明；架构表与手册表两边事实的并集）+ 可选 legacy 标记。
 * 顺序即生成清单的行序（生命周期 → 终态事实 → 会话/消息 → 交付 →
 * 复核 → 纠错 → 回收/线系 → scorecard → workflow 族，末族已 legacy）。
 */
export const TRANSCRIPT_EVENT_REGISTRY = Object.freeze([
  {
    type: "run.started",
    description: "run 创建；记录生效 backend/cwd/model/worktreePath 与显式 override、agentArgs 摘要（count+sha256 指纹+addDirs 暴露面路径；无 args 缺席）。带 `--model` 覆盖的派发另含显式 `modelOverride` 字段，`model` 为合成后策略——只替换 `.id`，兄弟字段保留；`reasoning` 无条件落盘（agent 无 reasoning 时 JSON 省略该键），带 `--reasoning` 覆盖的派发另含显式 `reasoningOverride` 字段，合成后同样只替换 `.effort`；`providerKey` 无条件落盘，恒为 `null`（与 legacy 父 run 的字段缺失区分），也是 `run_continue` 续跑漂移比对的父侧 durable 事实（父侧为非 null 字符串时续跑拒绝）；delivery 派发另含 delivery 块（allowedPaths 等交付合同事实）；只读 ephemeral 轮的隔离树形态为私有克隆时另含 `worktreeForm: \"private_clone\"` 与 `worktreeBaseCommit`（冻结基点完整 SHA）——resume 的延迟释放处置与回收普查按 worktreeForm 分流，没有该字段的转录一律按链接工作树处理。可选 `inputs`：只读运行通过校验的仓库内文件（任意类型）相对路径数组（续接与同 run 重放据此按源仓同一套校验重考/重注合同）；缺席 = 无输入文件。可选 `taskType`：派发时已知的任务类型（闭集 SSOT `OWNER_TASK_TYPES` = `src/transcript.js`；只在已知时写——生成类任务目前为 `image`（CLI `--tag type=image` 写 `image`），会审席位按有无被审 run 写 `plan_review` 或 `delivery_review`，续修与 CLI retry 继承父运行/原运行的值；读侧结论 `untyped` 永不落盘）。可选 `retryOf`：CLI retry 的新运行记原 runId。两者缺席 = 这次派发没有对应事实（载荷字节不变）。",
  },
  {
    type: "run.state_change",
    description: "状态机转移（from/to/reason）；`reason` ∈ `STATE_CHANGE_REASONS`（写侧闭集 SSOT = `src/transcript.js`）。读侧另认 `LEGACY_STATE_CHANGE_REASONS` 里的历史值（replay_respawned / daemon_stop / ipc_stop，永不写入）。",
  },
  {
    type: "run.state_change_rejected",
    description: "first-terminal-wins 拒绝迟到的状态转移，记录 attemptedTo/attemptedReason/existingTerminal；证明后新事件守卫拒绝时 reason 为 `observed_seq_changed`（附期望/实读 last seq）；停止目标在快照之后被续跑认领/重放换掉时 reason 为 `target_changed`（附 targetSinceSeq/targetChangedSeq，不写终态）。",
  },
  {
    type: "run.background_submitted",
    description: "后台派发的首条 durable 事实（runDispatch/runContinue 在派发器进程写，先于 detached runner 启动）：background:true、解析后的绝对所有权 cwd（相对 cwd 不可证明工作区身份；runDispatch 的交付所有权记录 run.background_submitted.cwd 即取自它）、scorecardConfigured、deliveryRequested、可选 correctable:true（由后端能力推导的在途纠偏通道事实——run_correct 的稳定门事实，resume 也从它恢复；旧运行缺席=当时没有通道）、可选 continuableOff（没建续谱的原因）、可选 mcpParentImage（MCP 父进程镜像名溯源）、首事件落档的桶归属事实；runContinue 续跑写时另含 continuation: true、parentRunId 与线系根标识 rootRunId。",
  },
  {
    type: "run.session_reuse",
    description: "会话复用 run 的有界路由审计事实：载荷恰 {mode, turn}（run_lineage 模式另携 rootRunId——仅 WAO runId，供后续 run_continue 从任意父转录解析线系键；仅谱系续接子轮的 turn:resume 另携 priorRunId——内部 WAO run id，供续接谱系里 spawn 阶段失败、没有会话事实的子轮回溯实际会话前任，普通复用 runDispatch 不写 priorRunId；consult_lineage 模式为会审席续接路由，无需 rootRunId；lead_workspace 只读复用轮换代时另带 cloneGenerationSwitch {reason, from, to}，闭集原因加代数）；绝不携带 opaque uuid、Lead id、workspace、prompt、argv 或 provider payload；非复用 run 零写出（零漂移）。",
  },
  {
    type: "session.created",
    description: "backend 建立 provider session（进程式为唯一身份 `proc_<pid>`——process_missing 恢复按它解析子进程 PID）。",
  },
  {
    type: "run.provider_session_bound",
    description: "复用运行（delivery 与非 delivery 都算）在运行中把 wire 上观察到的 runtime native provider id 与原 spawn 身份（`backend`+`backendSessionId`，进程式为 `proc_<pid>`）关联记录的有界绑定事实；运行中途不补第二条 `session.created`（停止目标依赖唯一带 hostPid 的 `session.created`）。同一运行通常一条；共享续接读取器（`resolvePriorProviderSessionId`/`resolvePriorProviderSessionIdFromEvents`）要求信封严格绑定本 run、绑定不重复、native 非空且非占位、与原 spawn 身份一致，坏/重复/冲突事实 fail-closed 拒绝。被崩溃重放过（转录有 `run.rerun`）的运行不能续派，续接预检直接拒绝。",
  },
  {
    type: "prompt.sent",
    description: "prompt 投递（含完整 prompt 文本，append 前脱敏）。",
  },
  {
    type: "run.submitted",
    description: "投递完成，进入等待。",
  },
  {
    type: "run.metrics",
    description: "token 用量、成本与耗时事实；含 `usageScope`（`run` 本运行 / `session` 会话累计 / `unknown`）与可选 `firstRequest`（后端看得到逐请求用量时的首个请求 input/cacheRead）；旧转录的 input/output 口径按后端类 `inputIncludesCacheRead`/`outputIncludesReasoning` 声明解释；旁路，不触发状态转移。",
  },
  {
    type: "run.event",
    description: "RunEvent 透传（message/command/tool/write telemetry 等；含 write_intent、file_written、tool_use、tool_result——write_intent 仅是未确认的 containment telemetry；`kind:\"model_request\"` 是逐模型请求计时/用量事实：只有数字，basis∈decode（通式为可信首字到结束：kimi-web/dsh/zcode 在可信首字与结束边界都在时 generationMs=首字→结束、firstTokenMs=开始→首字；minimax-code 例外——整轮累计「有打开条目、无工具执行」的帧间时长，缺帧时间戳用本地时钟，turn.completed 出一条）/step（请求开始→模型完成，含首字等待、不含工具执行：Claude 每轮 result 取 duration_api_ms/ttft_ms，Kimi 从 step.started_at 到模型完成，codex 按会话文件逐请求边界 task_started/工具输出→token_usage_record 计，不发 decode）；旧转录的 turn 事件读侧忽略；endedAtMs=请求完成时刻，outputTokens 按本后端 outputIncludesReasoning 声明折成含思考生成量，缺数字/边界不足/残缺读数不发；不是可用产出/活性体征，不进证据/活性/诊断计数/Lead 活动/collect/Owner 时间线，汇总读法见 docs/02-architecture.md §1 可观测性；另有 `kind:\"isolation_recheck_passed\"` 的孤立事实：越界判定经短暂复核改判树内时记录首次判定、相对路径与重试次数，不改状态、不告警）。",
  },
  {
    type: "run.wait_policy",
    description: "实际生效的等待超时策略（waitTimeoutMs + source: explicit/agent/global/disabled）。默认 disabled（waitTimeoutMs 为 null）。",
  },
  {
    type: "run.observation_deadline_reached",
    description: "等待窗到期的观察事实，载荷恰为 {waitTimeoutMs, source}（有界，不回显路径/环境）。到期不终止 worker（通知不杀）：前台 CLI 打印一行指引后继续等，后台 runner 继续监督到自然终态。每 run 至多一条（多等待者按 run 级标志幂等去重）。advisory 事实：落盘失败被吞，不改变监督语义。",
  },
  {
    type: "run.stop_requested",
    description: "用户请求停止；含 reason:\"user\" 与 Lead 的理由、观察位置事实。认领终态的停止不在 claim 前单独 append，经 transitionState 的 attemptEvents 同批提交；没认领的停止（invalid_pid、停止路由不可用）单独追加——它只是意图，不改变运行状态。",
  },
  // 字段名 taskkillCalled / taskkillExitCode（及 outcome 值 taskkill_error）在各
  // 系统上都表示"结束进程树的动作"，不改名（已有记录和读者）。
  {
    type: "run.stop_verified",
    description: "worker runtime 已确认静默；可能来自普通终态清理或显式 `run_stop`，不表示 Lead 一定调用过 stop。载荷含 outcome/taskkillCalled/taskkillExitCode/processAliveBefore/processAliveAfter（进程路径）或 backend/method/taskkillCalled（服务端路径：kimi-web），可重建\"为何 verified\"——以后置 PID 存活检查为准，taskkill exitCode=0 单独不构成 verified。resume 认领失败的清理事实同型：path:\"resume_claim_cleanup\"、detail（rerun_rejected / post_spawn_error）、outcome:\"verified\"（服务端探针另带 method:\"abort+verify\"）。",
  },
  {
    type: "run.stop_unverified",
    description: "worker runtime 未能确认静默；可能来自终态清理（outcome: alive/probe_error）或显式 stop（进程路径的 outcome 同 run.stop_verified；服务端路径带 backend/method；没认领终态的停止为 invalid_pid / stop_route_unavailable）；附 raiseAlert。resume 认领失败的清理同型：path:\"resume_claim_cleanup\"、detail、outcome ∈ alive/probe_error/no_local_pid（没有本机 pid 也没有会话静默探针时只发 abort、不声称已停），abort 抛错时另带 abortFailed:true。",
  },
  {
    type: "run.completed",
    description: "正常完成（终态 fact，与 state_change 同批原子落盘）；可携 completionMarker:\"completed_empty\"（闭集 DONE_MARKERS 成员）表示 worker 零产出。",
  },
  {
    type: "run.aborted",
    description: "run 被 abort（终态 fact；verification:\"pending\" 起，winner 执行 kill/abort 后补 stop_verified/stop_unverified）。",
  },
  {
    type: "run.worker_question",
    description: "worker 按交付合同停手等待 Lead 决定的终态 fact（与 state_change failed/reason=worker_question 同批原子落盘，恰一条）：载荷恰 {kind}，kind ∈ 闭集 lead_decision_required|scope_expansion_required（SSOT=src/application/roleContract.js WORKER_QUESTION_KINDS；由 worker 最终答复第一条非空行的前缀标记决定类别，不扫后续行）。不携带问题/路径/理由原文（Lead 经 collect 读 worker 最终回复）；不写 run.completed、run.delivery_created、run.delivery_failed 或任何验证事件。未答复期间工作树受保护（续修子运行启动或 lineage-close 释放）。",
  },
  {
    type: "run.error",
    description: "run 错误（非终态旁路事实；终态由 state_change 承载）。phase 标注来源（spawn/wait/scorecard/delivery 等）；启动阶段失败（phase:\"start\"）在错误对象带闭集理由码时另写 `reasonCode`（当前唯一值 `read_only_worktree_required`——只读运行的隔离工作树建不出来，诊断面据此给出具名结论与出路）；spawn 失败（phase:\"spawn\"）在错误对象带 Node 的机读事实时另写 `errorCode`（如 ENOENT）与 `errorPath`（可执行文件路径）——诊断优先用它们，不再只解析报错文本；delivery 失败时与 run.delivery_failed 同批另写，可携 completionMarker:\"completed_empty\"、workerDeclared:\"scope_expansion_required\" 或 errorClass（打包环境类别闭集，含义见 run.delivery_failed 行；分类不出时键缺席）。",
  },
  {
    type: "run.timed_out",
    description: "legacy：只出现在旧转录。现在等待窗到期不写此事件，改写 `run.observation_deadline_reached`（通知不杀）；状态值保留在类型与 TERMINAL_STATES 中仅为读取 legacy 转录（findState/诊断/投影不得回归）。等待窗到期只通知、不终止 worker，因此不再写此事件。",
    legacy: true,
  },
  {
    type: "run.budget_exceeded",
    description: "token 预算硬闸触发事实（budget/used/multiplier/backendSessionId）：超限即转 failed（reason=budget_exceeded）并兜底 abort；同时 raiseAlert（告警失败不阻塞终态）。",
  },
  {
    type: "run.isolation_failed",
    description: "非交付、非只读 run 的 worktree 隔离创建失败事实（{error} 有界摘要）：写后降级用原 cwd 继续（交付与只读形态 fail-closed 拒绝派发，不写本事件）。",
  },
  {
    type: "run.isolation_violation",
    description: "写越界硬安全线（workdir escape）事实：安全 run-bound 载荷（如 code:\"workdir_escape\"），触发转 failed（reason=workdir_escape）；同时是恢复分类的冲突事实（存在即不可按 backend_failed/process_missing 恢复）。越界原因附闭集 `destination` 与脱敏的 `reportedPath`、`resolvedPath`、`physicalLanding`（物理越界最后一次 realpath 落点）与 `escapedAt`（物理越界层级）；`physical_outside` 与 `physical_unresolved` 一样按 25/100/250 ms 复核，复核改判树内时只写 `run.event kind:\"isolation_recheck_passed\"`，不改状态。",
  },
  {
    type: "run.evidence_audit",
    description: "backend 失败但证据审计通过（passed:true + note + checks，检查名闭集见 src/run/run.js 构造端 SSOT）：\"证据其实通过了，任务可能做对了，需人工确认\"——终态仍 failed（不撒谎），诊断归 Lead，不自动改终态。",
  },
  {
    type: "scorecard.checked",
    description: "scorecard 门控结果（passed + checks），仅配了 rules 时写。",
  },
  {
    type: "scorecard.warn",
    description: "scorecard 默认 warn 模式不通过（{detail, checks}）：只记 warn 不转 failed，仍走 completed；`--scorecard-mode hard` 升级硬闸（改写 run.error + 转 failed），off 关闭。",
  },
  {
    type: "messages.collected",
    description: "collect 命令拉取消息（runCollect 经注入的 _append 写恰一条审计事件；载荷为有界消息投影）。",
  },
  {
    type: "acceptance.recorded",
    description: "Lead 侧验收落盘（`wao accept` CLI），载荷 {decision(accepted/rejected), reason, evidenceDigest?, evidenceSummary?, recordedBy:\"lead\", recordedAt, source}。只对终态 run 追加；多笔合法（审计日志语义，最新一笔为当前结论）；不覆盖 delivery run 的 `run_delivery_decide` 语义（那是恰一笔 first-wins 决定面）——本事件是非 delivery run 的验收承载。",
  },
  {
    type: "run.rerun",
    description: "进程式 resume 重放（originalSessionId → newSessionId）。",
  },
  {
    type: "run.read_only_declared",
    description: "只读声明（`run_dispatch` 顶层 `readOnly:true` / CLI `run --read-only`），start 时恰一次的 durable 事实。payload 为空（envelope 即事实，无 prompt/路径/argv）；它的存在是 `run_activity` 附带 `readOnlyObservation` 观察投影的权威输入，本身不构成任何门。",
  },
  {
    type: "run.cleanup_done",
    description: "终态清理完成（worktree 删除 + backend 文件工件 dispose；非 delivery run 也会发）。",
  },
  {
    type: "run.cleanup_error",
    description: "清理自身失败：只记账不抛错，不改变既定终态事实。两个写出点——派发失败后的清理写 {phase: \"spawn_fail\", error}；终态清理 _runCleanup 写 {error}，没有 phase。",
  },
  {
    type: "run.outputs",
    description: "生成类任务（目前为 `image`，闭集见 `GENERATION_TASK_TYPES`）收口时的产出清单，Backend 声明了本会话产出目录才写（其它后端零写出；agy 只收主会话目录，子代理另存的文件不收）。载荷 `files`（每项：WAO 起的 `name`=`NN-<sha256 前 8 位>.<ext>`、`kind`（`image`/`video`/`audio`）、`originalName`、`bytes`、`mime`、图片另含 `width`/`height`、`sha256`）与 `rejected`（`{reason, count}`，原因码闭集见 `src/run/runOutputs.js`，读面兼容旧 `not_image`，不记路径内容）。文件独占创建落盘在 `<运行目录>/outputs/<runId>/`（已存在即跳过并记原因码）；只收经派发基线区分的本轮新增或变化普通文件，目录读失败/截断或无基线恢复不收集、只记原因码且不改终态（终态写入后、清单写入前崩溃恢复不补记）。按 `src/run/mediaSniff.js` 登记表文件头判型（图片 png/jpeg/webp 8 MB；视频 mp4/mov/webm 512 MB；音频 mp3/wav/ogg/flac/m4a 64 MB），每运行 16 个 / 1024 MB。读面：`run_collect`、`run_status`、看板。",
  },
  {
    type: "run.delivery_created",
    description: "delivery 打包成功，含完整 DeliveryRef。前台路径经 Run（`src/run/run.js`）终态批次的 attemptEvents（无论转移 accepted/rejected 都落盘，消除孤儿 delivery commit 窗口）；重打包路径与 run.delivery_repackaged 同批原子落盘。worker 暂存改动在打包前被重置（不动工作树文件）时，Ref 另携 stagedResetPaths（有界仓库相对路径清单）与超限标记 stagedResetTruncated（仅超限时出现）。",
  },
  {
    type: "run.delivery_failed",
    description: "delivery 打包失败，含 deliveryCode + 脱敏摘要。打包中途发生过索引重置时另携 stagedResetPaths（有界仓库相对路径清单）与超限标记 stagedResetTruncated（仅超限时出现；absent 非 null）。completionMarker:\"completed_empty\"（闭集 DONE_MARKERS 成员）表示 worker 零产出；空 diff 且 worker 按交付合同上报越界停手时另携 workerDeclared:\"scope_expansion_required\"（闭集标记，不带路径/理由自由文本——路径与理由在 worker 最终回复里）；由错误对象结构化属性（status/code/syscall/signal，不读消息原文）分得出的打包环境类别另携 errorClass（闭集 git_index_locked/file_locked/permission_denied/disk_full/git_spawn_failed/git_timeout/git_command_failed，SSOT=src/deliveryErrorClass.js；分不出时键缺席，absent 非 null）。",
  },
  {
    type: "run.delivery_verification_passed",
    description: "delivery 验证通过（载荷为携带验证结果的 DeliveryRef）。",
  },
  {
    type: "run.delivery_verification_failed",
    description: "delivery 验证失败，含 failureCode。事后核对（每条命令后的交付证明）失败时另携 `verification.failureDetail`：≤200 字符单行说明，写明失败步骤（topology/branch/commit/head/clean）与确定不一致的具体内容或 git 读失败摘要（有退出码则带 `(exit N)`）；读不出（git 进程本身失败，Windows 上 128 也可能是文件占用）先重试，三次仍读不出时命令自身成功记 execution_error/setup_environment_error、命令自身已失败则保留其 failureCode，绝不记 artifact_mutated；说明不写环境变量与凭据，worktree 绝对路径写成 `<worktree>`。事件内 DeliveryRef 的 `verification.results`（与 `setupResults`）每个命令结果带 `stdoutTail`/`stderrTail` 字段：仅非成功结果（非零退出/超时/launch error）携带内容，各保留尾部 ≤8192 字节原始输出加截断标记 `…[truncated N bytes]`（N 为丢弃字节数）；成功结果恒为空串（绿输出只计数不落体）。内容是仓内生成的子进程测试输出，随整包走 transcript append 的 exact-secret 脱敏（字面凭据值改写为 `[REDACTED:NAME]`）；MCP `run_delivery` 的 `verificationFailureSummary` 只含纯标量键，不带尾内容，要看尾内容就读 transcript。",
  },
  {
    type: "run.delivery_verification_unavailable",
    description: "无验证命令（unavailableReason）。",
  },
  {
    type: "run.delivery_accepted",
    description: "Lead 接受 delivery（first-decision-wins CAS 恰一条），含 updated DeliveryRef + deliveryCommit + reason。",
  },
  {
    type: "run.delivery_rejected",
    description: "Lead 拒绝 delivery（first-decision-wins CAS 恰一条），含 updated DeliveryRef + deliveryCommit + reason；验证 pending 的有界拒绝也走本事件（快照显式保 pending）。",
  },
  {
    type: "run.delivery_repackage_rejected",
    description: "`run_delivery_repackage` 的 expected-policy 拒绝审计，payload 仅闭集 `rejectionReason`（无路径/凭据/计数），每次被拒尝试恰一条；`malformed_input`/`run_not_found`/`workspace_not_authorized`（跨项目不写）不落。",
  },
  {
    type: "run.delivery_repackaged",
    description: "模型无关重打包的恢复出处事实（repackage CAS 批次的 provenance 侧，与 run.delivery_created 一次 appendFile 原子落盘）：载荷含 DeliveryRef、approvedAllowedPaths（canonical/sorted/unique 闭集）、source（packaged/recovered）、recoveryKind（disallowed_scope/backend_failed/process_missing——必须与既有 durable 恢复事实一致）。",
  },
  {
    type: "run.delivery_reverification_requested",
    description: "Lead 复核请求（reverify 链首事件）：载荷含 DeliveryRef、deliveryCommit（canonical 且等于内嵌不可变 commit）、reason ∈ REVERIFY_REASONS 闭集（tooling_invalid/environment_contaminated/dependency_setup_missing）、可选 setupCommands（≤32 条、各非空 ≤512 字符——唯一允许 Lead 增补的内容，原断言命令不可变）、可选 attempt（恰 1 或 2；缺省视为 1，首条请求不落该字段）。同一交付至多两条链：attempt 2 仅当第一条链完整且以可重验闭集失败码收场才可开启（不满足的形状判 malformed）；第三次申请被拒（CLI 返回闭集原因 reverify_attempts_exhausted；MCP 的 attempt 越界由 schema 拒绝），WAO 绝不自动重试。重试/并发收敛到该 attempt 首请求者的 reason+setup（确定性验证）。",
  },
  {
    type: "run.delivery_reverification_passed",
    description: "reverify 链 outcome：passed（每链恰一条，按 transcript 顺序绑定其所属请求；与请求构成 complete 链后才改写 effective 验证状态，否则原验证结果不变。消费方一律以最新一条链为准）。",
  },
  {
    type: "run.delivery_reverification_failed",
    description: "reverify 链 outcome：failed（每链恰一条，按 transcript 顺序绑定其所属请求；failureCode ∈ REVERIFY_FAILURE_CODES 闭集：command_failed/command_timeout/execution_error/setup_failed/setup_timeout/setup_environment_error/artifact_mutated。除 artifact_mutated 外的六个码使失败的第一条链具备开第二条链（attempt 2）的资格；载荷内 DeliveryRef 的验证结果可携 `verification.failureDetail`，语义同 run.delivery_verification_failed 的有界单行说明）。",
  },
  {
    type: "run.delivery_reverification_unavailable",
    description: "reverify 链 outcome：unavailable（每链恰一条，按 transcript 顺序绑定其所属请求；非空 unavailableReason；不可作为第二条链的资格来源）。",
  },
  // TD-348: sessionShape on this fact is one of the closed-set values
  // no_session / process_session / session_rebooted. The value is payload-only
  // (no MCP output schema consumes it); adding session_rebooted does not change
  // any wire schema.
  {
    type: "run.process_missing_confirmed",
    description: "Lead 授权的孤儿进程零模型结算确认事实（常量 PROCESS_MISSING_CONFIRMED_TYPE 写出）：`wao runs settle` 写 {settledBy: \"lead_settle\", sessionShape, reason, reasonSha256}，repackage 的孤儿结算写空载荷；与 terminal failed（reason=process_missing）转移经 transitionState factEvents 原子同批落盘，恰一条；无配套转移的孤立事实不构成可恢复证明（fail-closed）。",
  },
  {
    type: "run.correction_requested",
    description: "纠偏入队事件（MCP `run_correct` 与 CLI `wao runs correct`，两面同一服务；恰一条/correctionId）：载荷 {correctionId（闭集字母表 ≤64 字符——exactly-once 键）, prompt（≤15000 字符，落盘脱敏同 prompt.sent）}；runner 重读 prompt 投递；安全查询面（run_activity）只投影 status，永不回显正文。",
  },
  {
    type: "run.correction_claimed",
    description: "runner 在 append lock 内原子认领（{correctionId}）：durable crash-safety 标记——claim 后崩溃的 correction 不再重投（no double turn），终态清扫按 terminal_race 拒绝。",
  },
  {
    type: "run.correction_delivered",
    description: "runner 已把追加轮交给 backend 的在途纠偏接口（{correctionId}）：进程类 backend 写进 provider stdin，kimi-web 经 HTTP 排队并 steer 进活动轮。\"delivered\" 只证 runtime 接受了它，不证模型执行了该轮；幂等（已 delivered 再记为 no-op）。",
  },
  {
    type: "run.correction_delivery_failed",
    description: "追加轮没有交出去（{correctionId, reason ∈ {stdin_closed, send_failed} 闭集}）：stdin 已关闭、写入被拒，或 kimi-web 排队/steer 失败；该 correction 的终态，无正文回显。kimi-web 排队成功而 steer 失败时，上游仍可能在后续轮消费该消息——send_failed 不等于一定没执行。",
  },
  {
    type: "run.correction_rejected",
    description: "终态清扫或确认超时时仍未交出的追加轮被拒（{correctionId, reason}，闭集 CORRECTION_REJECTION_REASONS）：rejectOutstandingCorrections 对已入队的 pending/claimed 项默认 terminal_race，按 correctionId 排序批量原子落盘；appendCorrectionRejected 对已送达但等不到 provider 确认的项补一条 terminal_race。每个 outstanding correction 恰一条。入队时的校验拒绝只返回给调用方（{outcome: \"rejected\", reason}），不写这条事件。WAO 从不中断/抢占/自动重试，拒绝是正常闭集出口而非错误。",
  },
  {
    type: "run.correction_continued",
    description: "先停再续成功的幂等键（{correctionId, childRunId}）：父转录落一条，同 correctionId 重试原样回报 continued 与同一个 childRunId，不再落到 terminal_run；不含纠正正文/provider 数据。",
  },
  {
    type: "run.upstream_session_deleted",
    description: "释放上游 provider 会话成功（{backendSessionId}；终态卫生或 reclaim 删树后）。",
  },
  {
    type: "run.upstream_session_already_gone",
    description: "终态释放时探测上游会话已不存在（{backendSessionId}）；absent 不等于探测失败。",
  },
  {
    type: "run.upstream_session_delete_skipped",
    description: "上游会话删除被跳过（{backendSessionId, reason}，如 busy——会话仍在忙，留给下轮）。",
  },
  {
    type: "run.upstream_session_delete_failed",
    description: "上游会话删除尝试失败（{backendSessionId, reason（闭集，兜底 http_error）, 可选 code}）；只记账，绝不逆转 run 终态。",
  },
  {
    type: "run.worktree_released",
    description: "终态回收 worktree 成功（payload 为空；以删除后 existsSync 复检为准——remove 成功且复检不在场才写）。",
  },
  {
    type: "run.worktree_already_gone",
    description: "终态回收时探测 worktree 已不在（payload 为空；absent≠探测失败，探测失败走 release_failed/skipped 形状）。",
  },
  {
    type: "run.worktree_release_skipped",
    description: "worktree 释放被跳过（{reason}）：stop_unconfirmed——只读运行与终态自动回收的 worker 停止还没确认，留树等迟到收取；unproven_path——（旧转录）accept 释放时绑定事实里的路径无法证明，或终态自动回收时树的身份不可证（路径链有链接/不在 git 登记/真实路径不等于本 run 派发目录（run.started.cwd 真实路径）下的 .wao-worktrees/<runId>/与绑定源仓库不同仓/目录名非本 runId）；not_tip——（旧转录）accept 释放时 HEAD 不是交付 commit 的 tip，或终态自动回收时 HEAD 不附着在 wao/<runId> 分支 tip（含 detached），保树取证；state_unproven——终态自动回收时本 run 绑定的终态未落盘；content_present——终态自动回收时树有 staged/unstaged/untracked/ignored 内容（被 ignore 的产物也算内容，与只读树释放不查脏的标准不同）；inventory_unreadable——终态自动回收时内容清点不了（git 读失败、skip-worktree/assume-unchanged、子模块）；nested_tree_present——终态自动回收时树下有嵌套运行树（在册，或未登记但有内容）；tree_in_use——终态自动回收删除前扫运行存储，发现别的尚未终态 run 的 run.started.cwd 或 worktreePath 等于本树或位于本树内（真实路径比较，含跨项目桶；载荷带占用者 byRunId）；occupancy_unprovable——同一扫描读不出或判不定（存储根缺席、桶目录 stat 失败、派发事实缺失或缺工作目录、候选转录读不出），按 fail-closed 保留；worker_question_unanswered——终态自动回收时本 run 的 worker 提问尚未由已启动的续修子运行回答且谱系未关闭，留树等待 Lead 答复。",
  },
  {
    type: "run.worktree_release_failed",
    description: "worktree 释放失败（{reason:\"still_present\"}——删除后复检仍在，或意外抛错后复检仍在：抛错≠完好，可能已半删，按可疑处理）；绝不逆转 accepted 决定。",
  },
  {
    type: "run.worktree_branch_recycled",
    description: "worktree 释放成功后的分支回收成功（payload 为空；for-each-ref 全 refs 可达性判定无独有提交才 `branch -d`）。",
  },
  {
    type: "run.worktree_branch_kept",
    description: "保留判定，两种树形态各一义：链接树是分支回收判定保留分支（{uniqueCommits：独有提交数} 或 {reason：-d 拒绝等原因}），分支回收失败绝不反过来污染释放结果（独立 try，事件即事实）；私有克隆（run.started.worktreeForm 为 private_clone）是删前检查判保留、整个克隆不删（{uniqueCommits：克隆里新写、源仓对象库没有的提交数} 或 {reason：head_drift / nested_worktree / probe_failed}）。",
  },
  {
    type: "run.lineage_closed",
    description: "线系显式关闭（{rootRunId, reason（有界正文）, reasonSha256}——路径不替代内容）：写入后 run_continue 对该线系的续跑被拒（闭态检查读根转录 bound 事件）；已闭合重入=跳过写事实、补偿重试释放。",
  },
  {
    type: "run.lead_commit_check_started",
    description: "`runs verify-commit`（采纳协议承载）首命令前写入：checkId 随机 nonce、受检提交全形、命令清单原文 + commands-file 字节 sha256、timeoutMs、终态判定依据（准入只认终态 run.state_change；legacy 推断终态无准入资格，追加自检事件会翻转其推断状态）、提交关系事实字段（isDeliveryCommit/containsDeliveryCommit/adoptedFromTrailer，记事实不设拒）；`kind:\"lead_self_check\"` + `independentAuditRequired:true` 边界锁。仅有 started 无 outcome 是合法的不完整证据，绝不读作通过。",
  },
  {
    type: "run.lead_commit_check_outcome",
    description: "`runs verify-commit` 收口：status∈{passed,failed,aborted}、results[]（index/exitCode/timedOut/durationMs + 失败 8KiB 尾）、独立 cleanup∈{ok,failed} 字段。不做恰一条 CAS（允许多次核验，checkId 区分）；本事件族不进 validateDeliveryFacts/decide/wao accept 的任何判定输入。",
  },
  {
    type: "workflow.started",
    description: "legacy：只出现在旧转录（workflow 层已退役，不再有写入方）。DAG 执行开始（写独立 `wf_*.jsonl`，经 JsonlTranscript.append）：载荷 {workflowId, nodeCount, layers}；payload 冲突字段重命名保护信封（nodeRunId/nodeType/nodeAgentId）。",
    legacy: true,
  },
  {
    type: "workflow.node.started",
    description: "legacy：只出现在旧转录（workflow 层已退役，不再有写入方）。DAG 节点开始（`wf_*.jsonl`）：载荷 {nodeId, nodeType, nodeAgentId}——节点的 type/agentId 写盘前改名，不覆盖信封字段。",
    legacy: true,
  },
  {
    type: "workflow.node.completed",
    description: "legacy：只出现在旧转录（workflow 层已退役，不再有写入方）。DAG 节点完成（`wf_*.jsonl`）：载荷 {nodeId, runId→nodeRunId, completed, error?}——typed 拒绝文案（如 dispatch_cwd_not_found）随本事件落盘，是 CLI 汇总外的唯一持久诊断出口。",
    legacy: true,
  },
  {
    type: "workflow.completed",
    description: "legacy：只出现在旧转录（workflow 层已退役，不再有写入方）。DAG 执行完成（`wf_*.jsonl`）：载荷 {workflowId, completed, executed[], skipped[]}。",
    legacy: true,
  },
].map((entry) => Object.freeze({ legacy: false, ...entry })));

/** 已登记事件类型名（冻结数组，按登记顺序）。 */
export const TRANSCRIPT_EVENT_TYPES = Object.freeze(TRANSCRIPT_EVENT_REGISTRY.map((entry) => entry.type));

// 校验用的集合只在本模块里：冻结的 Set 仍可 .add()，导出它就能让别处绕过登记表。
const REGISTERED_TYPES = new Set(TRANSCRIPT_EVENT_TYPES);

/** 登记判定（登记表查询的唯一入口）。 */
export function isRegisteredTranscriptEventType(type) {
  return typeof type === "string" && REGISTERED_TYPES.has(type);
}

// ── 严格模式与进程级违规清单 ────────────────────────────────────────────────
//
// 违规清单按进程记账（类型 → 次数）。strict 开启时：report 函数先记账、置
// 非零退出码，再抛错（抛错被调用方吞掉时，退出码与退出钩子仍让测试红）。
// strict 关闭（生产默认）：只对每种类型往 stderr 打一次警告，随后照常
// 序列化写盘——绝不丢弃、拒绝或推迟事件。

export const TRANSCRIPT_EVENT_STRICT = process.env.WAO_TRANSCRIPT_EVENT_STRICT === "1";

const strictViolations = new Map();
const nonStrictWarned = new Set();

if (TRANSCRIPT_EVENT_STRICT) {
  process.on("exit", () => {
    if (strictViolations.size === 0) return;
    const names = [...strictViolations.entries()]
      .map(([type, count]) => `${type} x${count}`)
      .join(", ");
    process.stderr.write(
      `[transcript-events] unregistered transcript event type(s) written under WAO_TRANSCRIPT_EVENT_STRICT=1: ${names}\n`,
    );
    process.exitCode = 1;
  });
}

/**
 * 记录一次未登记类型的写出尝试。strict：记账 + 置非零退出码 + 抛错（调用
 * 方的序列化失败，事件不落盘）。非 strict：每种类型警告一次后返回，事件
 * 照常落盘。
 * @param {string} type 事件类型名（可能非字符串——如实报告）
 * @throws {Error} 仅 strict 模式
 */
export function reportUnregisteredTranscriptEventType(type) {
  const label = typeof type === "string" ? type : String(type);
  if (TRANSCRIPT_EVENT_STRICT) {
    strictViolations.set(label, (strictViolations.get(label) ?? 0) + 1);
    process.exitCode = 1;
    throw new Error(
      `unregistered transcript event type: ${JSON.stringify(label)} — add it to TRANSCRIPT_EVENT_REGISTRY in src/transcriptEvents.js (or name it in the test fixture's syntheticEventTypes allowlist)`,
    );
  }
  if (!nonStrictWarned.has(label)) {
    nonStrictWarned.add(label);
    process.stderr.write(
      `[transcript-events] warning: unregistered transcript event type written: ${label} — registry is src/transcriptEvents.js\n`,
    );
  }
}
