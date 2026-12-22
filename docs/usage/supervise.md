---
read_when: run 在跑时：等待、看状态和活动、停止
---
# 监督

> [使用手册](../usage.md)

本页的 MCP 工具（`run_status`、`run_activity`、`run_stop`、`run_await_result`）的参数与形状以生成层 `docs/surface/mcp-tools.md` 为准（权威源是代码，随代码再生成）；本页写完成监督需要的用法、默认值、闭集取值和边界。状态机与事件定义见 `docs/02-architecture.md`，事件表见 [transcript 格式](transcript.md)。

## 先看这里

| 要做的事 | 最常用的写法 | 细节在 |
|---|---|---|
| 等一个运行到终态 | MCP `run_await_result`（单次 `waitMs` 0..270000，缺省 45000）。窗口正常到期（`observation.outcome` 为 `window_expired`）只回活性摘要、不停 worker，再调一次即可；因可数苗头提前返回时看下一行。CLI `wao runs wait <runId>`（`--wait-ms` 30000..600000，缺省 270000），窗口到期也退出 0，是否终态看输出 | 「MCP 等待（`run_await_result`）」 |
| 等待因可数苗头提前返回 | 看摘要，需要时读 `run_activity`；继续等就把 `attentionId` 加进 MCP 的 `acknowledgedAttentionIds`。CLI 照退出码 6 输出里的重挂命令继续（`--ack` 只能配 `--until-settled`） | 「可数苗头（`attention`）」 |
| 挂着等到收口（含交付验证） | 后台跑 `wao runs wait <runId> --until-settled`（宿主要能在后台命令退出时叫醒 Lead）：默认每 30 分钟叫醒一次（退出 6），照输出的重挂命令继续；多个运行一起等就列 runId（去重后 2–16 个），先有结果的先返回。交付运行终态后，MCP 用 `run_delivery` 带 `waitMs`（单次窗口 1000..300000，到期时验证可能还在跑）等验证 | 「等待到收口：`runs wait --until-settled` 与 `nextStep`」 |
| 看一眼现在怎样 | MCP `run_status`（可带 `expectedWorkspaceRoot` 核验归属）；CLI `wao status <runId>` | 「MCP `run_status`（即时状态查询）」 |
| 看它最近在干什么 | MCP `run_activity`（绑定工作区、脱敏、分页）；CLI `wao tail <runId>` 是运维用的原始事件输出（默认最后 20 条），转给别人前留意 | 「MCP `run_activity`（活动时间线下钻）」 |
| 停掉它 | CLI：`wao status <runId>` 读 `observedSeq`，再 `wao stop <runId> --observed-seq N --reason TEXT`。MCP：两步都对同一个 `runId`、同一个项目根——先读 `run_activity` 最新条目的 `seq`（没有条目传 0；目标项目不是宿主缺省绑定时也要传 `expectedWorkspaceRoot`），再 `run_stop`，带 `observedSeq`、`reason` 与项目 Git 顶层的 `expectedWorkspaceRoot` | 「MCP `run_stop`（停止运行）」 |
| 很久没动静，要不要停 | 看提示：最近 10 分钟见过生命体征、又没有具体理由时，建议先别停；有具体理由（如持续越界写入）照样可以停。去留由 Lead 决定 | 「Lead 安静监督与续接」 |
| 提示说 runner 不在或心跳停了 | 先干跑 `wao runs settle --run-id <runId> --reason-file F`，看结果再决定是否结算 | 「Lead 安静监督与续接」 |
| 等待调用超时或连接断了 | 只读的观察调用（`run_await_result` 等）中断不会停 worker，但运行此刻的状态未知：用 `run_await_result(waitMs:0)` 或 `run_status` 重读；交付等待断了就省略 `waitMs` 重查 `run_delivery`。`run_stop` 回包前断开时，停止可能已经发生，先重读状态。Claude 桌面端约 60 秒就结束一次 MCP 请求：单次 `waitMs` 别超过 45000 ms，长等待用后台 `wao runs wait --until-settled` | 「被拒与传输中断」 |

<a id="lead-quiet-supervision"></a>
## Lead 安静监督与续接

监督的目的，是及时发现需要决策的变化，不是证明 Lead 一直在线。以下是跨模型默认操作规则。

- **按事件汇报**：派发前说明本轮目标和边界；之后在完成、失败、实质进展、风险/阻塞变化、需要 Owner 决策或 Owner 主动询问时汇报。没有新事实/判断/决策时不反复输出"仍在运行"，不重复计划与已有结论。长任务可安静数十分钟以上；不能隐瞒已观察到的重大事项。
- **少查询、长等待**：优先 `run_await_result` 等终态提前返回的等待工具，用缺省 waitMs 反复调用（不拉长单次窗口）。到期无实质变化就继续等；不要每隔几秒点查，也不要为同一状态串联 status/activity/collect/diagnose。查询完成不等于必须发用户消息。
- **安静不等于失去监督**：按观察窗口检查终态、Owner 输入与活性/异常信号。断连或超时只代表本次观察不完整；恢复后先点查原 run，不重复派发。长等待、沉默和耗时都不是自动 stop/retry 或接受交付的理由。
- **WAO 什么时候自己收口、什么时候等你决定**：口径同一条——控制面只在运行没有生命体征时因"等不到进展"自动收口，有生命体征就不替你放弃。各车道体征与落点不同，kimi-web 有一处例外：
  - **zcode**：任一生命体征（动作/正文、模型流、工具子进程、工作目录变化、上游重试退避）成立就继续等，都没有才约 5–10 分钟收口；上游宣布本轮不再重试时几秒内收口。判据与事件见 [troubleshooting §6.9](../troubleshooting.md#69-zcode-运行什么时候会被控制面自动收口生命体征口径) 与[架构](../02-architecture.md) §2.5。
  - **kimi-web**：命令/工具结果分别在输入就绪与工具结束时落；turn 结构有变化算进度，没有变化时 60–240 秒问 serve，不活跃或问不到就收口；自上次产出增长以来续命静默满 30 分钟也收口；超过 30 分钟不落任何帧的命令会被收掉。
  - **进程式后端**（codex / claude-code / deepseek-acp）：没有轮内自动收口门，运行到进程退出或 Lead 中止；崩溃、协议错误照常收口。codex / claude-code 静默满 5 分钟后取基线、30 秒后再比对，落 `process_active`/`files_changed` 只是给 Lead 看的事实，不收口；deepseek-acp 的命令在调用到达时落 `tool_use`。

  运行未到终态、转录读取可信，且转录里 ≥30 分钟没有新的动作或正文时，三个面都会直接告诉你。CLI `status` 附一行 `advisory`、MCP `run_status` 带 `leadAdvisory`：写明多久没有、最近活动是什么、要停怎么停（带 `observedSeq` 与理由），最近 10 分钟内见过生命体征时建议没有具体理由先别停。`run_await_result`（CLI `runs wait` 同款）只在 `semanticNotes` 带 `observation.transcript_quiet`。runner 经下节同一证明已不在时，`status` / `run_status` 静默满 15 分钟就给，改说先干跑 `runs settle`；CLI 另附 runner stderr 尾部。runner 未被证明不在、但 owner 心跳已停时，advisory 改说心跳停了几分钟、先干跑 `runs settle`，不再教停。没有可用租约而本机开机晚于最后可见活动时，另带重启关系事实（不证明开机后无续跑）。停不停由 Lead 决定。
- **宿主例外**：Owner 可明确要求固定频率更新；宿主更高优先级指令要求更短等待/更频繁更新时遵守并简要说明限制，把无变化更新压到最低。不要把某一宿主的频率限制变成 WAO 通用规则，也不承诺本手册覆盖宿主指令。
- **跨会话续接**：经 Owner 要求或批准，在项目本地工作笔记保留目标、授权范围、已确认事实/待证假设、证据路径、断点、下一步与停止条件，给后续 Lead 留可发现入口；只在事实或决策变化时更新，不抄轮询流水。compaction 摘要是线索，续接前重读笔记并核对 Git、WAO 查询与原始报告；笔记不能冒充运行台账、验收结果或新授权。

## MCP `run_status`（即时状态查询）

`run_status` 让 MCP host 查询一个 run 的当前状态，与 CLI `status` 复用同一 service（`getRunStatus()`），不 shell-out CLI；只读。输入接受 `runId`，可选 `expectedWorkspaceRoot`（absolute Git 顶层）：给了就证明并核验该运行的归属（不属于即归属拒绝，见下文）；不给时按 `runId` 直读，行为不变。`runDir` 等控制参数 server-owned。安全输出只返回机器标识 + 时间戳；`lastEvent`/`lastActivity` 不存在时为 `null`。非终态且快照可信时另带可选 `activitySummary`（CLI `status` JSON 同字段；`--format line` 不变）：observedSeq、elapsed/quiet、命令/错误/重试/写入计数、≤3 条 recent 与相对路径、`signals`；文字与路径按 run_activity 口径脱敏截短，仍禁原始转录、工具输入/输出正文、绝对路径与凭据；≤2048 字节，超限固定降级并置 `truncated`。

- `lastEvent.meaning` 只对停止验证事件给出闭集解释：`runtime_quiet_verified|runtime_quiet_unverified|null`。`run.stop_verified` 的稳定含义是"worker runtime 已静默"——可能来自普通终态清理或显式 `run_stop`，不得据此推断 Lead 调过 stop。续跑清理有一条未核验通过（`path=resume_claim_cleanup` 的 `run.stop_unverified`）且没被同一会话的后续核验抵消时，最后一条即使是 `run.stop_verified` 也报 `runtime_quiet_unverified`。
- `agentId` 是 transcript envelope 盖戳的 canonical worker 身份（闭集字符 `[A-Za-z0-9._-]`，长度 1..128，SSOT 在 `canonicalAgentId.js`）。只有每个事件都具备与请求 `runId` 一致的 `runId` 且同一个合法 canonical agentId 才返回该 id；缺失、冲突、非法或跨 run 一律降级为 `"unknown"`——不抛错、不伪造身份、不是自动停止门，不从 worker 自由文本推断。
- 绝不返回原始 event payload、完整工具输入/输出正文、绝对路径、PID、prompt、argv、环境变量、凭据或旧的 `lastActivitySummary`；`activitySummary` 里的命令、assistant 文本与相对路径都先脱敏再截短。`content` JSON 与 `structuredContent` 一致。失败返回固定文案 `run_status failed`，不拼接 message/stack/path。

## MCP `run_activity`（活动时间线下钻）

`run_activity` 是 workspace-bound、只读、幂等的活动下钻工具：从同一份 transcript 快照投影一页事实，不追加 audit、不直接返回 JSONL、不做进度估计或总结建议。

- 输入：`categories` 闭集（含 `correction`）与 `afterSeq`/`cursor` 形状以生成层为准；`pageSize` 为 1..50；`cursor` 是由上一页返回的 opaque token。
- 输出：当前 state/terminal、各类别总计、当前页 entries、`truncated`/`nextCursor` 和 `availableDrilldowns`。条目缺省最新在前（`order:"asc"` 按时间顺读；cursor 往更早翻）。各条目给的内容：
  - message：两层脱敏（精确值 → 形状）后的有界文本。thinking：可选 `text`（同序两层脱敏，截到 500 字符保留开头）与 `truncated`；旧转录无正文时缺席。command：命令原文（`text`）与 `ok|failed|unknown`——同序两层脱敏后清控制字符、截到 400 字符保留开头（`truncated`）；形状兜底覆盖密钥名赋值/参数、`Authorization`/`Bearer`、URL/`curl -u` 口令、PEM 私钥块、常见令牌形状，没有形状的秘密不在覆盖范围，绝对路径照原样。
  - tool_use：工具名 + 输入里最能说明"在对什么动手"的字段（`detail`：命令/文件/模式/查询/URL/任务 id，脱敏、200 字符；无则缺席），脱敏同命令原文。tool_result：错误布尔与输出尾部（`tail`，脱敏后取最后 400 字符，`truncated` = 清洗后长于 400）；失败工具的尾部可含报错正文。
  - 文件：只给安全 repo-relative path。`runtime_status`：闭集（`initialized|streaming|provider_retry|process_active|files_changed|serve_active|unknown`），不返回 stream delta/retry error/session/model；未知事件用固定 sentinel。
- 安全顺序：动态文本先 exact-secret，再形状脱敏，再清洗 C0/C1/DEL，再截断/分页；绝不返回完整 tool input/output、error text、credential、PID、provider session。
- cursor 绑定 runId、冻结前缀、视图与位置，append-only 可续。历史变更/收缩、跨 run/view、malformed/越界返回结构化恢复 `status:"cursor_rejected"` + 静态 `choices`（`isError:true`、带 `structuredContent`、无 entries/counts/nextCursor），须显式重请求首页或用已知 `afterSeq`（如 `run_await_result` 数值 cursor）。WAO 只呈现事实与选择，不自动重试/停止/决策，不回显 raw cursor 或动态错误。归属不明的归属拒绝见 `run_await_result` 节；无效 envelope/畸形输出固定 `run_activity failed`，无 structuredContent。
- `scopeObservation`（advisory、additive）：闭集 `within_declared_paths | outside_declared_paths | unknown`；字段（`observedFileCount`、上限 25 条的脱敏 `outsidePaths` 等）与 `complete:true` 的准确语义——只说明快照已终态且每条确认的 `file_written` 都能在有效合同权威下求值，不证明文件系统完整性、语义、验收，也不表示 worker 仍在运行——见[架构](../02-architecture.md)的 scope 投影段（该口径的唯一完整家）。
- `readOnlyObservation`（advisive、additive、仅声明过只读的 run 才出现）：闭集 `no_writes_observed | writes_observed | unknown`。权威、fail-closed 与诚实读法（`writes_observed` 是运行中告警、`no_writes_observed` 不是"没写"、观察到越界写不自动停止——终审归 Lead）见[架构](../02-architecture.md)的只读声明段；cursor 续页从冻结前缀投影（append-only 稳定），新读第一页可观察后追加的写。

## MCP `run_stop`（停止运行）

`run_stop` 让 MCP host 停止一个失控的 worker run，与 CLI `stop` 复用同一 service（`runStop.js`）。destructive、目标必传——`expectedWorkspaceRoot` 给出本项目 Git 顶层，run 不属于它即拒（不读缺省绑定）；不返回 PID/path/session 等跨项目探测标识。

停止之前（对所有车道相同）：

1. 先看它在做什么：MCP `run_activity`（缺省最新在前）；CLI `status <runId>`。
2. 最近 10 分钟内有生命体征（任何 worker 事件，含 `runtime_activity`）就不要随意中止——建议，不拦你：长测试、长思考、等后台任务都是这副样子。
3. 写明理由并带位置：MCP `run_stop({ runId, observedSeq, reason })`（`observedSeq` 取 `run_activity` 最新条目的 `seq`，没有填 0）；CLI `stop <runId> --observed-seq <n> --reason "<理由>"`（`n` 取 `status` 的 `observedSeq`，缺项即报错）。两项记进 `run.stop_requested`，连同体征距今多久。
4. 你看的位置之后 worker 又有动作且已是 2 分钟前，或其后运行有续跑认领或重放（目标可能换了）——决定照着过时状态做的，stop 拒绝（零副作用）：重看再决定。刚落下的事件不算过时。

输入只接受 `expectedWorkspaceRoot`、`runId`、`observedSeq`、`reason`；观察过时、其后有续跑认领或重放、或 `observedSeq` 不是该转录位置时以固定文案拒绝（零副作用）；只带 `runId` 会被 schema 拒绝。其余控制参数 server-owned。安全输出只返回机器标识 + 终态事实，不含路径/PID/session：

- `terminalAccepted`（first-terminal-wins 仲裁是否认领 `aborted`）、`terminalState`（终态）、`sideEffectAttempted`（是否执行了 taskkill/abort 等破坏性副作用——rejected loser 为 false）、`stopVerified`（进程式 worker 已退出，或服务端会话（kimi-web）已由会话状态与 token/message 稳定性确认静默）。服务端观察面不可读时返回 unverified，不能把网络/endpoint 失败当作已停止；观察到 session 仍 active 时也只报告并告警，WAO 不自动执行会波及其他会话的全局清理。stop verification 以后置 PID 存活检查为准，不假验证（ESRCH=已退出，EPERM/未知=保守 alive）。失败返回固定安全文案 `run_stop failed`。

停止路由由会话记录决定：`proc_<pid>` 或带 `hostPid` 的会话（进程式，如 zcode）走进程树击杀并核验；带 `serveUrl` 的走服务端中止（kimi-web 中止该会话，鉴权用派发该运行的 agent）；没有 `backend` 时不发请求（固定 `unresolved`）。agent/token 取不到、与记录对不上、backend 无中止、或既无 pid 也无 `serveUrl` 时：零发包、不认领终态，记 `run.stop_unverified` 并告警（worker 还在跑，需修 registry 或手动处理）。resume 重放的运行取 `run.rerun` 的新目标；读快照后又出现续跑/重放也拒绝（零击杀，见架构 §4.1）。会话与 agentId 都是 runId 绑定读取，外 run 伪造 `session.created` 夺不走目标。

## MCP 等待（`run_await_result`）

MCP 面用 `run_await_result` 等待终态或 liveness 摘要，避免 busy `run_status` 轮询；`runAwaitResult.js` 自带有界等待循环（复用 `runWait.js` 的活性投影），不 shell-out CLI；只读——不追加 transcript、不改 terminal state。**长等待 = 重复调用 `run_await_result` 直到终态；交付 run 终态后用 `run_delivery` 带 `waitMs` 等收口；挂到收口用 CLI `runs wait --until-settled`（见下节）。单次窗口：MCP `waitMs` 0..270000、缺省 45000；CLI `--wait-ms` 30000..600000、缺省 270000。**

### 参数与返回时机

CLI `runs wait --wait-ms` 非法时退出 1：非数字（如 `abc`）在 CLI 层以固定文案 `--wait-ms must be a number` 拒绝，不回显原值、不调用服务；越界或非整数（如 `1000`、`30000.5`）由服务边界报错。不带 `--until-settled` 时按 Ctrl-C 会打印中断快照后退出 1；`--until-settled` 的 SIGINT 退出码 130 见下节。

`runId` 必填；`runDir`、registry、`force`、timeout 等控制面参数是 server-owned。`afterSeq`（整数 ≥0，可选）：

- 省略：以首次读取时的最大 `seq` 为基线——只统计窗口内的新进展，不把历史误报为 progress。
- 显式 `0` 或正整数：统计 `seq > afterSeq` 的全部进展（含历史），用于续读——把上次返回的 `cursor` 传回即可。

`waitMs` 是 Lead 的单次观察窗口（区间与缺省见本节开头；`waitMs:0` 是 point-in-time 读取）。窗口到期只返回 liveness（此时 `terminal:false`），不表示 worker 失败，也不会中止 worker。返回时机：run 到达终态（completed/failed/aborted/timed_out，`returnedEarly:true`）；可信、非终态快照上看到未确认的可数苗头（`observation.outcome:"attention"`、`returnedEarly:true`，见下节 attention）；或 `waitMs` 到期仍未终态（`returnedEarly:false`，附带 liveness 摘要让 Lead 决定下一步）。窗口内的新进展通过到期的 liveness=`progress` 体现。若返回 `terminal:true`，该终态事实已足够，Lead 直接进入 `run_collect`（无交付的 run 不需要再调用一次 `run_status`）。

### 只认本 run 的事件（旧格式转录例外）

状态投影与 liveness 计数都按 runId 绑定（全无信封的 legacy 快照除外，其活动计数仍按全部事件统计）：`run_await_result` 只看本 run 信封事件（初始读与每次 poll 同一过滤）——外 run 高 seq 活动行不伪造 `progress`，尾部伪造 `run.state_change` 不把等待翻成终态、也不阻断终态观察。全无信封的 legacy transcript 状态投影降级 `pending`，不可归属永不投影为终态——不 throw、不转 read_failure，窗口如实耗尽后返回非终态。CLI `runs wait` 的 Ctrl-C 中断快照同款绑定。

### 返回字段

安全有界输出只返回机器字段 + liveness 摘要；attention 返回另带同一份 `attention`/`summary`（摘要口径同 `run_status`，命令、assistant 文本、相对路径都脱敏截短；完整 tool input/output、绝对路径、凭据仍不出现）。字段语义：

- `state`：从 transcript 投影的当前状态（含 `unknown`）；`terminal`：是否终态；`cursor`：已观测到的最大 `seq`（下次 `afterSeq` 的续读点；读失败 `null`）；`returnedEarly`：`true` = 终态提前返回，`false` = `waitMs` 到期。
- `observationOutcome`：闭集 `observed` / `read_failure`（快照不可读/不可信——fail-closed，不把陈旧事件 liveness 与新鲜 owner 心跳拼成"看似当前"的观测）；`readFailureReason` 仅在 read_failure 时为闭集机器码（`transcript_parse_failed`/`legacy_event_shape`/`snapshot_unavailable`），否则 `null`，绝不带 error message/path/command/credential。
- `liveness`（读失败 `unknown`）、`activityEventCount`（相对 baseline 的证据事件数，读失败 `null`）、`lastActivityKind`（最近一条证据事件的闭合安全标签：`message`/`thinking`/`command`/`tool_use`/`tool_result`/`file_written`/`runtime_status`/`metrics`/`state`/`delivery`/`scorecard` 等，无则 `null`）。
- `ownerHeartbeat`：字符串枚举——`"fresh"`/`"stale"`（.owner 心跳在/不在阈值内）/`"n/a"`（终态返回）/`"unknown"`（读失败不查心跳）。
- `observation`：`{ outcome, waitedMs, windowMs }`，`outcome ∈ { point_in_time, window_expired, terminal, read_failure, attention }`——区分"窗口到期""终态""读失败"与"看到可数苗头提前返回"；`attention` 不是终止声明。
- `termination`：仅干净观测到终态时非空（`{ state, source, configuredMs, policySource }`），否则 `null`。`source ∈ { completion, execution_deadline, manual, provider, backend, control_plane, unknown }`：`execution_deadline` 仅当 wall-clock 截止定时器真的触发（有 bound `run.timed_out` 事实），否则 `timed_out` 态降级 `unknown`——Lead 不会误判 WAO 停了 worker；`configuredMs`/`policySource` 来自绑定的 `run.wait_policy`（缺失/冲突/畸形 → `null`/`unknown`，缺失不等于 disabled）。
- `agentId`：envelope 盖戳的 canonical worker 身份（同 `run_status`，缺失/冲突降级 `"unknown"`）；`availableDrilldowns`：静态有界披露（`run_activity`/`run_diagnose`/`run_collect`；终态未收口时另给指向 `run_delivery` 的等待条目），不自动调用、不停止 run。

### `liveness` 怎么读

`liveness` 取值（从 transcript 事件流 + owner 心跳投影，不引 isAlive）：

- `terminal` —— run 已到终态（completed/failed/aborted/timed_out）。
- `progress` —— baseline 之后有证据事件（message/command/tool_use/tool_result/file_written/payload-free runtime status/`run.metrics`），worker 在产出。
- `process_only` —— baseline 之后无证据事件，但 owner 心跳新鲜（worker 进程仍在，疑似思考或卡顿）。
- `silent` —— baseline 之后无证据事件，且 owner 心跳过时或不存在（排队或疑似卡住）。

`run.metrics`（token/cost tick）算作进展，但其原始 token/cost 数值绝不返回——只暴露 `lastActivityKind:"metrics"`。证据事件的闭集由 `runWait.js` 所有；`ownerLiveness.js` 只负责心跳新鲜度 SSOT，不是完整 liveness 投影 SSOT。

脱敏口径同 `run_status`；`content` 的 JSON 与 `structuredContent` 语义一致。

### 被拒与传输中断

**归属拒绝**：`run_activity`、`run_await_result`、`run_delivery`、`run_delivery_review`（以及带 `expectedWorkspaceRoot` 的 `run_status` / `run_diagnose`）读到不能证明属于本次调用工作区（`expectedWorkspaceRoot`，省略时为缺省绑定）的运行时，返回 `<工具> refused: this run cannot be shown to belong to this call's workspace …` 固定文案：归属事实指向另一项目、子目录、非 Git、相对或已消失的路径，或缺失、重复、缺 cwd、互相冲突；只读、零写入；运行属于另一项目时，把那个项目的根作为 `expectedWorkspaceRoot` 传入再重试。不回显路径或 runId。其余 service 失败返回固定安全文案（如 `run_await_result failed`），不泄漏 zod 校验信息。

transport keepalive：MCP SDK 的请求超时可能短于观察窗口。client 通过 `onprogress` 请求进度时，server 每次 poll 后向该 `progressToken` 发标准 `notifications/progress`；client 设 `resetTimeoutOnProgress:true` 则每条进度重置自身计时器。标准 MCP 机制，不 patch host、不改全局 timeout；最大总超时仍由 host 决定。host 不请求进度时 server 不发通知。

transport 恢复契约：`run_await_result` 是只读 advisory 工具。一次调用没有返回结果（transport drop/超时被 host 中断）时观察状态是 unknown——没有 control-plane 变更、没有停止 worker；恢复方式是 point-in-time 重读（`run_await_result(waitMs:0)` 或 `run_status`）。绝不能从 transport 丢失推断 worker 是 alive 还是 dead；只有干净观测到的终态（`termination` 非空）才陈述终止事实，且来源是闭集 `termination.source`，不是猜测。

三个互相独立的时钟（执行截止、后端请求超时、Lead 观察等待）的职责划分见 [架构](../02-architecture.md) 的"三钟分离"。

### 可数苗头（`attention`）

WAO 只在可信、非终态快照上报事实；是否纠偏由 Lead 定。闭集三条：

| 原因 | 条件 |
|---|---|
| `read_only_write_observed` | 只读声明 + `writes_observed`，写入路径 ≥1 |
| `outside_declared_paths` | 范围外路径 ≥1；`unknown` 不算；git 忽略目录里的文件不算 |
| `check_in_due` | CLI `runs wait --until-settled` 每 30 分钟定时叫醒一次（`--check-in-minutes` 改间隔，10–240） |

`outside_declared_paths` 由调用方只读问工作树的 `git --no-optional-locks check-ignore --stdin`；git 不可用或工作树不在时不叫醒（状态未知），摘要里文件计数照常。命令重复不再叫醒；`summary.recent` 仍保留命令文字与 `exit`。

`run_await_result` 可选 `acknowledgedAttentionIds`（≤32，`att_`+16 hex）：未确认苗头立即返回 `observation.outcome:"attention"`、`terminal:false`、`returnedEarly:true`，带 `attention`/`summary`/`nextStep`；终态→初始快照→每次可信非终态（`waitMs:0` 也判）；MCP 无 `check_in_due`。

边界：只保证后续带 `--ack` 的调用不为同一段再叫醒；两个同时挂着的等待进程可能各叫一次；已结束段不进 `signals`，id 也不再带。

### CLI fallback 与时钟

CLI fallback：`status` 轮询或 `tail --follow` 也能拼出观察，但语义不等同。

## 等待到收口：`runs wait --until-settled` 与 `nextStep`

**收口（settled）**是同一份可信快照上的闭集判定：运行已终态；有交付时，原始验证与最新 reverify 链都已有结果。未请求交付、打包失败、隔离失败都算收口；事实校验 malformed、原始验证尚无结果却已有 reverify 事实、reverify malformed、孤立 reverify 链、绑定的打包失败不止一条、请求了交付而终态后既无 `delivery_created` 也无 `delivery_failed` 是"无法判定"。收口不含"验证通过""Lead 已验收""WAO 收尾已完成"——`verification passed is not acceptance` 恒成立。

`wao runs wait <runId> --until-settled`（与 `--wait-ms` 互斥）：每 15 秒重解析、读新快照、判一次；只读、不停 worker、不设总时长。退出码：`0` 收口（终行带 `nextStep`；交付收口另有 `Delivery:`/JSON `delivery`，续修子交付另加 `Land:`；JSON 键 `settled`/`runId`/`state`/`settlement`/`nextStep`）；`3` 连续 4 轮不可信/无法判定，或 `verifier_gone`（终态等验证、验证进程已不在；completed 不可重试，重新打包的按相同范围再跑 `runs delivery repackage`；JSON 附 `basis`），或 `runner_gone`（非终态但 runner 已由只读干跑 `runs settle` 证明不在）；`4` 持久冲突；`5` `runner_unproven`（静默满 30 分钟、心跳不新鲜、本轮证明被未知类理由拒绝；JSON 附 `refusal`/`quietMinutes`/`rebootedSinceLastActivity`）。`nextStep` 先 `status` 再干跑 `runs settle`；停/结算/重挂归 Lead。`130` SIGINT（只输出一份快照）。两道证明各每 5 分钟至多一次，成立后重解析/重读/再判：已收口 0，仍等验证或非终态 3。诚实边界：能否唤醒取决于宿主；前台运行、resumed、reverify 进程已死、证明被正面证据拒绝会一直等；未知类拒绝静默满 30 分钟以 5 退出。非终态满 30 分钟无新体征时进度行给 `runs settle`/`stop`（只在 Lead 决定时用）。进度：文本写 stdout，`--format json` 写 stderr；首轮、状态/原因变化、不可信轮及其后一轮、距上一行满 5 分钟时打印；终态等验证的轮里（验证或复验还没有结果），同机测试闸被别人占着、且这样满 2 分钟时另打一行闸的事实（谁占着、占多久，无路径与命令行；有"本轮在等闸"的证据才说排队，否则只陈述持闸事实），状态不变每 10 分钟至多一行。

`runs wait --until-settled` 也判 attention（两证明后重读；已走终态/冲突/不可信出口的轮不判）。看到未确认苗头提前返回，退出码 `6`——这是提醒，不是终态，照输出里的重挂命令继续等；文本给原因、计数、≤3 行 `recent` 与重挂命令，JSON 带 `attention`/`summary`/`rearmCommand`。`--ack`（≤32，只配 `--until-settled`）让已看过的段不再叫醒；重挂的 `--ack` 取所有目标仍在 `signals` 的 id，超 32 只留锚点最新。`--check-in-minutes`（10–240，只配 `--until-settled`；缺省 30 分钟）在命令层计时，到点只返回一次 `check_in_due`、退出码 6，给未收口目标的 `summary`；attentionId 由截止时刻派生并带 `dueAt`，重挂照抄分钟数、计时重开。三条原因与去重边界见上节。

多目标：`<runId> [<runId>...]`（去重后 2–16 个，仅 `--until-settled`）先到先返回：首个结局立即停其余（唤醒在睡的、不再新起证明，在途的跑完；证明排队，至多一个在跑）；停掉的目标即时判定一次：收口、首次解析即冲突，或当前可信快照上的 attention；其余交给重挂。有结局的各打同款终行，仍在等的补 `Still waiting: …` 与重挂行（照抄 `--run-dir`/`--format json`，另带仍有效的 `--ack` 与原 `--check-in-minutes`）；JSON `{multi,results,remaining,rearmCommand}`；进度行各带 runId。attention 也停表，但目标是非终态、仍留在 `remaining` 里（不像 settled 那样移除）。退出码取最需处置的（`4 > 5 > 3 > 6 > 0`）；SIGINT 130，有结局照打终行、其余打中断快照。

重启之后：主机重启杀掉后台等待与全部 runner，宿主应用重启只杀等待（runner 经 WMI 启动桥存活）。回来先 `lead_preflight` 核对未结运行；等待以非 0 码退出时先看 `run_status` 再决定是否重挂。

`nextStep` 是一句固定模板。CLI 等待结果带没等到收口时怎么接着等（按体征年龄分档，阈值同安静监督）。CLI 面写命令、带 runId；MCP 面由 `run_dispatch`、`run_continue`、`run_delivery`、`run_consult` 带（先写工具名；派发/续修/会审回执另给带 id 的 CLI 等待，宿主有后台命令行时用，放不下不加）。`run_await_result` 在 attention 返回时带一条 `nextStep`（看摘要，需要时读 `run_activity`，继续等就把 attentionId 加进 `acknowledgedAttentionIds`）；worker 提问与具名失败诊断各自带的下一步见[结果](results.md)「MCP `run_diagnose`：诊断失败原因」。模板上限 480 字符（`NEXT_STEP_MAX_LEN`）：id 太长放不下时，当前运行的 id 换成 `<runId>` / `<consultId>` 占位并说明先替换再执行（真实 id 在同一结果里），仍放不下才抛错。`run_delivery` 带 waitMs 的等待同由收口判定决定（"验证中拒收"与"reverify pending"未收口也会等；区间与缺省见[交付](delivery.md)）。
