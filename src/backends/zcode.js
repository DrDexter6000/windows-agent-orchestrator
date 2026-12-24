// src/backends/zcode.js
//
// zcode backend（进程式 stdio app-server）：驱动智谱 ZCode 桌面版捆绑 CLI 的
// `app-server` 子命令（ZCode Protocol v1，行分隔 JSON）。
//
// 上游协议事实（live 事实 = 2026-10-01 本机实测 zcode.cjs 0.16.9，探针
// %TEMP%\wao-probe-20260930\zcode-probe*.cjs 只读参照；bundle 源码事实 =
// 同日对桌面捆绑 zcode.cjs（sha256 FAD4C35C…E6275F，15450 行）的只读核证，
// 行号在案——live 与 bundle 两类证据在下文分别标注）：
//   - 入口：`node <zcodeCliPath> app-server`。zcodeCliPath = agent.binary，指向
//     桌面版捆绑 CLI（本机 D:\...\ZCode\resources\glm\zcode.cjs）——**该路径随
//     桌面更新漂移**，故 binary 必填、由 registry 提供（不猜 PATH）。登录态与
//     桌面版共享（无需额外认证；凭据不在 env 面，envPolicy 无可选继承名）。
//   - 信封：行分隔 JSON，**非标准 JSON-RPC**——请求 `{id, method, params}`（带
//     `jsonrpc` 字段会被上游 zod 拒收）；响应 `{id, result|error}`（error 含
//     code/data.name/message——zod 校验错误逐字段教学，如实透传有界错误文本）。
//   - **双向**：server 会向 client 发请求，且 client 的应答会被上游 zod 逐方法
//     校验（zcode.cjs:15262 resolveClientRequest → resultSchema.parse，解析失败
//     = 服务端请求 reject）——应答空对象对带必填字段的方法是**校验失败**，不是
//     安全默认。逐方法应答形状（schema 全部 bundle 核证，zcode.cjs:72）：
//     `session/requestRuntimePreferences` → `{nativeSearchEnhancementsEnabled:false}`
//     （pGt：该 boolean 必填、其余字段有缺省；不应答则 session/create 15s 超时——
//     live 实测）；`interaction/requestUserInput` → `{action:"decline"}`（CYe：
//     action ∈ {accept,decline,cancel} 必填）；`interaction/requestPermission` →
//     `{decision:"deny"}`（JL：decision ∈ {allow,deny,escalate,modify} 必填——
//     **绝不自动授权**）；`interaction/requestProviderRuntimeHeaders` →
//     `{headersApplied:false}`（DGt 判别联合的 false 臂）；`interaction/
//     requestOfficialMcpAuthHeaders` → `{ok:false,reason:"official_auth_unavailable"}`
//     （OGt 的 ok:false 臂 reason 必填且 ∈ PHt 枚举——裸 {ok:false} 过不了校验）。
//     其余未知方法照此应答**显式错误帧** -32601（无交互 client 可代答的诚实拒绝，
//     绝不猜 schema）。通知（无 id：startup/storageState 等）忽略即可。
//   - `session/create` params `{workspace:{workspacePath, workspaceKey}}` →
//     result.session.sessionId（sess_ 前缀）、result.session.model、
//     result.settings.model.available[]、result.projection（status 等）。
//   - `session/setModel` params `{sessionId, model:{providerId, modelId,
//     options:{reasoningLevel?}}}`——providerId="bigmodel-api"、modelId=
//     "GLM-5.3"|"GLM-5.3-Flash" 已 live 验证（GLM provider 系 Owner 在桌面 UI
//     配好）。缺 reasoningLevel 时部分模型报 "Reasoning level is required"。另有
//     `session/setThoughtLevel {sessionId, thoughtLevel}`（v1 不用）。expectedRevision
//     v1 不传（跨轮 revision 追踪未实测，不发明）。
//   - `session/setMode {sessionId, mode}`（fresh 与 resume 都发，setModel 之后、
//     提交之前固定 mode:"yolo"）：无头 CLI `-p` 默认即 yolo（--help 在案：
//     "default: yolo for --prompt"），而 app-server 的 session/create 默认 build
//     （安全默认、写需许可）——scorecard 实测 GLM-5.3 写文件被权限层拦截
//     （"Write tool was blocked by the WAO headless permission layer"，
//     runs/reliability/run_20261001213724000cy1b3a）。worker 无人值守，写许可必须
//     放开（与其它席位 --dangerously-skip-permissions / permission_mode:"auto"
//     姿态对齐）。mode 枚举 = ["plan","build","edit","yolo","auto"]（bundle schema
//     $j 核证）；expectedRevision v1 不传（同 setModel 纪律）。setMode 失败 =
//     fail-closed 固定错误拒绝派发（权限没放开比派发失败更危险）。
//   - `session/send` params `{sessionId, content:<文本>}` →
//     `{accepted:true, stateRevision}`；消息经 `session/messages {sessionId}` 轮询：
//     result.messages[].parts[]（type:"text" 带文本；type:"step-finish" 带
//     reason:"stop" 与 tokens——**轮次完成信号**；type:"tool" 带 callId/tool/state
//     {status, input, output|error}——工具调用帧，completed 轮投影为证据事件，
//     形状见 zcodeToolIdentityEvents / zcodeToolResultEvents / projectTurnToolEvents 注释——TD-199 起台账驱动增量投影）。
//   - `session/resume {sessionId}`（bundle 核证，live 未逐测——第三轮 auditor #1）：
//     **resume 轮 spawn 后必须先发它**，这是上游把持久化会话装载回内存并注册进
//     本进程会话表的唯一途径。依据链（zcode.cjs 行号在案）：15262 协议服务器
//     `sessions:new Map`（**每进程一张**，spawn 新进程 = 空表）；15256 setModel
//     实现 QKo 先走 requireSession；15245 requireSession（Xy）查表 miss 即抛
//     `"Session is not active: <id>"`；15256 resume 处理器 zKo → 装载器 wRn——
//     从 sessionStore 读持久化记录（miss 抛 "Session not found"）后
//     `sessions.set(sessionId,…)` 注册，唯一注册点除 create 外；72 行 rGt 参数
//     schema `sessionId` 必填（其余全可选）。故 resume 轮次序固定：
//     **resume → setModel → send**（跳过 resume 的 setModel 必然 "Session is not
//     active"）。resume 响应 = 与 create 同源的 snapshot（15256 zKo → D4 → sZo →
//     15251 QPn：session/settings/messages/projection…），据此做形状核验。
//   - 其他在册方法（bundle 方法表实证，形状未逐一实测）：`session/stop`（中止
//     候选——abort() 在进程仍活时先试它，形状未经 live 验证，按 `{sessionId}`
//     发送、失败/未知如实上抛固定错误）、`session/fork`、`session/subscribe`/
//     `session/event`（事件推送，v1 不用）。
//   - 无头 CLI 另有 `-p --json`（返回 sessionId/turnId/response/usage）与
//     `--resume sess_<id>`——v1 不用（无模型选择 flag），仅作参照。
//
// 完成判定（B′ 根修 2026-10-10 起为【身份切片】；v1-v4 的位置式判据退役）：
// 快照取自唯一在途的 `session/messages`（决定 0117），本轮 = 基线消息 id 集
// **之外**的消息；锚点 U =
// 本轮新 user 消息（多条时以 sentContent 精确等值回显消歧，live 实证 echo
// t≈1s 在场）；完成 = 存在新 assistant 消息 A（A.parentID === U.id）且 A 的
// 末位 part 是 step-finish(stop|error)。历史变异（基线消息 id 有序序列不再是
// 当前快照前缀——头部插入/重排/删除/compaction 改写都会击穿）→ 具名失败
// "history mutated non-append"，绝不静默续用错位快照。resume 历史缺消息身份
// → 发送之前拒绝（session/send 帧数为 0，零 token）。依据链：live 探针实证
// （2026-10-10，glm-flash 真机三轮 fresh→同进程→跨进程 resume，消息
// info.id/role/parentID、part id/messageID/sessionID 全数在场且跨快照稳定，
// assistant info 另带 anchor.turnId——上游原生轮次身份原语在场；证据
// .dev/bprime-evidence/）+ 双席方案会审（consult_20261010134035145ef1yzp，
// opus 席 bundle 源码预警 + kimi 席观测面清单）+ 验收反例组（test
// ⑨h 头插假完成/⑨i 头插+真新轮/⑨j 合法同文/⑨k 错 parent/⑨l 缺 id 拒派/
// ⑫f 旧证据不重发；⑨h/⑨i/⑨k/⑨l/⑫f 在旧位置判据上实证红）。旧判据
// （全局尾部 step-finish 且序号 ≥ 基线）的缺陷：头部插入使旧 stop 右移入
// 区间 → 假 completed + 发射旧答案，连带击穿 0052 失败即弃（假 completed 让
// 下一轮照常 resume 半死会话）与 run_lineage 交付链（finish 杀死真在跑的
// 续接轮）——B′ 残余就此关闭。判据不命中的等待形状由无进展兜底
// （**已有产出后**连续 60 拍无新 part → done(failed,
// "turn stalled")；60 = 60s @ 1s 轮询——GLM-5.3 步间静默实测 8-14s ×4 余量，
// 首轮 8 拍门被步间 reasoning 误杀，第二轮 live 诊断 run_20261001203009794bb6add
// 在案，取值依据见 NO_PROGRESS_POLL_LIMIT 注释）有界收口；零 part 阶段（正常
// 思考中——GLM-5.3 high reasoning 首 part 延迟实测 >8s，
// run_20261001195259045cle1ft）该门不生效，改由 silentTimeout（在场）或零 part
// 思考预算（缺席，120 拍）有界收口。上游已宣布本轮主轮请求不可重试
// （model_request_failed 且 retryable:false，或 attempt 已到 maxAttempts）时不等
// 这些兜底门：短宽限窗内没有新 started/retry_scheduled、也没有本轮 assistant 的
// step-finish 即 done(failed)（第 122 批 TD-359，见 UPSTREAM_FAILURE_GRACE_MS）。
// 快速门只在快照拉取成功、快照请求晚于失败、完成判据跑过之后判；turn.terminal 不加速。
// 第 280 批（zcode 4.2.0 后台活）：Agent 与后台 Bash 一律在后台跑——启动轮以
// step-finish(stop) 结束、会话转 idle，而任务还在 projection.backgroundJobs 里
// running；结束时通知以 <task-notification> 用户消息到达（可能自己开新一轮，也
// 可能并进正在跑的轮——第 2 轮实测，回答挂在第一条通知下）。完成判据成立
// （stop）时多问一句 session/read：本运行启动的任务（toolCallId 对得上本轮新消
// 息里的工具调用）还在 running、或已结束但通知未到（有界 30s，
// BACKGROUND_NOTIFICATION_GRACE_MS），就不收口；锚点扩为「原始 prompt + 各条通
// 知」，收口覆盖全部轮次；等待期子会话
// （backgroundJobs.childSessionId）的流分片算"流在收"的生命体征。读不到
// （session/read 报错 / 没有 backgroundJobs 数组）：从没认领过任务照旧直接收口
// （旧版本兼容）；确认过有后台活（已认领未收通知）就不放行，一直读不到由停滞门
// 兜底。扣住收口的只剩 bash 类任务在 running（worker 留下的开发服务器）且停滞门
// 到点无生命体征：按已有内容正常收口，不判失败；还有 subagent 在跑照旧停滞失败。
// 通信失败 =
// 进程死 = done(failed)（stdio 无 HTTP 重试面；请求超时/传输关闭同路径）。
//
// **TD-199（2026-10-02）证据投影同乘追加假设**：增量台账按 part 序号键控
// （live 实证 callId 缺席——3.17 线上拼写是 callID，WAO 不读，回落工具名；3.18 起
// 线上就是 callId——partId 跨快照稳定性未证实——见 projectTurnToolEvents
// 注释），头插同样使台账错位（漏发/重发证据）；可检测的**缩短**已 fail-closed
// （snapshot shrank → done(failed)），不可检测的头插与完成判据同残余等级。
//
// assistant 文本切片的诚实边界：上游消息表未实证携带 role 标注（live 事实只有
// parts 的 type 闭集 text|step-finish）——B′ 身份切片后 echo 是 user 消息自己的
// part，parent 过滤天然排除，回显剔除启发式已退役；本轮发言按 docs/02-architecture.md
// §2.2 分段各发一个 assistant message 事件（最后一条即回答），全部为空 =
// 按 failed 收口（N1 教训：传输成功不是可用答案，绝不伪造完成）。tool part 的
// 形状后经 bundle zod schema 核证（见 zcodeToolIdentityEvents 注释）——
// completed 轮投影为证据事件（file_written/command/tool_use/tool_result，2026-10-01
// 补齐，kimi-web F2 同族）；其余 part 类型（reasoning/file/patch/compaction/…）仍
// 未投影、不猜（reportsCommandExitCode=false 同源）。
//
// 结构纪律：镜像 deepSeekAcp.js（同为双向 stdio 行协议的进程式 backend）+
// processBackend.js 的进程管理惯例（可注入 spawnFn、buildChildEnv 安全继承、
// compileInvocation argv 预算、taskkill /T /F 树杀、stderr 尾部诊断脱敏）。
// 零新增依赖（仅 node: 内置）。

import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { SAFE_INHERITED_ENV } from "./processBackend.js";
import { inheritedEnvNames } from "../envPolicy.js";
import readline from "node:readline";

import {
  commandEvent,
  doneEvent,
  fileWrittenEvent,
  messageEvent,
  metricsEvent,
  modelRequestEvent,
  runtimeActivityEvent,
  toolResultEvent,
  toolUseEvent,
  writeIntentEvent,
  WRITE_INTENT_CORRELATION_STATUS,
} from "../runEvent.js";
import { createSecretRedactor, isSecretEnvName } from "../secretRedaction.js";
import { buildChildEnv, compileInvocation, isProcessPlaceholderSessionId } from "./processBackend.js";
import { QUOTA_SOURCE, httpQuotaContext, quotaBrandOfSource, readHttpQuota } from "./httpQuota.js";
import { performance } from "node:perf_hooks";
import { createStallTracker } from "./stallBudget.js";
import {
  describeProcessActivity,
  describeProcessJobActivity,
  fingerprintWorkingTree,
  snapshotDescendants,
  snapshotRunProcesses,
} from "./processActivity.js";
import { attachProcessJob } from "./processJob.js";
import { startKillProcessTree } from "../platform/processTree.js";

const BACKEND_NAME = "zcode";

// role/task 分隔符对齐 kimiWeb.js 的 ROLE_TASK_SEPARATOR——两个
// prompt 级角色合同通道的 backend 用同一分隔形状，避免两套事实并存。
export const ZCODE_ROLE_TASK_SEPARATOR = "\n\n---\n\n";

// worker 不带使用者的个人技能（2026-12-20 实测，zcode 4.2.1）：session/create 与
// session/resume 的 params 都带 toolDenylist，把上游的 Skill 工具拒之门外——否则
// 使用者本机的个人技能整张列给模型（实测首轮输入 17479 → 12668 token），既费
// token 又会把 worker 引去做无关的事。按次生效、不动使用者的配置；create 与
// resume 两处共用本常量。实测（Lead）：Skill 工具被拒后技能列表为 NONE——项目自己
// .agents/skills 里的技能同样看不到；项目的 AGENTS.md 照常带进来，不受影响。
export const ZCODE_TOOL_DENYLIST = Object.freeze(["Skill"]);

// 无进展兜底阈值：**已有产出后**连续 60 拍轮询无新 part → done(failed,
// "turn stalled")（真停滞的有界收口）。零 part 阶段（本轮基线后尚无任何产出）
// 本门**不生效**——分相纪律 kimiWeb R9 F3 同族，缺席分支由下方思考预算收口。
//
// 60 的取值依据（2026-10-01 第二轮 live 诊断，探针 zcode-live-diag*.cjs @
// %TEMP%\wao-probe-20260930 只读参照）：GLM-5.3 high reasoning 工具任务的 part
// 时间线（1s 轮询实测）t=1s text echo → t=4s step-start → t=4s~18s 无任何新
// part（模型步间 reasoning）→ t=18s step-finish——步间静默实测 8-14s；且
// reasoning 进展可能不逐拍暴露（上游或整步一次刷出：同日诊断实测 t=8s→t=10s
// 一跳 5 parts），「拍间无新 part」不等于「模型死了」。首轮的 8 拍门（8s）恰被
// 实测步间延迟击穿：delta drill run_20261001203009794bb6add 在 session.created
// 后 20s 报 "turn stalled (8 consecutive polls)"（echo+step-start 两拍产出后
// 静默 8 拍即误杀）。60 拍 = 实测最坏 14s × 4 余量 ≈ 56s → 取整 60s；轮次真死
// （上游不发 step-finish 且 60s 无变化）仍由本门有界收口。
//
// 否决的两段式（步内 30 拍 + 总 120 拍）：「总静默预算」按静默拍累计——长工具
// 任务的多个正常步间 reasoning 会累计击穿（如 10 步 × 12s ≈ 120s 即误杀），
// 「总时长预算」则会杀掉带持续产出的长轮——单一「单次静默间隙」门不引入这两类
// 新误杀面，语义最诚实（真死轮的恢复延迟 60s 可接受：与零 part 预算同数量级）。
//
// TD-197①（2026-10-03，双席会审 v2 + 实测校准修正）：旧 60 拍门（生产
// pollInterval=5000ms ⇒ 实际 300s 静默预算——会审 brief 曾误写"≈60s"，本注释
// 为修正后事实）一周内四次误杀真实工作（2026-10-02 ×3 报告/打包阶段 + 
// 2026-10-03 run_20261003093816570xtkvw4）。**实测校准**（turn 段事件间隙，
// 真实转录）：成功完成的同任务重试 run_20261003094617447bqyhql turn 内合法
// 静默最大 **276s**（次大 215s/119s——GLM-5.3 撰写大文件体时的批间静默），
// 旧 300s 门恰压在观测最大值上；10-02 被杀 run_20261002144448432xikf8k 先验
// gap 120s。故取 **floor=300s（恰不紧于旧门，永不收紧）×3 自放大 / 600s 硬顶**
// ——预算区间 [300s,600s] 严格宽于旧门：先验 120s gap 的 run 预算 360s，其
// 301s 终末静默（旧门杀点）存活；观测 276s 的 run 预算封顶 600s。有界性不破
// 坏（真停滞最迟静默段 ≥600s 收口；顶约束静默段而非墙钟——每拍另有请求/
// 重试/睡眠叠加，不宣称严格墙钟上界）。进度定义不变（parts 增长）；零 part
// 门与 silentTimeout 优先级不变。auditor 会审数值（floor 120s）基于错误的
// 1s-间隔前提，已被本实测校准取代（Lead 裁定，会审记录在案）。
const NO_PROGRESS_FLOOR_MS = 300_000;
const NO_PROGRESS_FACTOR = 3;
const NO_PROGRESS_CEILING_MS = 600_000;

// 流活性证词（2026-10-12，宿主项目反馈 + 三轮 glm-pro 真机探针）。
//
// 事故形态：run_20261012102243802j45ncc / run_20261012104046786m8kann——整文件
// 重写类任务上 GLM-5.3（max/high）单个模型请求连续思考数分钟，被停滞门判
// "turn stalled" 零产出收掉。zcode 自身日志实证模型没有卡死：被杀前的那次请求
// 237s 内收了 11,419 个 reasoning 分片（约 4.4 万字符）。
//
// 探针实证的上游行为（zcode CLI 0.16.9，glm-pro max）：
//   - `session/messages` 快照在一步完成之前**完全不暴露**该步的 reasoning：
//     探针里 step-start 之后 35-45s 快照零变化，随后 reasoning/text/step-finish
//     三个 part 一次性出现——"part 个数增长"这个进展定义对长思考步天然失明，
//     内容长度也无从观察（part 根本不在）。
//   - 同一时段 app-server 在 stdout 上持续推送通知帧 `v4/telemetry/event`，
//     其中 `params.kind === "stream.chunk"`（`channel`: thought/text，带数值
//     `chunkLength` 与 `sessionId`）逐分片一帧（一次 27s 的思考 2725 帧）。
//     此前 wire 对一切通知帧一律忽略。
//
// 用法（决定 0067，Owner 2026-10-12："没有任何生命体征才由控制面收口；只要有
// 生命体征就不轻易放弃，放弃与否由 Lead 决定，WAO 只做建议"）：任何一道收口门
// 到点（零 part 的 silentTimeout / 思考预算，已有产出后的停滞预算）都先看生命
// 体征，有任何一项就不收口：
//   ① 流分片——该会话在最近 STREAM_ATTEST_RECENCY_MS 内收到过流分片：上游正在
//      出 token，是"零 part 的活"不是停滞；
//   ② 进程活动——宿主进程的后代在 PROCESS_ACTIVITY_WINDOW_MS 的观察窗内有 CPU /
//      I/O / 进程生灭：工具命令在跑（测试、构建、后台任务）时模型不出 token、
//      快照不长 part，在动的是这些子进程。真实转录普查：12 次被停滞门收掉的运行
//      里 7 次死时有工具调用在途；
//   ③ 工作树变化——同一观察窗内，工作目录里已改动/未跟踪文件的清单、mtime 或
//      大小变了（输出交付物）；
//   ④ 上游重试等待——本轮主轮请求（querySource=main_turn 且 turnId 是本轮）的
//      model_retry_scheduled：上游在按 delayMs 退避，有效到到达时刻 + delayMs +
//      余量；每个安排（同 requestId 同 attempt）只在首见时立窗、其重复通知一律
//      不延长，链上其后出现
//      started/completed（换 requestId 也算）、turn 结束或换轮即作废且**粘住**——
//      作废前首见的安排连同其重复通知不再立窗，只有作废之后新出现的安排才能。
//      续命落 runtime_activity("provider_retry")（零载荷、节流）。failed 与
//      stream_stalled 本身不续命——只说明出过问题，不说明还在推进。时间边界
//      （maxAttempts 数总尝试、单请求只有流空闲超时、退避有上限不重置、整轮
//      总时长上界未知）见 createUpstreamRequestTracker 注释。
// ②③ 的判据、读数与看不到的形态见 processActivity.js。四项都没有 ⇒ 收口，文案
// 写明取到的读数；本轮主轮请求链的最后状态已知时，文案末尾追加有界上游摘要
// （闭集 status + 整数 statusCode + attempt/maxAttempts，绝不带 reason）——诊断
// 按这段摘要归因。
//
// **停滞续命没有任何自动上限**（同日早些时候的"续命静默满 120min 收口"硬顶已删）：
// 活着但迟迟不收尾的运行由 Lead 决定去留。控制面的职责是让 Lead 看得见（流在收
// 时节流发射 runtime_activity("streaming")，等待类命令据此显示有活动）并且停得掉
// （stop 经 session.created.hostPid 击杀本进程树，同批修通）。本条只管这三道
// "等不到进展"的门：协议错误、传输关闭、快照缩短、历史变异这些"证据归属不可信"
// 的失败照旧立即收口，不看生命体征。
//
// 取证只在"原本要收口"的那一刻发生：门到点且流不在收 ⇒ 取一次后代快照与工作树
// 指纹作基线，PROCESS_ACTIVITY_WINDOW_MS 之后再取一次比对（各约 1s 以内，不进
// 常规轮询）。取样本身占用时间，其间可能来了流分片或落了 part——所以比对得出
// "没有活动"后**不当拍收口**，先记下事实，下一拍照常轮询一遍（看快照、看流
// 计数），仍无进展才执行。两项证词都不适用（非 Windows 且非 git 目录）时没有
// 取样发生，立即收口，与此前一致；进程快照瞬时失败则下一拍重取，连续
// PROCESS_PROBE_MAX_FAILURES 次才按取不到处理；停滞门还要等静默满 NO_PROGRESS_CEILING_MS
// （读不出不等于没有活动，慢机器上快照会连续超时）。
//
// 只放宽、永不收紧：证词只在"原本要杀"的那一刻参与；上游改名/改形状/不再推送
// ⇒ 识别不到分片 ⇒ 行为退回只看进度与本机读数。流分片是上游内部遥测通道，形状
// 仅在上述版本实测过——诚实边界写在这里，不宣称稳定合同。
const STREAM_TELEMETRY_METHOD = "v4/telemetry/event";
const STREAM_CHUNK_KIND = "stream.chunk";
const STREAM_ATTEST_RECENCY_MS = 60_000;

// ===== 第四种生命体征：本轮主轮请求的重试等待（2026-10-15 探针事实） =====
//
// 额度耗尽时的长静默形态：zcode 在按 delayMs 退避重试本轮主轮请求。重试等待期
// 上游不出流分片（①失明）、无本地计算（②失明）、无产出落盘（③失明）——三道
// 收口门会把"上游在退避"误收成"已死"。数据源 = 同一路通知 `v4/telemetry/event`
// 里 `kind === "model.request.status"`（schema Zms，strict；Lead 2026-10-15 实测
// 事实记录 + 安装包只读核证，见 createUpstreamRequestTracker 注释）。
const TURN_STARTED_KIND = "turn.started";
const TURN_TERMINAL_KIND = "turn.terminal";
const MODEL_REQUEST_STATUS_KIND = "model.request.status";
const MAIN_TURN_QUERY_SOURCE = "main_turn";
// status 闭集（安装包 Zms schema 的 enum literal，全部成员在此列出）。
const MODEL_REQUEST_STATUSES = Object.freeze([
  "model_request_started",
  "model_request_completed",
  "model_request_failed",
  "model_retry_scheduled",
  "model_stream_stalled",
]);
// 重试等待续命的余量：zcode 的退避睡眠恰好睡 delayMs（Noe(mt, signal)），睡醒后
// 下一次尝试还要经排队、建连、首发事件才发 model_request_started，控制面轮询
// （生产 5s/拍）再叠加观察延迟。30s 覆盖这些环节且小于流分片新鲜度窗（60s）
// ——凭经验取值，无统计依据。
const RETRY_GRACE_MARGIN_MS = 30_000;
// 可采纳为续命窗的 delayMs 上界（具名 1 小时）。安装包事实（zcode.cjs ~2176）：
// server retry-after 的采纳条件是「≤300s（tHs = 5×6e4）**或**小于未封顶的计算
// 退避值」——缺省参数（baseDelayMs 2s、factor 2、attempt 从 1 起数）下未封顶的
// 指数项第 11 次尝试已达 2s × 2^10 ≈ 2048s，ZCODE_MODEL_RETRY_* 环境变量还能
// 放大 baseDelayMs/factor，故合法 delayMs 可远超 300s（缺省参数、第 9 次尝试、
// retry-after 400000ms ⇒ 采纳 400000ms）。1 小时宽于一切已核证的缺省形状，只拒
// 非有限值、负数与超过它的值（fail-closed）。
const RETRY_DELAY_MAX_MS = 3_600_000;
// 第 122 批（TD-359）：不可重试失败的收口宽限。上游对主轮请求回
// model_request_failed 且 retryable === false（或 attempt 已到 maxAttempts）时，
// 本轮不会再有正常完成——ZCode 3.19 在 4 秒内就记下 model.request.failed /
// turn.failed 并停止重试，旧实现却要等零 part 预算/停滞门（实测 5 分多钟）才收口。
// 现在只等这一小段：窗内若出现新的 started/retry_scheduled（链尾被换掉），或本轮
// assistant 的 step-finish（完成判据先于本门处理），就不收口；窗过仍以该失败为
// 链尾 → done(failed)，文案带固定句 + 现有 summarySuffix。
// 5s 的依据：retry_scheduled 与 failed 由同一个退避循环连发（现有夹具即同批到达），
// 5s 足够分辨；后端轮询缺省 5s/拍 ⇒ 最迟两拍内收口。turn.terminal **不**加速
// （它可能先于晚一拍到达的 step-finish）；本门只在快照拉取成功、且快照请求晚于
// 失败、完成判据跑过之后判。
const UPSTREAM_FAILURE_GRACE_MS = 5_000;
// 第 280 批：任务已结束但 <task-notification> 用户消息还没到的有界等待（自首见起
// 算）。超时且会话 idle 才按已有内容收口，不得无限等（行为合同见
// BACKGROUND 批注与 test/fixtures/zcode-4.2.0/README.md 的录制形状）。
const BACKGROUND_NOTIFICATION_GRACE_MS = 30_000;
// 流在收时向转录发 runtime_activity("streaming") 的最小间隔：一分钟一条——流活着
// 时，任何满 60s 的观察窗内至少有一条（更短的单次等待可能遇不上，体征年龄仍按
// 最后一条算）。
const STREAM_ACTIVITY_EMIT_MIN_INTERVAL_MS = 60_000;
const PROCESS_ACTIVITY_WINDOW_MS = 30_000;
// 收口门凭进程活动 / 文件变化续命时落转录事实的最小间隔（零 part 两道门到点后
// 每个观察窗都会续命一次，不节流会每 30s 一条）。
const VITAL_SIGN_EMIT_MIN_INTERVAL_MS = 60_000;
const PROCESS_PROBE_MAX_FAILURES = 3;

// 零 part 思考预算（silentTimeout 缺席时的兜底上界）：连续 120 拍无任何 part →
// done(failed)。取值沿用上轮裁定（首轮 live 证据 run_20261001195259045cle1ft：
// GLM-5.3 high reasoning 首 part 延迟 >8s；当时按 NO_PROGRESS_POLL_LIMIT × 15
// 推导得 120）。本轮停滞门提到 60 后两预算**显式解耦**（再按 ×15 推导会得 900，
// 非本意）：两者语义本就不同——零 part = 首产出前的冷启动/深思考/上游排队（更
// 不确定 → 120 拍 + silentTimeout 优先），已有产出后 = 管道已证活、只剩步间间隙
// （实测 8-14s → 60 拍已 4 倍余量）。仍保底有界——绝不无限等待。silentTimeout
// 在场时本预算不参与（零 part 等待只以 silentTimeout 为界）。
const ZERO_PART_POLL_LIMIT = 120;

// 请求级超时：session/create 涉及 storage 装载（live 探针曾给 60s），其余 30s。
const CREATE_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
// abort 的 session/stop 上界（失败即上抛固定错误；进程树杀兜底——"启动树杀，
// 结果不核实"，见 defaultTreeKill 诚实边界）。
const STOP_TIMEOUT_MS = 5_000;

const STDERR_TAIL_LIMIT = 4000;
const BOUNDED_TEXT_LIMIT = 300;

// 轮询缺省间隔（RunManager 传 config.pollInterval，生产缺省 5000ms）。
const DEFAULT_POLL_INTERVAL_MS = 1000;

/**
 * 上游原生模型 ref `<providerId>/<modelId>` 的拆分（恰好一个 "/"，两段非空）。
 * live 验证形状：bigmodel-api/GLM-5.3。返回 null = 不是该形状（调用方 fail-closed）。
 * registry.js 的 isZcodeModelRef 与本函数同形状（core 不上向 import backends，
 * 两处由 test/backends/zcode.test.js 的形状一致性用例互钉）。
 */
/**
 * 桌面捆绑 zcode.cjs 的**标准安装位置候选**（只认真实存在的文件；路径随桌面更新
 * 漂移，因此是候选表而不是常量）。本机值探测只在这里找 binary，找不到就报缺键，
 * 绝不写占位值。
 */
const LOCAL_APP_DATA = process.env.LOCALAPPDATA;
const HAS_ABS_LOCAL_APP_DATA = typeof LOCAL_APP_DATA === "string"
  && LOCAL_APP_DATA.length > 0
  && isAbsolute(LOCAL_APP_DATA);
export const ZCODE_STANDARD_BINARY_PATHS = Object.freeze([
  ...(HAS_ABS_LOCAL_APP_DATA
    ? [
      join(LOCAL_APP_DATA, "Programs", "ZCode", "resources", "glm", "zcode.cjs"),
      join(LOCAL_APP_DATA, "ZCode", "resources", "glm", "zcode.cjs"),
    ]
    : []),
  "C:\\Program Files\\ZCode\\resources\\glm\\zcode.cjs",
  "/opt/ZCode/resources/glm/zcode.cjs",
  "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
]);

/**
 * 本机值探测（会审项）：给出 zcode 车道在**这台机器**需要的键、能核实
 * 到的值、以及还没就绪的承重环境变量名。共享层（onboarding / laneTempRegistry）
 * 只经 factory 调用本能力，不出现后端身份串比较。
 *
 * - `binary`：条目已有就用它；否则在标准安装位置找真实文件，找到才写。
 * - 承重环境桥（ZCODE_*_PROVIDER_CONFIG_FILE，声明表在 application/loadBearingEnv.js）：
 *   解析顺序与 spawn 一致（条目 env → 进程环境 → User 作用域）；能解析到真实文件
 *   就不写 env；解析不到也不写占位——只把变量名放进 unreadyNames（不打印值）。
 *
 * @param {object} input
 * @param {object} input.agent 合成后的生效条目
 * @param {(declared:object)=>{status:string}} [input.resolveCandidate] 承重变量解析（注入）
 * @param {Function} [input.existsFn] 文件存在性探测（注入）
 * @param {Array<{name:string,kind:string}>} [input.loadBearingEnvDecls] 承重变量声明
 * @returns {{requiredKeys:string[], values:object, missingKeys:string[], invalidKeys:string[], unreadyNames:string[]}}
 */
export function probeZcodeMachineWiring({
  agent,
  resolveLoadBearingEnvFull,
  userEnvValues = new Map(),
  processEnv = process.env,
  loadBearingEnvDecls = [],
  isFileFn = (p) => { try { return statSync(p).isFile(); } catch { return false; } },
} = {}) {
  const values = {};
  const missingKeys = [];
  const unreadyNames = [];
  const invalidKeys = [];
  const binary = typeof agent?.binary === "string" && agent.binary.trim().length > 0 ? agent.binary.trim() : null;
  if (!binary) {
    const found = ZCODE_STANDARD_BINARY_PATHS.find((candidate) => {
      try { return isFileFn(candidate); } catch { return false; }
    });
    if (found) values.binary = found;
    else missingKeys.push("binary");
  } else {
    // 覆盖里写死的 binary 也要查真实文件（同名目录不算）；不存在按 invalidKeys 报。
    let exists = false;
    try { exists = isFileFn(binary); } catch { exists = false; }
    if (!exists) invalidKeys.push("binary");
  }
  // 按子进程**实际会收到的环境**判断（buildChildEnv 的继承集合 =
  // SAFE_INHERITED_ENV + inheritedEnvNames(agent)）。不在这个集合里的变量只能从
  // 条目 env 解析——进程环境和 User 作用域都不算。
  const inherited = new Set(
    [...SAFE_INHERITED_ENV, ...inheritedEnvNames(agent)]
      .filter((name) => typeof name === "string" && name.length > 0)
      .map((name) => name.toUpperCase()),
  );
  const agentEnv = agent?.env && typeof agent.env === "object" ? agent.env : {};
  const filteredProcessEnv = {};
  for (const [name, value] of Object.entries(processEnv ?? {})) {
    if (inherited.has(name.toUpperCase())) filteredProcessEnv[name] = value;
  }
  for (const declared of loadBearingEnvDecls) {
    const fromAgentEnv = typeof agentEnv[declared.name] === "string" && agentEnv[declared.name].length > 0;
    if (!fromAgentEnv && !inherited.has(declared.name.toUpperCase())) {
      unreadyNames.push(declared.name);
      continue;
    }
    const result = typeof resolveLoadBearingEnvFull === "function"
      ? resolveLoadBearingEnvFull({
        declared,
        agentEnv,
        processEnv: filteredProcessEnv,
        userEnvReader: (name) => (inherited.has(name.toUpperCase()) ? userEnvValues.get(name) : undefined),
        existsFn: (filePath) => { try { return typeof isFileFn === "function" ? isFileFn(filePath) : statSync(filePath).isFile(); } catch { return false; } },
      })
      : { status: "missing" };
    if (result?.status !== "ok") unreadyNames.push(declared.name);
  }
  return { requiredKeys: ["binary"], values, missingKeys, invalidKeys, unreadyNames };
}

export function splitZcodeModelRef(id) {
  if (typeof id !== "string" || id.length === 0) return null;
  const slash = id.indexOf("/");
  if (slash <= 0 || id.indexOf("/", slash + 1) !== -1) return null;
  const providerId = id.slice(0, slash);
  const modelId = id.slice(slash + 1);
  if (providerId.length === 0 || modelId.length === 0) return null;
  return { providerId, modelId };
}

/** messages[] → 按序展平的 parts[]（缺 parts 数组的消息贡献零个 part，宽容）。 */
function flattenParts(messages) {
  const parts = [];
  for (const message of messages) {
    if (Array.isArray(message?.parts)) parts.push(...message.parts);
  }
  return parts;
}

// ===== B′ 根修（2026-10-10，双席方案会审 consult_20261010134035145ef1yzp 的 D 项
// + live 探针实证）：消息/part 身份切片 =====
//
// 探针（.dev/bprime-evidence/，glm-flash 真机三轮：fresh→同进程→跨进程 resume，
// sessionId sess_bd596853-e563-4a03-9e08-5e61d2815011）实证上游 shape：
//   - 消息：info.id（msg_*）、info.role、assistant 的 info.parentID 指向其宿主
//     user 消息（=轮次锚点）；assistant info 另带 anchor.turnId/orderedMessageIds
//     与 time.created/completed（上游原生轮次身份原语——B′ 关闭条件满足）。
//   - part：id（part_*）+ messageID（宿主回指）+ sessionID 全数在场。
//   - ZCode 3.18.0 起同一批身份字段换了拼写：消息 info.messageId / info.parentMessageId，
//     part partId / messageId / sessionId（实测 2026-11-11，捆绑 CLI 自报版本仍是
//     0.17.1）。messageIdent 与 partIdOf 两种拼写都认，判据本身不变。
//   - 跨快照稳定：生成中途连拍 ⊆ 终拍、顺序保持（追加语义下的 id 稳定）。
// 完成判据/证据台账自本批起按【身份】归属：本轮 = 宿主 user 消息不在基线 id 集
// 且 parent 指向它的 assistant 消息；历史变异（基线 id 序列不再前缀）具名失败。
// 旧位置式判据（「尾部 step-finish 且序号 ≥ 基线」）在头部插入下可被旧 stop 右
// 移击穿（发射旧答案并假 completed，还会连带击穿 0052 失败即弃——假 completed
// 让下一轮照常 resume 半死会话）——身份切片从构造上关死该窗口。

function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}

// 同一身份的两种拼写（3.17 旧名、3.18 新名）取在场的那个；两个都在场却不一致时
// 不猜哪个对，按缺身份处理。
function oneIdentity(oldSpelling, newSpelling) {
  const a = nonEmptyString(oldSpelling);
  const b = nonEmptyString(newSpelling);
  if (a !== null && b !== null && a !== b) return null;
  return a ?? b;
}

/** 消息身份（info.id / info.messageId、role、info.parentID / info.parentMessageId；
 * 缺 id → null——调用方决定语义：历史缺 id =派发前拒，新消息缺 id =本轮锚点不可解
 * 由有界收口兜底）。 */
function messageIdent(m) {
  const info = m?.info;
  const id = oneIdentity(info?.id, info?.messageId);
  if (id === null) return null;
  return {
    id,
    role: typeof info.role === "string" ? info.role : null,
    parentID: oneIdentity(info.parentID, info.parentMessageId),
  };
}

/** part 身份（id / partId；缺身份的 part 在台账面保守跳过——完成判据只依赖消息级
 * 身份，不依赖 part id）。 */
function partIdOf(part) {
  return oneIdentity(part?.id, part?.partId);
}

// <task-notification> 用户消息的身份（第 280 批，test/fixtures/zcode-4.2.0/ 实测
// 形状：正文以 <task-notification> 开头，带 <task-id> 与 <tool-use-id>）。非通知
// 消息返回 null；缺字段按 null 记。
function taskNotificationIdentity(text) {
  if (typeof text !== "string" || !text.startsWith("<task-notification>")) return null;
  const pick = (tag) => {
    const value = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(text)?.[1] ?? "";
    return value.length > 0 ? value : null;
  };
  return { taskId: pick("task-id"), toolUseId: pick("tool-use-id") };
}

/**
 * 本轮锚点解析（纯函数）：newMsgs = 基线之后的消息（含 ident 与宿主 parts 文本）。
 * 原始锚点 = notificationIds 之外的 user 消息；多条时优先取 parts 含 sentContent
 * 精确等值回显者（live 实证 echo t≈1s 在场；上游偶发不回显时唯一候选即锚点，
 * 零候选=续等、多候选无回显=歧义续等——由既有有界收口兜底，绝不猜）。
 * notificationIds = 已确认属于本运行的通知消息 id（第 280 批：通知可能自己开
 * 新一轮、也可能并进正在跑的轮，按消息顺序追加为后续锚点）。
 * @returns {string[]} 锚点 id，按消息顺序（可为空数组——续等，由有界收口兜底）
 */
function resolveTurnAnchors(newMsgs, sentContent, notificationIds) {
  const users = newMsgs.filter((x) => x.ident?.role === "user" && !notificationIds.has(x.ident.id));
  const anchors = [];
  if (users.length === 1) anchors.push(users[0].ident.id);
  else if (users.length > 1 && typeof sentContent === "string" && sentContent.length > 0) {
    const echoed = users.filter((u) => (u.message?.parts ?? []).some(
      (p) => p?.type === "text" && p.text === sentContent,
    ));
    if (echoed.length === 1) anchors.push(echoed[0].ident.id);
  }
  for (const x of newMsgs) {
    if (x.ident?.role === "user" && notificationIds.has(x.ident.id)) anchors.push(x.ident.id);
  }
  return anchors;
}

// 本轮用量 = 本轮各 assistant 消息里 step-finish 的 tokens 之和，首个 step-finish 另记为
// firstRequest。一步就是一次模型请求；上游的 input 含缓存命中，这里减掉，与其它后端同口径。
// 不用 `session/usage`：它的 inputTokens 是最近一次请求的上下文长度，cacheReadTokens 长期为 0
// （4.2.0 实测，逐步求和才与 ZCode 自己的逐请求账相等）。
function metricsEventFromSteps(newMsgs, anchorIds) {
  let tokens = null;
  let firstRequest = null;
  for (const { ident, message } of newMsgs) {
    if (ident.role !== "assistant" || !anchorIds.has(ident.parentID)) continue;
    for (const part of Array.isArray(message?.parts) ? message.parts : []) {
      if (part?.type !== "step-finish" || !Number.isFinite(part.tokens?.input)) continue;
      const { input, output, reasoning, cache } = part.tokens;
      // 未做真实样本核对，保持原行为：tokens.cache.{read,write} 缺失按 0 计。
      const step = { output, reasoning, cacheRead: cache?.read, cacheWrite: cache?.write };
      for (const key of Object.keys(step)) if (!Number.isFinite(step[key])) step[key] = 0;
      step.input = Math.max(0, input - step.cacheRead);
      firstRequest ??= { input: step.input, cacheRead: step.cacheRead };
      tokens ??= { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
      for (const key of Object.keys(tokens)) tokens[key] += step[key];
    }
  }
  return tokens === null ? null : { ...metricsEvent(tokens), firstRequest };
}

// ===== 本轮主轮请求链（第四种生命体征的读数面，2026-10-15） =====
//
// 上游事实（桌面捆绑安装包里的 app-server 实现 zcode.cjs——即 agent.binary 指向
// 的那个文件，sha256 前缀 31965ce1d5d4a808，只读核证；行号按该 bundle）：
//   - 通知 `v4/telemetry/event` 的 `model.request.status`（schema Zms，strict）带
//     status 闭集（MODEL_REQUEST_STATUSES）、requestId、attempt、maxAttempts、
//     querySource?（main_turn / session_title / subagent / compact …）、
//     statusCode?、retryable?、delayMs?、reason?（自由文本）。
//   - **requestId 每次尝试轮换**：约 2170 行 hut(attribution, attempt) 在
//     attempt > 1 时换 crypto.randomUUID()——请求链不能按 requestId 分。
//   - queryId 不用于细分：createQueryId（`query_${randomUUID()}`）仅在
//     createCommand / steer / queue 三类**输入提交点**生成，子 traceContext 继承
//     父链的 queryId——同一轮（同一用户输入）的全部主轮请求共享同一 queryId，
//     分不开"同一轮里不同的主轮请求"。链 = 同 turnId 下 querySource ===
//     "main_turn" 的全部状态按到达顺序，只记最后一条。
//   - 时间边界（只读核证，供续命取舍参考）：
//     · maxAttempts 数**总尝试次数**（尝试循环 attempt 从 1 起数；bundle 内部
//       另有 maxRetries = max(0, maxAttempts-1) 的投影）。缺省 11，可被
//       ZCODE_MODEL_RETRY_* 环境变量覆盖；retry budget 无界时上报 0。
//     · 单次请求（每个 attempt）有**流空闲超时**：缺省 600s + 30s×重试序号
//       （streamIdleTimeoutMs ?? 6e5），超时发 model_stream_stalled（带 idleMs/
//       timeoutMs）。它只约束"流空闲"，不约束单次请求总时长——流持续滴落的
//       请求没有时长上界。
//     · 退避间隔**有上限、不重置**：计算退避 = min(2s × 2^(attempt-1), 60s)
//       （缺省，jitter 再乘 [0.5,1)）；server retry-after 在「≤300s 或小于未封顶
//       的计算值」时被整段采纳 ⇒ 单次 delayMs 可超 300s（缺省参数未封顶指数第
//       11 次尝试约 2048s，ZCODE_MODEL_RETRY_* 环境变量可再放大；控制面只按自己
//       的上界 RETRY_DELAY_MAX_MS 拒绝明显非 zcode 形状的值）。每次尝试自身
//       时长无上界 ⇒ **整轮总时长上界未知**。续命期间运行可能明显变长是有意
//       取舍（决定 0067：有体征的运行去留归 Lead）；不引入全局硬超时。
//
// 采纳条件（全部满足，缺一不采纳）：
//   - tracker 自会话建立即武装（activate），但 send 帧写出之前（markSent，先于
//     request 调用——写回调与 request 返回都可能晚于对端处理，PassThrough 级联
//     下应答甚至会在 write 调用栈内同步折返）到达的 turn.started 只记入基线
//     （seenTurnIds），不算本轮。「本次 send 之后」的判据 = 到达顺序 ∪ 基线
//     排除：send 帧写出之后到达、且 turnId 从未见过的首条 turn.started 才算
//     本轮（本运行一轮一 prompt，武装期的 turn.started 属于别的输入——如上一
//     轮的残留或会话标题轮）；
//   - sessionId 是本运行的会话；turnId 是本次 send 之后 turn.started 给出的本轮
//     turnId——turnId 从未见过的 turn.started = 换轮，链清空重来。采纳单调：
//     见过的 turnId（基线轮、当前轮、此前采纳过的轮）不再采纳，重复或迟到的
//     旧轮通知换不回旧轮。拿不到本轮 turnId 时一概不采纳（绝不猜归属）；
//   - querySource === "main_turn"（标题生成 session_title、subagent、compact 等
//     一概不是本轮主轮）。
// 数值与布尔字段经类型与范围校验后记录；reason 一律不读、不存、不回显。
function createUpstreamRequestTracker() {
  let sessionId = null;
  let turnId = null;
  let chain = null;
  // 续命窗：{until}。一条重试安排（key = `${turnId}:${requestId}:${attempt}`）只在
  // 首见时立窗：其后的重复通知一律不立窗、不延长——无论窗此刻属于它、已换给
  // 别的安排，还是已被作废。新的安排（新 attempt 或新 requestId）首见即立窗，
  // 覆盖当前窗。started/completed、turn.terminal、换轮作废当前窗；作废粘住由
  // 「只认首见」保证：作废前见过的安排连同其重复通知不再立窗，作废之后新出现
  // 的安排照常立窗。首见表在运行期内只增不清。delayMs 无效 / requestId 缺席时
  // 不立窗（fail-closed）；无效的首见同样记入首见表。
  let grace = null;
  // 不可重试失败候选（第 122 批）：链尾是 model_request_failed 且 retryable===false
  // 或 attempt 已到 maxAttempts 时记 {key, at}——key 含 requestId，用于识别重复
  // 通知（同一失败重复到达不重置宽限），at 是首见时刻。只有**当前最新请求**的失败
  // 才能立候选；被后续请求替换过的 requestId 的迟到失败不立候选（见
  // supersededRequestIds），避免旧请求的重复失败误杀新请求。链尾换成任何其它
  // 状态即清空候选。
  let failureCandidate = null;
  // 当前最新请求的 requestId，与已被后续请求替换过的 requestId 集合。requestId 每次
  // 尝试轮换；旧请求之后到达的**任何**通知整条忽略（更新链/摘要、失败候选、续命窗
  // 都不参与）——否则迟到的旧 429 会把当前 401 改写成额度问题，或把当前失败盖掉。
  let activeRequestId = null;
  const supersededRequestIds = new Set();
  const seenScheduleKeys = new Set();
  // send 武装状态：sendWritten = send 帧已进入写出（markSent 先于 request 调用）。
  // seenTurnIds = 见过的全部 turnId：send 之前到达的（基线：别的输入的残留轮）
  // 与此后采纳过的。
  let sendWritten = false;
  const seenTurnIds = new Set();
  let now = () => performance.now();

  const intIn = (value, min, max) => (Number.isInteger(value) && value >= min && value <= max ? value : null);
  const numIn = (value, min, max) => (typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : null);
  // 上游已宣布本轮主轮请求不会重试：failed 且明确 retryable:false，或本次尝试已
  // 是 maxAttempts 里的最后一次（attempt 从 1 起数，maxAttempts 数总尝试次数；
  // maxAttempts:0 = 上游重试预算无界，不是"到顶"——不得据此提前收口）。
  const willNotRetry = (entry) => entry.status === "model_request_failed"
    && (entry.retryable === false
      || (entry.maxAttempts > 0 && entry.attempt >= entry.maxAttempts));
  const failureKey = (entry) =>
    `${entry.requestId ?? "-"}:${entry.status}:${entry.attempt}/${entry.maxAttempts}:${entry.statusCode ?? "-"}:${entry.retryable ?? "-"}`;

  const handleTurnStarted = (p) => {
    if (typeof p.turnId !== "string" || p.turnId.length === 0) return;
    if (seenTurnIds.has(p.turnId)) return; // 采纳单调：见过的 turnId 不再采纳
    seenTurnIds.add(p.turnId);
    if (!sendWritten) return; // send 之前到达：只记入基线
    // 首个 turn.started（拿到本轮）或换轮：链与续命资格一并作废（旧轮的安排
    // 连同重复通知全部失效）。
    turnId = p.turnId;
    chain = null;
    grace = null;
    failureCandidate = null;
    activeRequestId = null;
    supersededRequestIds.clear();
  };
  const handleTurnTerminal = (p) => {
    if (turnId === null || p.turnId !== turnId) return;
    // 轮已结束：续命资格立即失效（粘住）。链保留——收口摘要仍要用本轮最后状态。
    // 第 122 批续修：terminal **不再**加速快速收口——它可能先于晚一拍到达的
    // step-finish；快速门只靠 5 秒宽限，且只在快照拉取成功、完成判据跑过之后判。
    grace = null;
  };
  const handleRequestStatus = (p) => {
    if (turnId === null || p.turnId !== turnId) return;
    if (p.querySource !== MAIN_TURN_QUERY_SOURCE) return;
    if (!MODEL_REQUEST_STATUSES.includes(p.status)) return;
    const requestId = nonEmptyString(p.requestId);
    // 第 122 批续修 4：已被后续请求替换的 requestId，它的**任何**通知整条忽略——
    // 不更新链/摘要、不立/清候选、不动续命窗。旧请求迟到的 429 不得把当前请求的
    // 401 改写成额度问题，反向也不得把当前 429 盖成未知状态。
    if (requestId !== null && supersededRequestIds.has(requestId)) return;
    const attempt = intIn(p.attempt, 0, Number.MAX_SAFE_INTEGER);
    const maxAttempts = intIn(p.maxAttempts, 0, Number.MAX_SAFE_INTEGER);
    if (attempt === null || maxAttempts === null) return;
    // requestId 追踪：新 id = 换了一次尝试，旧的进 superseded 集合；此后只采纳
    // 当前最新请求的状态。
    if (requestId !== null) {
      if (activeRequestId === null) {
        activeRequestId = requestId;
      } else if (requestId !== activeRequestId) {
        supersededRequestIds.add(activeRequestId);
        activeRequestId = requestId;
      }
    }
    const statusCode = intIn(p.statusCode, 100, 599);
    const delayMs = numIn(p.delayMs, 0, RETRY_DELAY_MAX_MS);
    chain = {
      status: p.status,
      requestId,
      statusCode,
      attempt,
      maxAttempts,
      retryable: typeof p.retryable === "boolean" ? p.retryable : null,
      delayMs,
      at: now(),
    };
    if (p.status === "model_request_started" || p.status === "model_request_completed") {
      // 链上来了 started/completed（换了 requestId 也算）——重试等待结束，续命
      // 资格立即失效（粘住）；之后是否再退避由新的 retry_scheduled 重新立窗。
      grace = null;
    } else if (p.status === "model_retry_scheduled"
      && typeof p.requestId === "string" && p.requestId.length > 0) {
      const key = `${turnId}:${p.requestId}:${attempt}`;
      if (!seenScheduleKeys.has(key)) {
        seenScheduleKeys.add(key);
        if (delayMs !== null) grace = { until: chain.at + delayMs + RETRY_GRACE_MARGIN_MS };
      }
    }
    // model_request_failed / model_stream_stalled 本身不续命（只说明出过问题，
    // 不说明还在推进），也不作废在途的窗：紧随其后的新 retry_scheduled 才是
    // 下一次续命；不再有则窗自然到期。
    //
    // 第 122 批续修：不可重试失败候选只在**当前最新请求**的失败上成立（key 含
    // requestId）；当前请求自己的任何会换掉链尾的新状态都清空候选。同一失败的重复
    // 通知（key 相同）保留首见时刻，不重置宽限。被替换请求的通知在上面已整条忽略，
    // 到这里的 requestId 只可能是 null 或当前请求。
    if (willNotRetry(chain) && requestId !== null && requestId === activeRequestId) {
      const key = failureKey(chain);
      if (failureCandidate === null || failureCandidate.key !== key) {
        failureCandidate = { key, at: chain.at };
      }
    } else {
      failureCandidate = null;
    }
  };

  return {
    // 会话建立即武装（一次）：此后本会话的 turn.started 先记基线，send 写完后
    // 采纳本轮（见采纳条件注释）。
    activate(id) {
      if (typeof id === "string" && id.length > 0) sessionId = id;
    },
    // session/send 帧写出之前调用（写回调与 request 返回都可能晚于对端处理，
    // PassThrough 级联下应答会在 write 调用栈内同步折返）：从此到达的
    // turn.started 不再只记基线。
    markSent() {
      sendWritten = true;
    },
    // 与停滞门共用一只单调钟（stallClock 测试注入缝在 _streamEvents 采纳）。
    adoptClock(clock) {
      if (typeof clock === "function") now = clock;
    },
    // 该 turnId 是否是当前已采纳的本轮（速度遥测的归属判据；send 帧写出前恒否——
    // 采纳与换轮见 handleTurnStarted，后台通知开的新轮也在采纳之列）。
    isAdoptedTurn(id) {
      return typeof id === "string" && id.length > 0 && id === turnId;
    },
    handleNotification(p) {
      if (sessionId === null || !p || typeof p !== "object") return;
      if (p.sessionId !== sessionId) return;
      if (p.kind === TURN_STARTED_KIND) handleTurnStarted(p);
      else if (p.kind === TURN_TERMINAL_KIND) handleTurnTerminal(p);
      else if (p.kind === MODEL_REQUEST_STATUS_KIND) handleRequestStatus(p);
    },
    // 时刻 at 仍有效的续命窗终点；无效返回 null。
    retryGraceUntil(at) {
      return grace !== null && grace.until > at ? grace.until : null;
    },
    // 本轮主轮请求已被上游宣布不会重试（failed 且 retryable:false，或 attempt 已
    // 到 maxAttempts）：宽限窗满、且用于作证的快照是**失败之后发出**的 ⇒ true。
    // snapshotSentAt = 本拍快照请求的发出时刻（与失败候选同一只钟）。失败前发出的
    // 旧快照晚到不能作证——它拍到的是失败前的画面，不能说明"没有 step-finish"。
    // turn.terminal 不加速（可能抢在晚一拍到达的 step-finish 之前）。
    upstreamFailureWillNotRetry(at, snapshotSentAt = null) {
      if (failureCandidate === null) return false;
      if (typeof snapshotSentAt !== "number" || snapshotSentAt <= failureCandidate.at) return false;
      return at - failureCandidate.at >= UPSTREAM_FAILURE_GRACE_MS;
    },
    // 收口文案末尾的有界上游摘要（状态未知返回 null——文案逐字不变）。只放
    // 闭集 status、整数 statusCode、attempt/maxAttempts；attempt/max 经校验必在。
    summarySuffix() {
      if (chain === null) return null;
      const parts = [];
      if (chain.statusCode !== null) parts.push(`statusCode ${chain.statusCode}`);
      parts.push(`attempt ${chain.attempt}/${chain.maxAttempts}`);
      return `; upstream: last main-turn request ${chain.status} (${parts.join(", ")})`;
    },
  };
}

// ===== 模型请求速度遥测（model_request 事件源，第 332 批）=====
//
// 上游事实（ZCode 4.2.1 真机 GLM 轮实测）：每个请求完成后 app-server 在**独立方法**
// `v4/telemetry/model-request-metrics` 上推一帧通知（不在 v4/telemetry/event 上）：
//   params { version, kind:"model.request.metrics", sessionId, turnId, requestId,
//            querySource, occurredAt（完成时刻，epoch ms）, durationMs,
//            timeToFirstContentMs?（首个思考/文本/工具输入字符起算）,
//            inputTokens, outputTokens（= 同一步 step-finish 的 output）, ... }
// 它紧跟该请求的 model_request_completed，先于 turn.terminal 与 step-finish 落进
// session/messages；querySource：标题轮 session_title、子代理 subagent、压缩 compact。
//
// 用法只此一个：Owner 看板的速度汇总（model_request 事件，每个 requestId 恰一条）。
// 纯遥测——不是体征/进度/证据：不碰 streamChunkCounts、请求链 tracker 的任何状态、
// 停滞门与 metrics。已完成的请求就是事实，即使下一次尝试已开始（不用 tracker 的
// superseded 规则剔除）。缓冲在 handleFrame 填充：运行中每拍开头排空（运行中卡片
// 有数），终局 done 前由事件流包装器排空（一切收口路径共用一处）。
const MODEL_REQUEST_METRICS_METHOD = "v4/telemetry/model-request-metrics";

function createZcodeModelRequestMetrics(tracker) {
  // 见过的 requestId（整个运行期去重：同一 requestId 两次 = 重复，只记首见）与
  // 待发的记录（按到达序）。
  const seenIds = new Set();
  const pending = [];
  const okNumber = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
  return {
    // handleFrame 每帧调用；用时、输出量、首字时间不合法整条不发（绝不回退猜测口径），绝不抛。
    // occurredAt 缺失或不合法时照发、只是没有完成时刻：算进全程平均，不进最近 5 分钟。
    observe(sessionId, p) {
      if (!p || typeof p !== "object") return;
      if (p.sessionId !== sessionId) return;
      if (p.querySource !== MAIN_TURN_QUERY_SOURCE) return;
      if (!tracker.isAdoptedTurn(p.turnId)) return;
      const requestId = p.requestId;
      if (typeof requestId !== "string" || requestId.length === 0 || seenIds.has(requestId)) return;
      if (!okNumber(p.durationMs) || !okNumber(p.outputTokens)) return;
      const first = p.timeToFirstContentMs;
      const request = first === undefined
        ? modelRequestEvent({
          basis: "step",
          outputTokens: p.outputTokens,
          generationMs: p.durationMs,
          endedAtMs: p.occurredAt,
        })
        : (okNumber(first) && first < p.durationMs
          ? modelRequestEvent({
            basis: "decode",
            outputTokens: p.outputTokens,
            generationMs: p.durationMs - first,
            firstTokenMs: first,
            endedAtMs: p.occurredAt,
          })
          : null);
      if (request === null) return;
      seenIds.add(requestId);
      pending.push(request);
    },
    // 待发的记录（到达序），取出即清。
    drain() {
      return pending.splice(0);
    },
  };
}

// 终局排空：done 事件前发出仍在缓冲的速度遥测（completed / failed / 停滞门 / 传输
// 关闭每条收口路径都过这一个包装，不逐处改 done 发射点）。运行中的排空在
// _streamEvents 每拍开头。
async function* withDrainedModelRequests(inner, requestMetrics) {
  for await (const event of inner) {
    if (event?.kind === "done") yield* requestMetrics.drain();
    yield event;
  }
}

// ===== completed 轮 tool part 证据投影（2026-10-01 补齐，delta 认证证据链）=====
//
// 缺陷（kimi-web F2 同族）：模型真写了文件（run_202610012228351231l4qsr——
// "File created at …wao_cert_coder_hq_muq3vm7a.txt"、文件真实落盘），但本 backend
// 的完成路径不投影 tool part → WAO 侧零证据事件，delta scorecard 的 hasEvidence
// 误红。补齐 = completed 轮把本轮 parts 里的 tool 帧投影为证据事件（证据先于
// assistant 文本发射——证据先行惯例。
//
// tool part 形状来源 = 捆绑 zcode.cjs（0.16.9，sha256 FAD4C35C…E6275F，**形状不
// 发明**）的 zod schema 只读核证。`session/messages` 结果 schema `U5i =
// {messages: [WZe]}`、`WZe = {info, parts: [qZe]}`（bundle 第 72 行 schema 块，
// 会话快照 ePe 的 messages 同源同形）：
//   - part 联合 `qZe = discriminatedUnion("type", …)` 的 tool 臂（.strict()）：
//     `{partId, sessionId, messageId, type:"tool", callId:Ru(string), tool:Ru(string),
//     state:nor, metadata?}`——`tool` = 工具名（本 bundle 工具注册表 metadata.name
//     实证："Write"/"Edit"/"Bash"；无 "Shell"/"MultiEdit"，规则按归一化超集取），
//     `callId` = 运行时工具调用 id。ZCode 3.18 起线上字段就是这套拼写；3.17 线上是
//     id / messageID / callID。
//   - state 联合 `nor = discriminatedUnion("status", …)`（全部 .strict()）：
//       `{status:"pending",   input, raw}` |
//       `{status:"running",   input, title?, metadata?, startedAt}` |
//       `{status:"completed", input, output:string, title, metadata, startedAt, completedAt}` |
//       `{status:"error",     input, error:string, metadata?, startedAt, completedAt}`
//     ——工具输入在 **state.input**（record(string, unknown)），不在 part 顶层。
//   - 工具输入键（bundle runtimeInputSchema 实证）：Write=`{file_path("must be
//     absolute, not relative"), content}`；Edit=`{file_path, old_string, new_string,
//     replace_all?}`；Bash=`{command, timeout?, description?, run_in_background?,
//     dangerouslyDisableSandbox?}`。file_path 是绝对路径形状 → fileWrittenEvent
//     **原样透传**（控制面 containment 求值用词法+realpath，kimi-web 同款）。
//
// 投影规则——tool 帧证据投影（证据事件先于终态判定）
// TD-199（2026-10-02，双席会审后重设）：证据投影改【part 投影台账】驱动的增量
// 投影——轮询每拍扫【本轮全区间】[baselineParts, parts.length)，每 part 双状态
// {identitySent, resultSent}，首见发主事件、首见终态发 tool_result，各恰一次。
// 为什么不能"只看新增切片"：同一 tool part 会 pending/running→completed/error
// **原位更新且 parts.length 不变**——纯切片会永久漏发 tool_result（比双发更糟的
// 证据缺失）。台账键 = part id（B′ 根修 2026-10-10：探针实证 id 跨快照稳定——
// 原注释"partId 稳定性未 live 证实"的阻塞项已解除；callId 仍作事件内
// toolCallId，缺席时回落工具名）。身份键下头部插入天然免疫：旧轮 part 因宿主
// 消息在基线 id 集内而不进扫描面。扫描成本 O(本轮 parts)，每拍可忽略。
function zcodeToolCallKey(part, tool) {
  return typeof part?.callId === "string" && part.callId.length > 0
    ? part.callId
    : tool;
}

// 主事件（identity）：bash/shell 类且有 input.command → commandEvent（无退出码
// 字段，exitCode 恒省绝不虚构）；write/edit/multiedit 类 → fileWrittenEvent
// **只在 status==="completed" 且 path 在场**（RunEvent 契约：file_written = 已
// 确认成功的写入——pending/running 的写意图不冒充成功；此前由"终态才投影"隐式
// 保证，增量时序下显式化）；其余 → toolUseEvent(tool, input)。
// TD-361：file_written 报完成帧自己的路径（zcodeWritePart(part)，原样不改写）；写类 part 在
// pending/running 帧见过意图（entry.intent）时，file_written 另带意图的 toolCallId 收口它。
// 意图时刻的输入可能不完整或与完成时不同，所以不替换成记下的路径；放不放宽由控制面按
// "意图路径与 file_written 路径逐字节相同"判定，backend 不比较路径。
function zcodeToolIdentityEvents(part, entry) {
  const tool = String(part?.tool ?? "unknown");
  const toolKey = tool.toLowerCase();
  const state = part?.state;
  const input = state?.input ?? {};
  const callId = zcodeToolCallKey(part, tool);
  if (toolKey === "bash" || toolKey === "shell") {
    // 输入晚来（2026-10-02 验证会审发现）：首拍无 input.command 的空壳不投
    // tool_use 占位、不锁 identitySent——同一 part 后续补齐 command 时补发
    // commandEvent；从不补齐则零主事件（无命令事实不虚构，tool_result 照发）。
    if (typeof input.command === "string") {
      return [commandEvent(input.command, undefined, { toolCallId: callId })];
    }
    return [];
  }
  if (isFileWriteToolKey(toolKey)) {
    if (state?.status !== "completed") return [];
    const filePath = zcodeWritePath(part);
    if (filePath === null) return [];
    return [entry?.intent
      ? fileWrittenEvent(filePath, { toolCallId: entry.intent.toolCallId })
      : fileWrittenEvent(filePath)];
  }
  return [toolUseEvent(tool, input)];
}

function zcodeWritePath(part) {
  const input = part?.state?.input ?? {};
  const filePath = input.filePath ?? input.file_path ?? input.path;
  return typeof filePath === "string" ? filePath : null;
}

// ===== TD-361：写意图（write_intent）=====
// 控制面的隔离门在"意图时刻"判界内，文件写了又删之后的 file_written 凭同一 toolCallId、同一
// 原文路径放行（runManager 的 TD-372）。意图只从完成之前的帧发（pending/running 且路径在场）：
// 绝不在 completed 那一刻补发——那等于按分类时刻的磁盘放宽；首见即终态的写入照旧只发无
// toolCallId 的 file_written。toolCallId = part.callId（缺席/空白/unknown 不发——控制面对无法
// 关联的意图一律判失败）；同一 id 只发一次；未收口意图到 128 条不再发新意图（控制面上限 256）。
// 收口：completed 的 file_written（报完成帧自己的路径、带同 id），或 error 状态的 tool_result
// （tool = callId，isError）；completed 帧没有路径时不发 file_written，立即补一条 isError 的
// tool_result；收口轮次结束时仍停在 pending/running 的，在 done(completed) 之前补一条 isError
// 的 tool_result（不冒充写成功）。台账条目 entry.intent = { toolCallId, path, closed }；
// path 只是发意图时的路径（意图事件用），确认不用它。
const MAX_OPEN_WRITE_INTENTS = 128;
const STALE_WRITE_INTENT_TEXT = "write did not complete before the turn finished";
const NO_PATH_WRITE_INTENT_TEXT = "write completed without a reported path";

function isStableToolCallId(value) {
  return typeof value === "string" && value.trim().length > 0 && value !== "unknown";
}

// 台账里已发过的意图 id（含已收口：同 id 不再发）与未收口个数。
function scanWriteIntents(ledger) {
  const state = { used: new Set(), open: 0 };
  for (const entry of ledger.values()) {
    if (!entry.intent) continue;
    state.used.add(entry.intent.toolCallId);
    if (!entry.intent.closed) state.open += 1;
  }
  return state;
}

function zcodeWriteIntentEvent(part, intents) {
  if (!isFileWriteToolKey(String(part?.tool ?? "").toLowerCase())) return null;
  const status = part?.state?.status;
  if (status !== "pending" && status !== "running") return null;
  const toolCallId = part?.callId;
  if (!isStableToolCallId(toolCallId) || intents.used.has(toolCallId) || intents.open >= MAX_OPEN_WRITE_INTENTS) {
    return null;
  }
  const path = zcodeWritePath(part);
  // 空串/纯空白路径当作没有路径：控制面把它判 lexical_outside，会在工具的错误结果收口之前
  // 直接让 run 失败。file_written 的行为不动。
  return path === null || path.trim().length === 0
    ? null
    : writeIntentEvent(path, toolCallId, WRITE_INTENT_CORRELATION_STATUS.TRACKED);
}

// 收口判据与控制面同形：同 id 的 file_written，或 tool=id 的 isError tool_result。
function settleWriteIntent(entry, intents, emitted) {
  const intent = entry.intent;
  if (!intent || intent.closed) return;
  const settled = emitted.some((ev) => (ev.kind === "file_written" && ev.toolCallId === intent.toolCallId)
    || (ev.kind === "tool_result" && ev.isError === true && ev.tool === intent.toolCallId));
  if (settled) {
    intent.closed = true;
    intents.open -= 1;
  }
}

// 轮次收口时仍未收口的意图（写 part 停在 pending/running，或 callId 在帧间变了）。
function closeStaleWriteIntents(ledger) {
  const events = [];
  for (const entry of ledger.values()) {
    if (!entry.intent || entry.intent.closed) continue;
    entry.intent.closed = true;
    events.push(toolResultEvent(entry.intent.toolCallId, STALE_WRITE_INTENT_TEXT, true));
  }
  return events;
}

// 终态结果：status ∈ {completed, error} 恰一次——output/error 按 state 臂取，
// error → isError:true。
function zcodeToolResultEvents(part) {
  const state = part?.state;
  if (!isTerminalZcodeToolStatus(state?.status)) return [];
  const tool = String(part?.tool ?? "unknown");
  const callId = zcodeToolCallKey(part, tool);
  return [toolResultEvent(
    callId,
    state.status === "error" ? state.error : state.output,
    state.status === "error",
  )];
}

// 台账扫描：对 parts 的本轮区间逐 tool part 补投未发事件（轮询每拍与终态收口
// 复用同一台账——天然防双发且覆盖原位突变）。ledger: Map<partIndex, entry>。
// B′ 根修（2026-10-10）：投影区间从【位置区间 [baselineParts, len)】改为【本轮
// 消息（基线 id 集之外）的 parts】；台账键从 part 序号改为 part id（探针实证
// id 跨快照稳定——原注释"partId 稳定性未 live 证实"的阻塞项已由探针解除）。
// 头部插入不再错位：旧轮 part 因宿主消息在基线 id 集内而不进扫描面。缺 id 的
// tool part 保守跳过（证据缺失好过错位归属）；callId 仍作事件内 toolCallId。
function projectTurnToolEvents(newMsgs, ledger) {
  const events = [];
  const intents = scanWriteIntents(ledger);
  for (const { message } of newMsgs) {
    for (const part of Array.isArray(message?.parts) ? message.parts : []) {
      if (part?.type !== "tool") continue;
      const partKey = partIdOf(part);
      if (partKey === null) continue;
      let entry = ledger.get(partKey);
      if (!entry) {
        entry = { identitySent: false, resultSent: false, intent: null };
        ledger.set(partKey, entry);
      }
      // TD-361：完成之前的帧（pending/running）见到写路径就发一次意图。
      if (entry.intent === null) {
        const intentEvent = zcodeWriteIntentEvent(part, intents);
        if (intentEvent) {
          entry.intent = { toolCallId: intentEvent.toolCallId, path: intentEvent.path, closed: false };
          intents.used.add(intentEvent.toolCallId);
          intents.open += 1;
          events.push(intentEvent);
        }
      }
      if (!entry.identitySent) {
        const identity = zcodeToolIdentityEvents(part, entry);
        if (identity.length > 0) {
          events.push(...identity);
          entry.identitySent = true;
          settleWriteIntent(entry, intents, identity);
        } else if (isTerminalZcodeToolStatus(part?.state?.status)) {
          // 终态仍无主事件（如 write 缺 path / 未 completed）——不会再有，标记收口
          // 免重复求值（pending write 的空主事件保持未标记，completed 时补发）。
          entry.identitySent = true;
          // TD-361：发过意图的 write 在 completed 帧里没有路径——不虚构 file_written，
          // 用 isError 的 tool_result 收口（error 状态由随后的错误 tool_result 收口）。
          if (part.state.status === "completed" && entry.intent && !entry.intent.closed) {
            const closer = [toolResultEvent(entry.intent.toolCallId, NO_PATH_WRITE_INTENT_TEXT, true)];
            events.push(...closer);
            settleWriteIntent(entry, intents, closer);
          }
        }
      }
      if (!entry.resultSent) {
        const result = zcodeToolResultEvents(part);
        if (result.length > 0) {
          events.push(...result);
          entry.resultSent = true;
          settleWriteIntent(entry, intents, result);
        }
      }
    }
  }
  return events;
}

// tool part state.status 的终态闭集（bundle schema nor 核证：闭集 =
// pending|running|completed|error，其中 completed|error 为终态、pending|running
// 非终态）。终态词闭集按上游协议各自对齐（completed|error|failed）
// 不同集：zcode 的闭集是 schema literal，没有 "failed"——不掺入他席词表。
function isTerminalZcodeToolStatus(status) {
  return status === "completed" || status === "error";
}

// isFileWriteTool 同款谓词（各后端各自一份
// 语义，kimiWeb.js isFileWriteToolKey 同款，注释互指）。
function isFileWriteToolKey(toolKey) {
  return toolKey === "write" || toolKey === "edit" || toolKey === "multiedit";
}

// workspaceKey：上游未文档化其语义（live 探针用常量 "wao-probe" 通过）。取每
// agent 稳定键（canonical id 字母表内）——绝不掺 cwd/runId（跨 run 漂移会破坏键
// 的稳定性假定；防御性归一防直调形状）。
function workspaceKeyOf(agent) {
  const id = typeof agent?.id === "string" && agent.id.length > 0 ? agent.id : "agent";
  return "wao-" + id.replace(/[^A-Za-z0-9._-]/g, "_");
}

// binary 必填（指向桌面捆绑 zcode.cjs；绝对路径形状归 registry 校验，这里只挡空值）。
function requireZcodeBinary(agent) {
  const binary = agent?.binary;
  if (typeof binary !== "string" || binary.trim().length === 0) {
    throw new Error(
      "zcode backend requires agent.binary (a path to the desktop-bundled zcode.cjs — "
      + "the install path drifts across desktop updates, so it must come from the registry)",
    );
  }
  return binary;
}

function bounded(value) {
  return String(value ?? "missing").slice(0, BOUNDED_TEXT_LIMIT);
}

function trimTail(value) {
  const text = String(value);
  return text.length <= STDERR_TAIL_LIMIT ? text : text.slice(-STDERR_TAIL_LIMIT);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 默认进程树击杀：Windows 上是 taskkill /pid /T /F（ProcessBackend/
// deepSeekAcp 同款），其它系统见 platform/processTree.js。**诚实边界（第三轮
// auditor #4②）：这里只是"启动"树杀——
// 不等待 taskkill 退出、不检查其退出码，启动 ≠ 树杀成功**（taskkill 自身失败、
// 竞态窗口内进程逃逸均不核实；跟随 processBackend 惯例——同步抛错才回落
// child.kill，异步失败无人观察，残余由 OS 级兜底层（Job Object kill-on-close）
// 承担，非本函数承诺）。killFn 注入缝让测试确定性观察"树杀被启动"。
function defaultTreeKill(child) {
  startKillProcessTree(child.pid);
}

export class ZcodeBackend {
  /** 本机值探测（shared 层经 factory 调用；不按后端名分支）。 */
  probeMachineWiring(input = {}) {
    return probeZcodeMachineWiring(input);
  }

  // 角色合同：拼进 content 前缀恰好一次（role 在前、task 在后，分隔符
  // ZCODE_ROLE_TASK_SEPARATOR）——同 kimi-web 的 prompt 级先例。协议未
  // 证实系统级通道（session/create 未见证 system prompt 面）——prompt 级引导，
  // 非 system 级隔离（边界声明同 M11-5 TD-89）。
  supportsRoleContract = true;

  // 会话复用：会话常驻上游 storage（进程死 ≠ 会话死）。resume 轮不 session/create，
  // 先 `session/resume {sessionId}`（上游持久化恢复 + 注册进**本进程**会话表的唯一
  // 途径——依据链见文件头：zcode.cjs:15262 sessions:new Map 每进程一张、15256
  // setModel 走 requireSession、15245 查表 miss 抛 "Session is not active"、15256
  // wRn 装载注册；跳过 resume 的 setModel 必失败），成功后才 setModel→send；resume
  // 帧失败/未知形状一律 fail-closed 拒绝派发（固定错误）。前任 id 缺失/占位即派发前
  // 拒绝（绝不静默开新会话）。backendSessionId 在 spawn
  // 时刻即上游原生 sess_ id（无 proc_<pid> 占位中间态，ACP 同款形状）。
  supportsSessionReuse = true;

  // 在途纠偏：bundle 的运行时有 steer 队列（turn.steerQueued / turn.steerDrained 事件），
  // 但 app-server 协议不开放——活动轮里再发 session/send 返回 -32010 "A prompt is
  // already running for this session"（GLM-5.3-Flash 真机），协议方法表里也没有注入
  // 活动轮的方法。如实声明 false。翻转条件 = 协议出现注入活动轮的方法且有 live 证据。
  supportsInFlightCorrection = false;

  // fresh 派发 = 新会话 + 原 prompt 重放；跨 run 上下文续接走会话复用 lane。
  replayByRespawn = true;

  // token 计量：本轮 step-finish 逐步求和（metricsEventFromSteps）。
  reportsTokenUsage = true;
  usageScope = "run";
  // 没写 usageScope 的旧转录记的是 session/usage 的会话累计。
  legacyUsageScope = "session";
  inputIncludesCacheRead = false;
  // 逐请求速度遥测已接（第 332 批：model-request-metrics 通知 → model_request 事件，
  // outputTokens 原样透传）；但该值是否已含思考仍无真实样张可判（它与
  // step-finish.tokens.output 相等这一事实不回答此问）——保持 "unknown"（不猜）。
  outputIncludesReasoning = "unknown";

  // 命令退出码：live 闭集（text|step-finish）无退出码；bundle 核证的 tool part
  // state schema（nor：pending|running|completed|error）也无退出码字段——无已证实
  // 退出码通道，不产出该证据（翻转条件 = 实测到携带退出码的 part 形状并接线）。
  reportsCommandExitCode = false;

  // 决定 0086：显式声明无 OS 写沙箱（本类不继承 ProcessBackend 基类的默认
  // false）——无沙箱参数面，越界写拦截按 0084（上报侦测，非阻止）。
  enforcesWriteSandbox = false;

  // 额度读取（契约见 factory 的 quotaReaderFor）：只有智谱的模型有来源。key 取 ZHIPU_API_KEY，
  // 假定与 zcode 登录是同一账号——zcode 自己的登录在它的私有配置里，不读。
  quotaSource = QUOTA_SOURCE;

  // 看板的订阅品牌（闭集在 application/quotaBoard.js）。
  brandOf(agent) {
    return agent?.model?.id?.startsWith("bigmodel-api/") ? quotaBrandOfSource("bigmodel.cn") : null;
  }

  async quotaContext(agent, opts = {}) {
    return agent.model?.id?.startsWith("bigmodel-api/")
      ? httpQuotaContext(agent, "bigmodel.cn", "ZHIPU_API_KEY", opts) : null;
  }

  async readQuota(_agent, opts) {
    return readHttpQuota(opts);
  }

  constructor({
    spawnFn = spawn, killFn = null, waoCliPath = null, platform, processProbe = null,
    deliverableProbe = null, processJobAttach = null, runProcessProbe = null,
    requestTimeoutMs = null,
  } = {}) {
    // 可注入 spawn（测试检查 child env/argv 而不启动真实进程——M11-7 同款缝）。
    this._spawnFn = spawnFn;
    // 可注入击杀（测试确定性观察"进程树兜底"被触发；缺省 taskkill 树杀，生产行为
    // 与 ProcessBackend 逐字同款）。
    this._killFn = killFn ?? defaultTreeKill;
    // WAO CLI 路径（注入 worker env，让 worker 能调 wao 命令记录状态）。
    this.waoCliPath = waoCliPath;
    // platform 注入缝（测试用）：compileInvocation 的 win32 包裹行为可在任意宿主
    // 上确定性钉住（deepSeekAcp 同款）。
    this._platform = platform ?? process.platform;
    // 停滞门取证（决定 0067，合同见 processActivity.js）：
    //   processProbe(pid) → 该进程后代的快照；不适用返回 null，瞬时失败抛错。
    //   deliverableProbe(cwd) → 工作树变化指纹；不适用返回 null。
    // 缺省只在真实 spawn 下接真实读数——注入了 spawnFn 的测试里 child 是假的，
    // 其 pid 与 cwd 不指向任何真实进程树/工作树，缺省即"不适用"；要测这两项
    // 证词的用例显式注入。
    this._processProbe = processProbe
      ?? (spawnFn === spawn
        ? (pid) => snapshotDescendants(pid, { platform: this._platform })
        : async () => null);
    this._deliverableProbe = deliverableProbe
      ?? (spawnFn === spawn ? (cwd) => fingerprintWorkingTree(cwd) : async () => null);
    // 作业证词（决定 0121，只观测、不击杀——合同见 processJob.js）：
    //   processJobAttach(pid) → 一次性挂接；null=不适用，{ok,name}|{ok,code,win32}。
    //   runProcessProbe(pid, jobName) → 进程表+作业读数合并快照；null=不适用，
    //   瞬时失败抛错（与 processProbe 同规矩；注入了 spawnFn 的测试缺省"不适用"）。
    this._processJobAttach = processJobAttach
      ?? (spawnFn === spawn
        ? (pid) => attachProcessJob(pid, { platform: this._platform })
        : async () => null);
    this._runProcessProbe = runProcessProbe
      ?? (spawnFn === spawn
        ? (pid, jobName) => snapshotRunProcesses(pid, { jobName, platform: this._platform })
        : async () => null);
    // 请求级缺省超时（测试接缝）：wire request 的缺省值。轮询请求显式传 0
    // （不设超时，决定 0117），create 60s / stop 5s 不受它影响。
    this._requestTimeoutMs = requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  /**
   * 与 spawn argv 同源的 node 入口前缀（`node <zcode.cjs>`），供 preflight 与
   * runtimeIdentity 版本探测消费（ProcessBackend 家族契约）。zcode.cjs 是 node
   * 脚本——直发该路径在 Windows 上不可执行，探测必须经 node 入口。不合并
   * prependArgs：zcode 的 validateAgentPolicy 拒绝该配置，spawn argv 亦无此前缀。
   */
  async resolveInvocationPrefix(agent) {
    return { binary: process.execPath, args: [requireZcodeBinary(agent)] };
  }

  /**
   * M11-9 派发前策略门（RunManager 在 transcript/worktree/spawn 之前调用；spawn
   * 首行再次调用做权威防线）。zcode 能表达：model.id（上游原生 ref
   * `<providerId>/<modelId>` 拆分后经 session/setModel 下发）与 reasoning.effort
   * （直传 options.reasoningLevel——值闭集由上游 zod 校验，报错如实透传固定
   * 形状；不发明映射）。不能表达（配了即拒）：contextWindow、
   * model.providerID/variant（路由在 ref 里）、agent.args/prependArgs
   * （app-server 协议模式无实证旗标——拒绝而非静默丢弃）。
   */
  validateAgentPolicy(agent) {
    const ref = splitZcodeModelRef(agent?.model?.id);
    if (ref === null) {
      throw new Error(
        "zcode backend requires model.id in the upstream native ref shape "
        + "<providerId>/<modelId> (exactly one slash, both segments non-empty; "
        + "live-verified example: bigmodel-api/GLM-5.3) — a bare model id cannot be "
        + "routed by session/setModel",
      );
    }
    if (agent?.model?.contextWindow !== undefined && agent?.model?.contextWindow !== null) {
      throw new Error(
        "zcode backend cannot express model.contextWindow (no verified session/create|setModel channel for it)",
      );
    }
    if (agent?.model?.providerID !== undefined || agent?.model?.variant !== undefined) {
      throw new Error(
        "zcode backend cannot express model.providerID/model.variant "
        + "(model routing is the <providerId>/<modelId> ref inside model.id — rejected instead of silently dropping routing fields)",
      );
    }
    if (agent?.reasoning !== undefined && agent?.reasoning !== null
      && (typeof agent.reasoning.effort !== "string" || agent.reasoning.effort.length === 0)) {
      throw new Error(
        "zcode backend requires reasoning.effort to be a non-empty string when a reasoning block is present (it is passed through as setModel options.reasoningLevel)",
      );
    }
    if (Array.isArray(agent?.args) && agent.args.length > 0) {
      throw new Error(
        "zcode backend does not accept agent.args (app-server protocol mode has no evidence-backed CLI flags — refusing instead of silently dropping them)",
      );
    }
    if (Array.isArray(agent?.prependArgs) && agent.prependArgs.length > 0) {
      throw new Error(
        "zcode backend does not accept agent.prependArgs (the invocation is fixed: node <binary> app-server)",
      );
    }
  }

  /**
   * TD188 同款 backend-owned 纯可用性判定：占位进程号（proc_<pid>）是
   * ProcessBackend 家族的本地子进程身份，绝不是 zcode 会话 id。zcode 的
   * session.created.backendSessionId 即上游自产 sess_ id（spawn 时刻已知），占位
   * 形状只会来自跨 backend 误读——一律 fail-closed 拒绝。
   */
  canResumeWithRecoveredSessionId(sessionId) {
    return typeof sessionId === "string" && sessionId.length > 0
      && !isProcessPlaceholderSessionId(sessionId);
  }

  /**
   * M12-14 Package 1：零副作用 argv 预算预检（transcript/worktree/spawn 之前）。
   * zcode 的 argv 固定且短（node <zcode.cjs> app-server——prompt 走协议通道不进
   * argv），预算面天然安全；本方法同时承担 resume 轮 fail-closed 拒绝点（与
   * spawn 内的拒绝互为双拒绝点）与 cwd 存在性早拒绝的 keyed 声明（进程式家族，
   * backendCapabilityMatrix 分区守卫钉住）。
   */
  async preflightInvocation(agent, task = {}) {
    this.validateAgentPolicy(agent);
    // binary 必填的早期拒绝（错误顺序保持：先于 resume 预检）；argv 前缀统一由
    // resolveInvocationPrefix 构造（单一定义）。
    requireZcodeBinary(agent);
    if (task?.sessionReuse?.turn === "resume") {
      const priorSessionId = task.priorProviderSessionId;
      if (typeof priorSessionId !== "string" || priorSessionId.length === 0
        || isProcessPlaceholderSessionId(priorSessionId)) {
        throw new Error(
          "zcode sessionReuse resume turn requires the prior provider session id "
          + "(a runtime-advertised native id — session.created.backendSessionId of the "
          + "prior run; a proc_<pid> process placeholder is not a zcode session id) "
          + "— refusing instead of silently starting a fresh zcode conversation",
        );
      }
    }
    // 单一前缀定义（resolveInvocationPrefix）：preflight/spawn/版本探测三处同源
    // 消费，防第三份 process.execPath 副本漂移（auditor 咨询 2026-10-02）。
    const prefix = await this.resolveInvocationPrefix(agent);
    return compileInvocation({
      binary: prefix.binary,
      builtArgs: [...prefix.args, "app-server"],
      platform: this._platform,
    });
  }

  async spawn(agent, task) {
    // 权威策略门（RunManager 已在零副作用位置调过一次——defense-in-depth）。
    this.validateAgentPolicy(agent);
    // binary 必填的早期拒绝（错误顺序保持）；argv 前缀统一由
    // resolveInvocationPrefix 构造（单一定义）。
    requireZcodeBinary(agent);
    // resume 轮 fail-closed 预检（纯 task 形状检查——**先于进程创建**；与
    // preflightInvocation 互为双拒绝点）。关联面：spawn 权威（runManager）经
    // transcript SSOT 绑定读取器取回前任 session.created.backendSessionId，以
    // in-process task 字段送达（绝不进 argv）。缺失/空/占位（proc_<pid>）一律
    // 拒绝——绝不静默开新会话。
    let resumeSessionId = null;
    if (task?.sessionReuse?.turn === "resume") {
      const priorSessionId = task.priorProviderSessionId;
      if (typeof priorSessionId !== "string" || priorSessionId.length === 0
        || isProcessPlaceholderSessionId(priorSessionId)) {
        throw new Error(
          "zcode sessionReuse resume turn requires the prior provider session id "
          + "(a runtime-advertised native id — session.created.backendSessionId of the "
          + "prior run; a proc_<pid> process placeholder is not a zcode session id) "
          + "— refusing instead of silently starting a fresh zcode conversation",
        );
      }
      resumeSessionId = priorSessionId;
    }
    const agentEnv = agent.env ?? {};
    const forbiddenAgentEnv = Object.keys(agentEnv).find(isSecretEnvName);
    if (forbiddenAgentEnv) {
      throw new Error(`secret-like agent.env key is not allowed: ${forbiddenAgentEnv}`);
    }
    const resolvedCredentials = task.resolvedCredentials ?? {};
    const inheritedNames = inheritedEnvNames(agent);
    const childEnv = buildChildEnv(inheritedNames, agentEnv, {
      ...(this.waoCliPath ? { WAO_CLI: this.waoCliPath } : {}),
      WAO_TARGET_CWD: agent.cwd,
      // 0047 L1：worker 血统标记（同 processBackend——补席审计缺口）。
      WAO_IN_WORKER: "1",
    }, resolvedCredentials);
    const redactor = createSecretRedactor(
      { ...process.env, ...resolvedCredentials },
      inheritedNames,
    );

    // argv = node <zcode.cjs> app-server：zcode.cjs 是 node 脚本，Windows 下直接
    // spawn 无 shebang 关联——必须经 node 入口跑（codex.js 绕 .cmd 直跑 js 入口
    // 的同款纪律；live 探针同形状）。前缀与 preflight/版本探测同源
    // （resolveInvocationPrefix 单一定义）。
    const prefix = await this.resolveInvocationPrefix(agent);
    const compiled = compileInvocation({
      binary: prefix.binary,
      builtArgs: [...prefix.args, "app-server"],
      platform: this._platform,
    });
    const child = this._spawnFn(compiled.binary, compiled.args, {
      cwd: agent.cwd,
      env: childEnv,
      // 双向行协议：stdin 承载请求 + server→client 请求的应答。
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: compiled.windowsVerbatimArguments,
    });
    const spawned = new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });

    // 子进程先退出后，后续 stdin 写的回调收到 EPIPE 的同时，管道还会发出 'error'
    // 事件——没有监听就是未捕获异常，整个 runner 无声退出（2026-11-07 现场：zcode
    // app-server 退出后约 0.3 s 后台 runner 也死，转录停在 running，EPIPE 先于
    // close 到达）。写失败本身已由 writeLine 的回调拒掉在途请求（轮询循环按"请求
    // 被拒"收口 failed），这个监听只负责让本进程不崩，不另造失败路径（processBackend
    // promptOnStdin 分支同款）。
    child.stdin?.on("error", () => {});

    // ===== wire plumbing（行分隔 JSON，无 jsonrpc 字段）=====
    const pending = new Map();
    let nextRequestId = 1;
    let closedFact = null;
    const closedWaiters = [];
    let fatalError = null;
    let stderrTail = "";

    const wakeWaiters = () => {
      for (const waiter of closedWaiters.splice(0)) waiter();
    };
    const transportClosedError = () => new Error(
      "zcode app-server transport closed (exit code: "
      + (closedFact?.code === null || closedFact?.code === undefined ? "null" : closedFact.code)
      + (closedFact?.signal ? `, signal: ${closedFact.signal}` : "")
      + (stderrTail ? `; stderr: ${stderrTail}` : "")
      + ")",
    );
    const markClosed = (code, signal) => {
      if (closedFact) return;
      closedFact = { code, signal };
      const error = transportClosedError();
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
      wakeWaiters();
    };
    // 协议级致命错误（如 stdout 非 JSON 行）：拒掉全部在途请求并唤醒等待者——
    // fail-closed，绝不静默吞协议破裂。
    const failWire = (reason) => {
      if (fatalError) return;
      fatalError = new Error(reason);
      for (const waiter of pending.values()) waiter.reject(fatalError);
      pending.clear();
      wakeWaiters();
    };

    const writeLine = (obj) => new Promise((resolve, reject) => {
      child.stdin.write(JSON.stringify(obj) + "\n", (error) => (error ? reject(error) : resolve()));
    });

    const request = (method, params, timeoutMs = this._requestTimeoutMs) => new Promise((resolve, reject) => {
      if (fatalError) { reject(fatalError); return; }
      if (closedFact) { reject(transportClosedError()); return; }
      const id = nextRequestId++;
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`zcode ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      pending.set(id, {
        method,
        resolve: (value) => {
          if (timer) clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          if (timer) clearTimeout(timer);
          reject(error);
        },
      });
      // 信封纪律：{id, method, params}——绝不带 jsonrpc 字段（上游 zod 拒收）。
      writeLine({ id, method, params: params ?? {} }).catch((error) => {
        const waiter = pending.get(id);
        pending.delete(id);
        waiter?.reject(error);
      });
    });

    // server→client 请求应答器（第三轮 auditor #5）。上游对 client 应答做逐方法
    // zod 校验（zcode.cjs:15262 resolveClientRequest → resultSchema.parse），空对象
    // 对带必填字段的方法 = 校验失败——必须按方法返回 schema 接受的**显式拒绝**。
    // 原则：无交互 client，**绝不自动授权**；逐方法应答形状的依据（zcode.cjs:72）：
    //   - session/requestRuntimePreferences → pGt：nativeSearchEnhancementsEnabled
    //     (boolean) 必填、其余字段有缺省——不应答则 session/create 15s 超时（live
    //     实测）。这是偏好应答而非拒绝，但同样是"必填字段在场"的形状。
    //   - interaction/requestUserInput → CYe：action ∈ {accept,decline,cancel}
    //     必填（content/reason 可选）——应 {action:"decline"}（无输入可用）。
    //   - interaction/requestPermission → JL：decision ∈ {allow,deny,escalate,
    //     modify} 必填（reason 可选）——应 {decision:"deny"}（绝不自动授权）。
    //   - interaction/requestProviderRuntimeHeaders → DGt 判别联合 headersApplied
    //     臂——应 {headersApplied:false}（errorMessage 可选）。
    //   - interaction/requestOfficialMcpAuthHeaders → OGt 判别联合 ok 臂——
    //     {ok:false} 且 reason **必填** ∈ PHt 枚举（zcode.cjs:72 Air/PHt：
    //     official_auth_unavailable | official_auth_plan_required |
    //     official_mcp_origin_untrusted）——应 {ok:false,reason:
    //     "official_auth_unavailable"}（裸 {ok:false} 过不了校验）。
    //   - 其余未知方法：应**显式错误帧** -32601（协议合法的 client 拒绝形状——
    //     服务端 requestClient 随之 reject，有界；绝不猜未知方法的 result schema）。
    const answerServerRequest = (frame) => {
      let response = null;
      switch (frame.method) {
        case "session/requestRuntimePreferences":
          response = { id: frame.id, result: { nativeSearchEnhancementsEnabled: false } };
          break;
        case "interaction/requestUserInput":
          response = { id: frame.id, result: { action: "decline", reason: "WAO zcode backend runs headless — no interactive user input available" } };
          break;
        case "interaction/requestPermission":
          response = { id: frame.id, result: { decision: "deny", reason: "WAO zcode backend runs headless — tool permission is never auto-approved" } };
          break;
        case "interaction/requestProviderRuntimeHeaders":
          response = { id: frame.id, result: { headersApplied: false, errorMessage: "WAO zcode backend supplies no provider runtime headers" } };
          break;
        case "interaction/requestOfficialMcpAuthHeaders":
          response = { id: frame.id, result: { ok: false, reason: "official_auth_unavailable" } };
          break;
        default:
          response = {
            id: frame.id,
            error: {
              code: -32601,
              message: `zcode backend (headless) does not support server request ${frame.method}`,
            },
          };
          break;
      }
      writeLine(response).catch(() => { /* best-effort 应答：传输已关，服务端等待由其超时收口 */ });
    };

    const streamChunkCounts = new Map();
    // 本轮主轮请求链（第四种生命体征的读数面）：handleFrame 写入（通知到达即
    // 记），_streamEvents 读取（续命窗 + 收口摘要）。
    const upstreamRequests = createUpstreamRequestTracker();
    // 模型请求速度遥测（model_request 事件源）：handleFrame 填充，_streamEvents
    // 每拍开头与终局包装器排空（合同见 createZcodeModelRequestMetrics 注释）。
    const requestMetrics = createZcodeModelRequestMetrics(upstreamRequests);
    const handleFrame = (frame) => {
      if (frame && typeof frame === "object" && typeof frame.method === "string") {
        if (Object.prototype.hasOwnProperty.call(frame, "id")) {
          answerServerRequest(frame);
          return;
        }
        // 通知（无 id）：认三类遥测——流分片（按会话计数，供停滞门取活性证词）、
        // 本轮主轮请求状态（upstreamRequests——采纳条件与诚实边界见其工厂
        // 注释）与逐请求速度（requestMetrics）；startup/storageState 等其余通知
        // 一律忽略。
        const p = frame.params;
        if (frame.method === STREAM_TELEMETRY_METHOD && p && typeof p === "object") {
          if (p.kind === STREAM_CHUNK_KIND
            && typeof p.sessionId === "string" && Number.isFinite(p.chunkLength) && p.chunkLength > 0) {
            streamChunkCounts.set(p.sessionId, (streamChunkCounts.get(p.sessionId) ?? 0) + 1);
          }
          upstreamRequests.handleNotification(p);
        } else if (frame.method === MODEL_REQUEST_METRICS_METHOD && p && typeof p === "object") {
          requestMetrics.observe(sessionId, p);
        }
        return;
      }
      if (frame && typeof frame === "object" && Object.prototype.hasOwnProperty.call(frame, "id")) {
        const waiter = pending.get(frame.id);
        if (!waiter) return;
        pending.delete(frame.id);
        if (frame.error) {
          // 上游 zod 教学错误如实透传（固定形状 + 有界文本——code/data.name/message）。
          const name = frame.error?.data?.name;
          waiter.reject(new Error(
            `zcode ${waiter.method} failed (code ${String(frame.error.code ?? "unknown")}`
            + (typeof name === "string" && name.length > 0 ? `, ${bounded(name)}` : "")
            + `): ${bounded(frame.error.message)}`,
          ));
        } else {
          waiter.resolve(frame.result);
        }
        return;
      }
      // 合法 JSON 但非帧形状：忽略。
    };

    const lines = readline.createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (!line.trim()) return;
      let frame = null;
      try { frame = JSON.parse(line); } catch { frame = null; }
      if (frame === null || typeof frame !== "object") {
        failWire(
          "zcode app-server emitted a non-JSON stdout line (protocol breakage — refusing to guess)",
        );
        return;
      }
      handleFrame(frame);
    });
    child.stderr.on("data", (chunk) => {
      // stderr 不进事件流；留脱敏尾部供传输关闭诊断（TD-77B 同款）。
      stderrTail = trimTail(stderrTail + redactor.redactString(chunk.toString("utf8")));
    });
    child.on("close", (code, signal) => markClosed(code, signal));

    const wire = {
      request,
      isClosed: () => closedFact !== null,
      // 该会话迄今收到的流分片通知数（单调增；未见过 = 0）。
      streamChunkCount: (id) => streamChunkCounts.get(id) ?? 0,
      fatal: () => fatalError,
      closedError: transportClosedError,
      // 进程死亡即时唤醒轮询等待（否则最长相邻两拍的死区）。返回 { promise,
      // cancel }：每次等待用完必须 cancel，把登记的唤醒函数从 closedWaiters 摘掉。
      // 摘不掉的话，每拍留下一个永不兑现的 promise，它挂着的 race 反应链连同那
      // 一拍的 session/messages 快照一直留在内存里（第 83 批实测：大会话每拍一份
      // 快照，runner 7–33 分钟撑满 Node 堆上限、无声退出）。
      waitClosed: () => {
        let wake = null;
        const promise = new Promise((resolve) => {
          if (closedFact || fatalError) { resolve(); return; }
          wake = resolve;
          closedWaiters.push(resolve);
        });
        return {
          promise,
          cancel: () => {
            if (wake === null) return;
            const at = closedWaiters.indexOf(wake);
            if (at >= 0) closedWaiters.splice(at, 1);
            wake = null;
          },
        };
      },
    };

    // ===== 握手 + 提交（任何失败：杀进程 + 上抛——绝不留半握手进程）=====
    let content;
    let baselineParts;
    let baselineMessageIds;
    let sentAt;
    let terminalEmitted = false;
    let sessionId;
    // 就绪屏障处的作业名与转录说明（决定 0121）——events 流开头落一条 system 消息。
    let jobName = null;
    let jobSystemText = null;
    try {
      await spawned;
      // ===== 作业就绪屏障（决定 0121，只观测）=====
      // 真实 spawn 之后、session/resume|create **之前**挂一次性作业：此后 zcode 的
      // 一切子进程（含 MSYS env 式断链的孤儿链——npm/npx 脚本形状）创建时即继承
      // 作业成员资格，父进程中途退出不丢；停滞门据此取证（见 observeWindow）。有界
      // （attachProcessJob 缺省 15s）；**失败或超时绝不挡派发**——退回只用走树
      // （现状），照常记一条带失败码的 system 消息。不适用（非 Windows）→ 无消息。
      try {
        const attached = await this._processJobAttach(child.pid);
        if (attached !== null && attached.ok === true) {
          jobName = attached.name;
          // 如实陈述（第 94 批续修，会审结论）：WAO 不经作业主动击杀，但挂上后
          // app-server 之后起的子孙不再静默脱离 runner 的 libuv 作业，会随 runner
          // 一起结束（详见 processJob.js 文件头）。
          jobSystemText = `zcode process job attached: ${attached.name} (observation-only; processes started after attach end with the runner)`;
        } else if (attached !== null) {
          jobSystemText = `zcode process job unavailable (code ${attached.code}, win32 ${attached.win32 ?? "n/a"}) — process-tree evidence only`;
        }
      } catch {
        // attachProcessJob 的合同是"一切失败都返回 {ok:false}"；这里的兜底只挡
        // 注入实现自身的意外抛错（code 闭集内的诚实归类）。
        jobSystemText = "zcode process job unavailable (code spawn_failed, win32 n/a) — process-tree evidence only";
      }
      if (resumeSessionId !== null) {
        // resume 轮（第三轮 auditor #1）：不 session/create（绝不静默新会话），但
        // **必须先 session/resume {sessionId}**——上游会话表是每进程一张
        // （zcode.cjs:15262 sessions:new Map），resume 是持久化恢复 + 注册进本进程
        // 表的唯一途径（15256 wRn：sessionStore 读记录 miss 抛 "Session not
        // found"，读到了才 sessions.set）；跳过它直接 setModel 必撞 requireSession
        // 的 "Session is not active"（15256 QKo→15245 Xy）。超时对齐 create（同类
        // storage 装载）。resume 帧失败/未知形状 = fail-closed 拒绝派发（固定错误，
        // 绝不回落新会话、绝不带病 setModel）：期望响应 = 与 create 同源的 snapshot
        // （15256 zKo → D4 → 15251 QPn），至少有 session.sessionId 且等于前任 id。
        const resumed = await request(
          "session/resume",
          { sessionId: resumeSessionId, toolDenylist: ZCODE_TOOL_DENYLIST },
          CREATE_TIMEOUT_MS,
        );
        const resumedId = resumed?.session?.sessionId;
        if (typeof resumedId !== "string" || resumedId.length === 0 || resumedId !== resumeSessionId) {
          throw new Error(
            "zcode session/resume returned an unexpected shape (expected result.session.sessionId "
            + `=== "${bounded(resumeSessionId)}", got ${JSON.stringify(bounded(resumedId))} — refusing to guess)`,
          );
        }
        sessionId = resumedId;
      } else {
        const created = await request("session/create", {
          workspace: { workspacePath: agent.cwd, workspaceKey: workspaceKeyOf(agent) },
          toolDenylist: ZCODE_TOOL_DENYLIST,
        }, CREATE_TIMEOUT_MS);
        const createdId = created?.session?.sessionId;
        if (typeof createdId !== "string" || createdId.length === 0) {
          throw new Error("zcode session/create returned no session.sessionId (refusing to guess)");
        }
        sessionId = createdId;
      }
      // 请求链 tracker 自会话建立即武装：turn.started 可能先于 send 应答、或与
      // 应答同一数据块到达——应答后才激活会把它们全丢掉，之后的 429 等状态就进
      // 不了摘要。武装后、send 帧写完（markSent）前到达的 turn.started 只记基
      // 线，不算本轮（判据见 createUpstreamRequestTracker 采纳条件注释）。
      upstreamRequests.activate(sessionId);
      // setModel（fresh 与 resume 都发——配置的模型必须对每次派发生效，codex
      // 恒传 --model 的同款惯例；resume 轮在 session/resume 装载之后发，此时会话
      // 已注册进本进程表，requireSession 不会 miss）。effort 缺省不传 options
      // （live 事实：缺 reasoningLevel 仅部分模型报错——配置了才发，语义完整）。
      const ref = splitZcodeModelRef(agent.model.id);
      const effort = agent?.reasoning?.effort;
      await request("session/setModel", {
        sessionId,
        model: {
          providerId: ref.providerId,
          modelId: ref.modelId,
          ...(typeof effort === "string" && effort.length > 0
            ? { options: { reasoningLevel: effort } }
            : {}),
        },
      });
      // 权限模式（fresh 与 resume 都发——与 setModel 同款「每次派发生效」惯例），
      // 固定在 setModel 之后、基线快照/提交之前：session/setMode {sessionId,
      // mode:"yolo"}。依据：
      //   (1) CLI -p 默认即 yolo（zcode CLI --help："--mode <mode>  Permission mode for prompts: build, edit, plan, or yolo (default: yolo for --prompt)"）——无头 worker 与其它席位 --dangerously-skip-permissions / permission_mode:"auto" 姿态对齐；
      //   (2) app-server 的 session/create 默认 build（写需许可）——delta 认证 scorecard 实测 GLM-5.3 写文件被拦："Write tool was blocked by the WAO headless permission layer"（runs/reliability/run_20261001213724000cy1b3a），无人值守席位的写许可必须放开；
      //   (3) mode 枚举 = ["plan","build","edit","yolo","auto"]（bundle schema $j 核证；expectedRevision v1 不传，同 setModel 纪律）。
      // 失败 fail-closed（固定错误拒绝派发——权限没放开比派发失败更危险，绝不带病
      // 送 prompt；上游明细有界附注如 abort 失败腿同款）。任何拒绝形态（错误帧/
      // 超时/传输已关）走同一 catch——确认放开前 prompt 不出闸。
      try {
        await request("session/setMode", { sessionId, mode: "yolo" });
      } catch (error) {
        throw new Error(
          "zcode dispatch refused: session/setMode did not succeed ("
          + `${bounded(error?.message ?? error)}) — the app-server session/create `
          + "default is build mode and the prompt must never be dispatched without "
          + "confirmed write permission (fail-closed: an unpermitted write is worse "
          + "than a failed dispatch)",
        );
      }
      // 提交前基线快照：展平 parts 数 + 消息身份序列。本轮归属自 B′ 根修
      // （2026-10-10）起按【身份】判定：基线消息 id 有序集（前缀校验锚）+ 基线
      // id 集（本轮=集合之外的消息）。响应形状 fail-closed：缺 messages 数组即
      // 拒，绝不回落猜测。
      const baseline = await request("session/messages", { sessionId });
      if (!baseline || !Array.isArray(baseline.messages)) {
        throw new Error(
          "zcode session/messages response malformed (result.messages array is required — refusing to guess)",
        );
      }
      baselineParts = flattenParts(baseline.messages).length;
      baselineMessageIds = baseline.messages.map((m) => messageIdent(m)?.id ?? null);
      if (baselineMessageIds.some((id) => id === null)) {
        // ⑨l（会审验收项）：历史消息缺身份（info.id / info.messageId）= 身份归属不可解——resume 轮的
        // 完成/证据归属都靠它。发送之前拒绝（session/send 帧数为 0，零 token）。
        throw new Error(
          "zcode resume history lacks message identity (info.id / info.messageId) — attribution would be positional-only and exposed to non-append history mutation; refusing to dispatch (B′ guard)",
        );
      }
      // 角色合同拼前缀恰好一次（prompt 级通道——见 supportsRoleContract 注释）。
      content = task.roleContract
        ? task.roleContract + ZCODE_ROLE_TASK_SEPARATOR + task.prompt
        : task.prompt;
      // send 帧发出之前推进武装边界。不能等写完成回调（流实现里写回调可能晚于
      // 对端处理甚至应答往返），也不能等 request() 返回（PassThrough 级联下对端
      // 的应答与同块通知会在 write 调用栈内同步折返）——markSent 必须先于帧的
      // 写出，应答之前/同块到达的 turn.started 才划得进本轮（基线判据见
      // createUpstreamRequestTracker 采纳条件注释）。
      upstreamRequests.markSent();
      const sent = await request("session/send", { sessionId, content });
      if (sent?.accepted !== true) {
        throw new Error("zcode session/send did not accept the prompt (accepted !== true — refusing to guess)");
      }
      sentAt = Date.now();
    } catch (error) {
      this._kill(child);
      throw error;
    }

    // 中止面（第三轮 auditor #4，两层语义如实描述）：**(a) RunManager 侧 signal
    // 先行**——Lead/预算/外部 abort 打 AbortController，事件流的 abort 监听
    // （_streamEvents 的 onAbort）**立即杀进程树**，不经 session/stop；**(b) 本
    // handle.abort() 是第二层**：进程仍活时先试 session/stop（bundle 方法表在册、
    // 形状未经 live 验证——按 {sessionId} 发送，上游 zod 若教学不同形状会以错误
    // 回显）再杀树。**stop 仅在进程仍活时可达**：signal 已杀进程 / 传输已关 /
    // 终态已回收时 stop 无人应答，此时跳过 stop 且不抛（无可停止物——abort 的
    // 契约是"尽力中止并回收"，进程已死即已达成；_kill 对已退出进程是 no-op）。
    // 幂等（#4①）：abortPromise 共享——二次调用复用首次结果，不重发 stop、不
    // 重复杀树、首次的拒绝原样重放。诚实措辞（#4②）：killFn/taskkill 只是
    // "启动树杀"，启动 ≠ 树杀成功（退出码不核实，见 defaultTreeKill 注释）——
    // stop 失败腿的错误文案只声明"树杀已启动"。
    let abortPromise = null;
    const doAbort = async () => {
      if (terminalEmitted) {
        this._kill(child);
        return;
      }
      if (wire.isClosed()) {
        // 传输已关（进程死）：不试 stop、不抛——二次/cleanup 兜底调用在此为
        // 幂等 no-op。
        this._kill(child);
        return;
      }
      let stopError = null;
      try {
        await request("session/stop", { sessionId }, STOP_TIMEOUT_MS);
      } catch (error) {
        stopError = error;
      }
      this._kill(child);
      if (stopError) {
        throw new Error(
          `zcode abort: session/stop failed (${bounded(stopError.message)}) `
          + "— a process-tree kill was launched as the backstop (launching the kill is not a verified kill; the stop request itself did not succeed)",
        );
      }
    };

    return {
      backend: BACKEND_NAME,
      // native sess_ id 在 spawn 时刻即已知（区别于 codex 的 proc_<pid> 占位 +
      // 运行期补记两段式）——session.created.backendSessionId 直接就是 resume 轮
      // 可用的 provider 会话 id（deepSeekAcp 同款形状）。
      backendSessionId: sessionId,
      // 承载本会话的本机进程（session.created.hostPid）：会话 id 是上游原生 id、
      // 不含 pid，stop 靠这个字段找到要击杀的进程树（TD-265）。
      ...(Number.isInteger(child.pid) && child.pid > 0 ? { hostPid: child.pid } : {}),
      redact: (value) => redactor.redact(value),
      // 事件流工厂：RunManager 传 signal（abort 静默退出——终态判定不依赖它，
      // 有界性由无进展兜底 + silentTimeout/零 part 思考预算家族保证）、pollInterval/
      // silentTimeout 控制轮询、correctable run 另传 onPollTick（zcode 不支持在途
      // 纠偏，生产不传；透传保持 provider 中立签名）。外层包装在终局 done 前排空
      // 缓冲的速度遥测（withDrainedModelRequests）。
      events: (signal, opts = {}) => withDrainedModelRequests(this._streamEvents({
        wire,
        child,
        sessionId,
        cwd: agent.cwd,
        baselineParts,
        baselineMessageIds,
        sentAt,
        sentContent: content,
        upstreamRequests,
        signal,
        jobName,
        jobSystemText,
        interval: opts.pollInterval,
        silentTimeout: opts.silentTimeout,
        onPollTick: opts.onPollTick,
        // TD-197① test seam: injectable monotonic clock for the stall budget.
        stallClock: opts.stallClock,
        markTerminal: () => { terminalEmitted = true; },
        requestMetrics,
      }), requestMetrics),
      abort: () => {
        abortPromise ??= doAbort();
        return abortPromise;
      },
      isAlive: () => child.exitCode === null && child.signalCode === null,
    };
  }

  /**
   * 轮询生成器（完成/失败/兜底判定归这里；signal 仅作 abort 静默退出与进程击杀，
   * 不承担终态）。session/messages 只留一个在途、不设请求超时（决定 0117）：
   *   - 新 part 增长 = 进展（无进展计数清零）；完成 = 本轮（序号 >= baselineParts）
   *     出现 step-finish(reason stop|error) 且其后无新 part（快照最后一位）。
   *   - stop → 发射 tool part 证据（本轮 type:"tool" 帧投影——
   *     evidenceEventsFromZcodeParts，证据先行）+ user echo + assistant text
   *     （发射前非空复检——N1 教训；TD-199 2026-10-02 再裁定：台账补漏先行，空文本失败保留已发证据，仅不伪造 echo/assistant）+
   *     usage→metrics + done(completed)；error → done(failed)（固定文案——该
   *     part 未实证携带错误明细，不虚构）。
   *   - 无进展兜底（分相）：已有产出后连续 60 拍无新 part → done(failed,
   *     "turn stalled")（GLM-5.3 步间静默实测 8-14s，首轮 8 拍门曾把步间
   *     reasoning 误杀——run_20261001203009794bb6add）；零 part 阶段该门不
   *     生效——silentTimeout 在场只以它为界，缺席以 ZERO_PART_POLL_LIMIT
   *     思考预算（120 拍）有界（首 part 延迟实证 run_20261001195259045cle1ft；
   *     kimiWeb R9 F3 同族）。
   *   - 完成判据成立（stop）后先查后台活（session/read → projection.
   *     backgroundJobs，_backgroundJobsUnresolved）：本运行启动的任务还在
   *     running、或已结束但通知未到（有界宽限），就不收口继续轮询——第 280 批。
   *   - 一拍没等到应答 = 该拍无进展（不判完成、不产新证据），下一拍接着等同一
   *     个请求；收口时仍在途则三道门文案写明已等秒数。
   *   - 轮询被拒（传输关闭/进程死/致命协议错误/写 stdin 失败）→ done(failed)
   *     （stdio 无 HTTP 重试面：通信失败 = 进程死）。
   */
  async *_streamEvents({
    wire, child, sessionId, cwd, baselineParts, baselineMessageIds, sentAt, sentContent,
    upstreamRequests, signal, jobName = null, jobSystemText = null, interval, silentTimeout,
    onPollTick, markTerminal, stallClock, requestMetrics,
  }) {
    const pollInterval = Number.isFinite(interval) && interval > 0
      ? interval
      : DEFAULT_POLL_INTERVAL_MS;
    const baselineIds = Array.isArray(baselineMessageIds) ? baselineMessageIds : [];
    const baselineIdSet = new Set(baselineIds);
    let lastPartsCount = baselineParts;
    let noProgressPolls = 0;
    let anyNewPart = false;
    // TD-197①：no-progress 门的时间化（shared stallBudget 纯算法）。noProgressPolls
    // 仍保留——零 part 思考预算（ZERO_PART_POLL_LIMIT 拍）继续按拍计；轮内
    // 停滞改按"静默段时长 ≥ 自适应预算"判（单调钟，与 pollInterval 解耦；
    // stallClock 为测试注入缝，缺省 performance.now()）。
    const stallTracker = createStallTracker({
      floorMs: NO_PROGRESS_FLOOR_MS,
      ceilingMs: NO_PROGRESS_CEILING_MS,
      factor: NO_PROGRESS_FACTOR,
      ...(typeof stallClock === "function" ? { now: stallClock } : {}),
    });
    // TD-199 增量投影状态：台账（partId → 双状态）+ 已见 parts 高水位（缩短
    // 检测——计数回退仍 fail-closed；身份前缀检测另在下方，两者独立并存）。
    const toolLedger = new Map();
    let highWaterParts = baselineParts;
    // 生命体征状态：分片计数的上次读数、最近一次见到新分片的时刻（与停滞门同
    // 一只钟）、上次发 streaming 事实的时刻、自上一次进度以来的续命次数。
    const stallNow = typeof stallClock === "function" ? stallClock : () => performance.now();
    // 请求链的到达时刻与续命窗也用这只钟（通知到达即在 handleFrame 记时刻，
    // 与停滞门同一时间系）。
    upstreamRequests.adoptClock(stallNow);
    // 第 280 批后台活归属面（跨轮累计）：runToolCallIds = 本运行新消息里出现过的
    // 工具调用 id；runTaskIds = backgroundJobs 里确认属于本运行的任务 id；
    // notifiedTaskIds = 通知已到的任务；notifWaitStart = 任务已结束但通知未到的
    // 首见时刻（BACKGROUND_NOTIFICATION_GRACE_MS 有界）；backgroundChildSessions
    // = 本运行后台任务的子会话（其流分片算等待期的生命体征——主会话 idle 时主
    // 会话没有流）。
    const runToolCallIds = new Set();
    const runTaskIds = new Set();
    const notifiedTaskIds = new Set();
    const notifWaitStart = new Map();
    const backgroundChildSessions = new Set();
    // 流分片读数：主会话 + 本运行后台任务的子会话。别的会话不作证（⑥g 纪律——
    // 只放宽给已确认属于本运行任务的子会话，绝不放宽给任意会话）。
    const streamChunksOf = () => {
      let total = typeof wire.streamChunkCount === "function" ? wire.streamChunkCount(sessionId) : 0;
      for (const childSessionId of backgroundChildSessions) {
        total += typeof wire.streamChunkCount === "function" ? wire.streamChunkCount(childSessionId) : 0;
      }
      return total;
    };
    let lastStreamChunks = streamChunksOf();
    let lastStreamChunkAt = null;
    let lastStreamEmitAt = null;
    // 续命证词按「段」计：一段连续续命（流在收 / 退避窗内 / 观察窗判活）只计一
    // 次，段间断开（门未到点、取证 pending、进度落地）后下一段重新计——收口文
    // 案里的 "N earlier attestation(s)" 如此为真（按拍累计会把轮询拍数当证词数）。
    let lifeAttestations = 0;
    let inGraceEpisode = false;
    // 观察窗取证状态：基线（时刻 + 后代快照 + 工作树指纹）、进程快照连续失败
    // 数、已取到但尚未执行的收口事实。
    let windowBaseline = null;
    let probeFailures = 0;
    let closeEvidence = null;
    // 在途轮询（决定 0117）：session/messages 只留一个在途（timeoutMs 0 = 不设
    // 请求超时）。发出时只包一次结果——race 复用同一个包装，不每拍在同一个
    // promise 上新挂 .then；发出时刻与停滞门同一只钟。没等到应答的拍按无进展
    // 计，下一拍接着等同一个请求。
    let pollInFlight = null; // { result: Promise<{answered,value}|{answered,error}> , sentAt }
    // 流分片读数推进（应答拍与未应答拍共用）：计数前进时刷新分片时刻，按节流窗
    // 决定是否发射零载荷 streaming 事实。
    const noteStreamActivity = function* () {
      const streamChunks = streamChunksOf();
      if (streamChunks <= lastStreamChunks) return;
      lastStreamChunks = streamChunks;
      lastStreamChunkAt = stallNow();
      // 让 Lead 看得见：流在收即节流发射一条零载荷的 streaming 事实。
      if (lastStreamEmitAt === null
        || lastStreamChunkAt - lastStreamEmitAt >= STREAM_ACTIVITY_EMIT_MIN_INTERVAL_MS) {
        lastStreamEmitAt = lastStreamChunkAt;
        yield runtimeActivityEvent("streaming");
      }
    };
    // 最近一次观察窗比对读到的体征（闭集 runtime status），与上次落事实的时刻。
    let observedSigns = [];
    let lastVitalSignEmitAt = null;
    const resetObservation = () => {
      windowBaseline = null;
      probeFailures = 0;
      closeEvidence = null;
    };
    // 门到点且流不在收时每拍调用。返回 "pending"（基线刚取 / 窗未满 / 取样或
    // 作业读数瞬时失败——继续轮询）、"alive"（窗内有进程活动、作业活动或工作树
    // 变化）、null（所有证词都不适用，没有取样发生）、或一段写进收口文案的取证
    // 事实。
    // 有作业名时改用合并取样（进程表 + 作业读数同一次 PowerShell——决定 0121）：
    // 走树读数照旧从同一次快照的进程表算，作业读数另成一条证词；process_active
    // = 走树有活动或作业有活动（同一闭集成员）。作业读数一时不可用（job,
    // unavailable、缺行、坏行、计数回退）与整次快照抛错**共用同一个连续失败
    // 计数**（probeFailures，上限 3）：先按瞬时失败返回 pending 重读，连续达到
    // 上限才降级——快照抛错降级走树+工作树+作业全不可用；仅作业读数不可用只
    // 降级作业证词（走树与工作树照常），收口文案照旧带
    // `process job unavailable (<原因>)`，绝不当"无活动"。读到有效作业读数时
    // 计数清零；无界重试不存在（每拍至多一次取样）。
    const observeWindow = async () => {
      if (windowBaseline !== null && stallNow() - windowBaseline.at < PROCESS_ACTIVITY_WINDOW_MS) return "pending";
      let tree = null;
      let hostRow = null;
      let jobRow = null;
      let jobNote = null;
      let treeNote = "process activity unavailable";
      let treeFailed = false;
      let snapshotThrew = false;
      let jobUnreadable = false;
      // 进场时的连续失败计数：比对判"计数回退"也算一次失败尝试，要在此基数上
      // 累计（读数有效时下面会先清零——回退判定随后撤销该清零再 +1，连续失败
      // 才跨拍成立）。
      const failuresAtRead = probeFailures;
      try {
        if (jobName !== null) {
          const snap = await this._runProcessProbe(child.pid, jobName);
          if (snap !== null) {
            tree = snap.tree;
            hostRow = snap.host ?? null;
            jobRow = snap.job ?? null;
            jobNote = snap.jobNote ?? null;
          } else {
            jobNote = "run process snapshot unavailable";
          }
          if (jobRow === null) jobUnreadable = true;
        } else {
          tree = await this._processProbe(child.pid);
        }
      } catch {
        snapshotThrew = true;
      }
      if (snapshotThrew || jobUnreadable) {
        probeFailures = failuresAtRead + 1;
        if (probeFailures < PROCESS_PROBE_MAX_FAILURES) return "pending";
        if (snapshotThrew && anyNewPart && stallTracker.stallMs() < NO_PROGRESS_CEILING_MS) return "pending";
        if (snapshotThrew) {
          tree = null;
          hostRow = null;
          jobRow = null;
          jobNote = `${probeFailures} consecutive snapshot failures`;
          treeFailed = true;
          treeNote = `process activity unavailable (${probeFailures} consecutive snapshot failures)`;
        }
        // 仅作业读数不可用达上限：只降级作业证词——jobNote 已是原因（job,
        // unavailable / malformed / missing / run process snapshot unavailable），
        // 走树与工作树读数照常参与。
      } else {
        probeFailures = 0;
      }
      const files = await this._deliverableProbe(cwd);
      if (windowBaseline === null) {
        if (tree === null && files === null && jobRow === null) return treeFailed ? treeNote : null;
        windowBaseline = { at: stallNow(), tree, files, host: hostRow, job: jobRow, jobNote };
        return "pending";
      }
      const facts = [];
      observedSigns = [];
      let processActive = false;
      if (tree !== null && windowBaseline.tree !== null) {
        const activity = describeProcessActivity(windowBaseline.tree, tree, stallNow() - windowBaseline.at);
        if (activity.active) processActive = true;
        facts.push(`no process activity in the last ${Math.round(activity.windowMs / 1000)}s (cpu +${activity.cpuMs}ms, io +${activity.ioBytes}B across ${tree.size} descendant process(es))`);
      } else {
        facts.push(treeNote);
      }
      if (jobName !== null) {
        const verdict = describeProcessJobActivity(
          windowBaseline,
          { host: hostRow, job: jobRow, jobNote },
          stallNow() - windowBaseline.at,
        );
        if (!verdict.available && verdict.note === "counters regressed") {
          // 窗尾计数回退 = 这一拍的作业读数不可信，与读不到同类：撤销本拍的清零、
          // 按失败累计——先 pending 重读，连续达上限才在本窗降级（文案照记原因）。
          probeFailures = failuresAtRead + 1;
          if (probeFailures < PROCESS_PROBE_MAX_FAILURES) return "pending";
        }
        if (verdict.available) {
          if (verdict.active) processActive = true;
          facts.push(`no process job activity in the last ${Math.round(verdict.windowMs / 1000)}s (job cpu +${verdict.cpuMs}ms, io +${verdict.ioBytes}B, processes ${verdict.totalProcesses[0]}->${verdict.totalProcesses[1]})`);
        } else {
          facts.push(`process job unavailable (${verdict.note})`);
        }
      }
      if (processActive) observedSigns.push("process_active");
      if (files !== null && windowBaseline.files !== null) {
        if (files !== windowBaseline.files) observedSigns.push("files_changed");
        else facts.push("no file change in the working tree");
      }
      return observedSigns.length > 0 ? "alive" : facts.join("; ");
    };
    const finish = () => {
      // 终态后回收进程（一个 WAO run 一个 app-server 进程；会话本体常驻上游
      // storage，进程回收不影响 resume lane）。幂等。
      markTerminal();
      this._kill(child);
    };
    const onAbort = () => this._kill(child);
    signal?.addEventListener("abort", onAbort);
    try {
      // 作业挂接事实先于一切轮询落转录（决定 0121；deepseek-acp harness
      // permission mode 同款 system 消息形状——不新增事件类型）。不适用时无消息。
      if (typeof jobSystemText === "string" && jobSystemText.length > 0) {
        yield messageEvent("system", [{ type: "text", text: jobSystemText }]);
      }
      while (!signal?.aborted) {
        // 本拍已到的速度遥测先落转录（运行中卡片有数）。纯遥测：不算进度/体征，
        // 不碰任何收口门。
        yield* requestMetrics.drain();
        const fatal = wire.fatal();
        if (fatal) {
          finish();
          yield doneEvent("failed", fatal.message);
          return;
        }
        if (wire.isClosed()) {
          finish();
          yield doneEvent("failed", wire.closedError().message);
          return;
        }
        // onPollTick 每拍恰一次，置于轮询观察之前；best-effort——钩子抛错绝不
        // 杀死事件流。
        if (typeof onPollTick === "function") {
          try { await onPollTick(); } catch { /* best-effort */ }
        }
        // 没有在途请求才发一个 session/messages（timeoutMs 0 = 不设计时器），结果
        // 只包一次存进 pollInFlight.result。
        if (pollInFlight === null) {
          const pollRequest = wire.request("session/messages", { sessionId }, 0);
          pollInFlight = {
            result: pollRequest.then(
              (value) => ({ answered: true, value }),
              (error) => ({ answered: false, error }),
            ),
            sentAt: stallNow(),
          };
        }
        // 每拍最多等一个轮询间隔：在途请求的结果、一个 pollInterval 的计时、
        // wire.waitClosed() 三者先到者为准；请求先到时清掉计时器，不留悬挂定时器。
        // 请求跨拍未应答时，每拍的 race 仍会在同一个 pollInFlight.result 上新挂反
        // 应（每拍几百字节、不含快照），应答或关闭时一并释放。
        let pollAnswered = false;
        let pollResult = null;
        // 本拍应答的那份快照请求的发出时刻（快速失败门要求它晚于失败候选）。
        let answeredSnapshotSentAt = null;
        {
          let tickTimer = null;
          const tickElapsed = new Promise((resolve) => { tickTimer = setTimeout(resolve, pollInterval); });
          const closedWait = wire.waitClosed();
          let raced;
          try {
            raced = await Promise.race([
              pollInFlight.result,
              tickElapsed.then(() => ({ elapsed: true })),
              closedWait.promise.then(() => ({ closed: true })),
            ]);
          } finally {
            clearTimeout(tickTimer);
            closedWait.cancel();
          }
          if (!raced.answered && raced.elapsed !== true && raced.closed !== true) {
            // 请求被拒（传输关闭/进程退出/协议错误/写 stdin 失败）→ 与旧口径
            // 相同：通信失败 = 进程死，立即收口。
            pollInFlight = null;
            finish();
            yield doneEvent(
              "failed",
              `zcode polling failed: ${bounded(raced.error?.message ?? raced.error)}`,
            );
            return;
          }
          if (raced.answered) {
            answeredSnapshotSentAt = pollInFlight.sentAt;
            pollInFlight = null;
            pollAnswered = true;
            pollResult = raced.value;
          }
        }
        // 本拍完成判据与后台活判定（只在快照应答拍计算；未应答拍保持初值——
        // 停滞门收口处的 bash 类豁免只认本拍的判定，第 3 轮）。
        let finishReason = null;
        let anchors = [];
        let newMsgs = [];
        let backgroundVerdict = null;
        if (!pollAnswered) {
          // 这一拍没等到应答：没有快照可处理——不判完成、不产新 part 证据；按无
          // 进展计（零 part 思考预算也数这一拍）；流分片计数与 streaming 事实照常；
          // 三道收口门与生命体征判据照常走（下方代码路径不变）。等待已占这一拍，
          // 结尾不再额外睡一个 pollInterval；下一拍接着等同一个请求，不另发。
          yield* noteStreamActivity();
          noProgressPolls += 1;
        } else {
          if (!pollResult || !Array.isArray(pollResult.messages)) {
            finish();
            yield doneEvent(
              "failed",
              "zcode session/messages response malformed (result.messages array is required — refusing to guess)",
            );
            return;
          }
          const msgs = pollResult.messages;
          const parts = flattenParts(msgs);
          yield* noteStreamActivity();
          if (parts.length < highWaterParts) {
            finish();
            yield doneEvent(
              "failed",
              `zcode session/messages snapshot shrank (${parts.length} < ${highWaterParts}) — evidence attribution unreliable, refusing to guess`,
            );
            return;
          }
          highWaterParts = Math.max(highWaterParts, parts.length);
          // ===== B′ 根修（2026-10-10 身份切片）：历史变异检测 + 本轮归属 =====
          // 变异 = 基线消息 id 有序序列不再是当前快照的前缀（头部插入/重排/删除/
          // compaction 改写历史都会击穿前缀）——一旦确认，完成与证据归属都不再
          // 可信，具名失败（与"快照缩短即失败"同一纪律），绝不静默续用错位快照。
          const idents = msgs.map((m) => messageIdent(m));
          let historyMutated = false;
          for (let i = 0; i < baselineIds.length; i += 1) {
            if (idents[i]?.id !== baselineIds[i]) { historyMutated = true; break; }
          }
          if (historyMutated) {
            finish();
            yield doneEvent(
              "failed",
              "zcode history mutated non-append (baseline message ids are no longer a prefix of the snapshot — turn attribution is unreliable, refusing to guess)",
            );
            return;
          }
          // 本轮消息 = 基线 id 集之外的消息（缺 id 的新消息不可归属，保守跳过——
          // 锚点不成立由有界收口兜底）。
          newMsgs = [];
          for (let i = 0; i < msgs.length; i += 1) {
            if (!idents[i] || baselineIdSet.has(idents[i].id)) continue;
            newMsgs.push({ ident: idents[i], message: msgs[i] });
          }
          // TD-199：每拍台账扫描——工具证据在轮询期即落盘（身份键去重；头部插入
          // 下旧轮 part 因宿主消息在基线集内而不进扫描面）。纯文本/思考段仍零
          // run.event（诚实边界：本修复只治愈工具活跃期）。
          const toolEvents = projectTurnToolEvents(newMsgs, toolLedger);
          for (const event of toolEvents) {
            yield event;
          }
          const partsGrew = parts.length > lastPartsCount;
          if (partsGrew) {
            lastPartsCount = parts.length;
            anyNewPart = true;
          }
          // 进度 = 新 part 落地，或既有 tool part 原位落了新证据（工具调用的开始 /
          // 结束是状态原位变化，不一定改变 part 个数）。
          const noteProgress = () => {
            noProgressPolls = 0;
            stallTracker.noteProgress();
            lifeAttestations = 0;
            inGraceEpisode = false;
            resetObservation();
          };
          if (partsGrew || toolEvents.length > 0) {
            noteProgress();
          } else {
            noProgressPolls += 1;
          }
          // 完成判据（身份式，B′ 根修）：锚点 = 原始 prompt（回显优先消歧）+ 各条
          // <task-notification> 用户消息（只认 task-id / tool-use-id 对得上本运行
          // 任务的——工具调用与任务归属跨轮累计在 runToolCallIds / runTaskIds）。
          // 回答 = 位置在最后一条本运行通知之后、父为任一锚点的 assistant 消息，
          // 以末位 step-finish(stop|error) 收尾才成立（第 280 批第 2 轮：多条通知
          // 会并进同一轮、回答挂在第一条通知下——按挂在哪条下判永不成立）。中间
          // 候选（tool-calls 收尾）不算完成；parent 不匹配的新 assistant（⑨k）
          // 不构成完成，续等由有界收口兜底。
          for (const { message } of newMsgs) {
            for (const part of Array.isArray(message?.parts) ? message.parts : []) {
              if (part?.type === "tool" && typeof part.callId === "string" && part.callId.length > 0) {
                runToolCallIds.add(part.callId);
              }
            }
          }
          const notificationIds = new Set();
          for (const { ident, message } of newMsgs) {
            if (ident?.role !== "user") continue;
            const identity = taskNotificationIdentity(
              (Array.isArray(message?.parts) ? message.parts : [])
                .find((p) => p?.type === "text" && typeof p.text === "string")?.text ?? null,
            );
            if (identity === null) continue;
            if ((identity.taskId !== null && runTaskIds.has(identity.taskId))
              || (identity.toolUseId !== null && runToolCallIds.has(identity.toolUseId))) {
              notificationIds.add(ident.id);
              if (identity.taskId !== null) notifiedTaskIds.add(identity.taskId);
            }
          }
          anchors = resolveTurnAnchors(newMsgs, sentContent, notificationIds);
          const anchorIds = new Set(anchors);
          let lastNotificationIndex = -1;
          for (let i = 0; i < newMsgs.length; i += 1) {
            if (newMsgs[i].ident?.role === "user" && notificationIds.has(newMsgs[i].ident.id)) {
              lastNotificationIndex = i;
            }
          }
          finishReason = null;
          for (let i = lastNotificationIndex + 1; i < newMsgs.length; i += 1) {
            const { ident, message } = newMsgs[i];
            if (ident.role !== "assistant" || !anchorIds.has(ident.parentID)) continue;
            const own = Array.isArray(message?.parts) ? message.parts : [];
            const lastOwn = own.length > 0 ? own[own.length - 1] : null;
            // 只认最后一个候选（终位 stop|error；中间步 tool-calls 会覆盖回 null）。
            finishReason = lastOwn?.type === "step-finish"
              && (lastOwn.reason === "stop" || lastOwn.reason === "error")
              ? lastOwn.reason
              : null;
          }
          if (finishReason === "stop") {
            // 完成判据成立也要多问一句（第 280 批）：本运行的后台活没收完就不收
            // 口，继续轮询等通知/新一轮；读不到时只有从没认领过任务才照旧收口
            // （第 3 轮）。
            backgroundVerdict = await this._backgroundJobsUnresolved({
              wire, sessionId, runToolCallIds, runTaskIds, notifiedTaskIds,
              notifWaitStart, backgroundChildSessions, now: stallNow,
            });
            if (!backgroundVerdict.unresolved) {
              yield* this._completeTurn({
                child, newMsgs, anchors, sentContent, finish, toolLedger,
              });
              return;
            }
            // 任务刚结束也是进度：停滞计时从头算，通知与新一轮才来得及到。
            if (backgroundVerdict.jobEnded) noteProgress();
          }
          if (finishReason === "error") {
            finish();
            // zcode 自己以失败结束本轮的路径：part 不带错误明细（不虚构），但本轮
            // 主轮请求链的最后状态已知时照三道门同款追加有界上游摘要（同款格式，
            // 诊断按它归因）。
            yield doneEvent(
              "failed",
              "zcode turn failed (step-finish reason error; no verified error detail on this part — refusing to invent one)"
                + (upstreamRequests.summarySuffix() ?? ""),
            );
            return;
          }
          // 第 122 批（TD-359，续修）：本轮主轮请求已被上游判定为不可重试
          // （failed 且 retryable:false，或 attempt 已到 maxAttempts）。宽限窗内
          // 没有新的 started/retry_scheduled 换掉链尾，且上面的完成判据已经在本拍
          // 快照上跑过（没有 step-finish）→ 上游已宣布本轮失败，几秒内收口，不再
          // 等零 part 预算/停滞门。**只在快照拉取成功的拍上判、且只认失败之后
          // 发出的快照**（续修 3）：未应答的拍/失败前发出的旧快照都不能作证——
          // 它们可能只是没回来或拍到失败前的画面；turn.terminal 也不加速。
          if (upstreamRequests.upstreamFailureWillNotRetry(stallNow(), answeredSnapshotSentAt)) {
            finish();
            yield doneEvent(
              "failed",
              "zcode turn failed (upstream main-turn request failed and will not be retried)"
                + (upstreamRequests.summarySuffix() ?? ""),
            );
            return;
          }
        }
        // 无进展/静默兜底（kimiWeb R9 F3 同族分相；两相宽松度各按 live 实证分账）：
        //   - 零 part 阶段（anyNewPart=false：本轮基线后尚无任何产出）——停滞门
        //     **不得**生效（GLM-5.3 high reasoning 首 part 延迟实测 >8s，
        //     scorecard drill run_20261001195259045cle1ft 转录在案）：silentTimeout
        //     在场 → 只以 silentTimeout 为界；缺席 → 宽松思考预算
        //     ZERO_PART_POLL_LIMIT 拍有界，绝不无限等待。
        //   - 已有产出后的停滞（anyNewPart=true）——TD-197① 观测自适应时间门：
        //     静默段 ≥ budgetMs 才收口。budget = min(600s, max(300s, 3 × 本轮已
        //     恢复的最大静默间隙))——首段静默由 300s floor 直接保护（一周四次
        //     误杀实录见常量注释），轮内批间节奏自放大，硬顶保有界性（顶约束
        //     静默段而非墙钟）。真停滞仍收口。
        const stalled = anyNewPart && stallTracker.stallMs() >= stallTracker.budgetMs();
        // 生命体征①：最近是否还在收流分片。
        const streamRecent = lastStreamChunkAt !== null
          && (stallNow() - lastStreamChunkAt) <= STREAM_ATTEST_RECENCY_MS;
        // 这一拍有没有收口门到点（零 part 的两道门与已有产出后的停滞门互斥）。
        let closeGate = null;
        if (!anyNewPart && silentTimeout && (Date.now() - sentAt) > silentTimeout) closeGate = "silent_timeout";
        else if (!anyNewPart && !silentTimeout && noProgressPolls >= ZERO_PART_POLL_LIMIT) closeGate = "zero_part";
        else if (stalled) closeGate = "stalled";
        // 到点不等于收口：先看生命体征。outcome = "alive"（续命）/ "retry_wait"
        // （上游重试等待续命——第四种体征）/ "pending"（取证中）/ 其余为写进
        // 收口文案的取证事实。
        let outcome = null;
        if (closeGate === null) {
          resetObservation();
        } else if (upstreamRequests.retryGraceUntil(stallNow()) !== null) {
          outcome = "retry_wait";
        } else if (streamRecent) {
          outcome = "alive";
        } else if (closeEvidence !== null) {
          // 上一拍比对的结论是没有活动。取样占用了时间，所以多看了这一拍：没有
          // 新进度（这一拍可能没等到应答、或快照无新 part——有进度走不到这里）、
          // 流也没来——执行收口。
          outcome = closeEvidence;
        } else {
          const observed = await observeWindow();
          if (observed === null) {
            outcome = "process activity unavailable";
          } else if (observed === "alive" || observed === "pending") {
            outcome = observed;
          } else {
            closeEvidence = observed;
            outcome = "pending";
          }
        }
        if (outcome === "alive" || outcome === "retry_wait") {
          // 续命即落转录事实（决定 0069）：凭进程活动 / 文件变化续命落各自的
          // status；重试等待续命落 provider_retry（上游 API 重试的既有闭集成员，
          // claude-code 后端同款映射）——全部零载荷（architecture §3.2：不带
          // 状态码、次数、延迟），共用 VITAL_SIGN_EMIT_MIN_INTERVAL_MS 节流。
          // 流在收时不在此处落事实（分片到达时已有节流的 streaming）。
          if (!inGraceEpisode) {
            inGraceEpisode = true;
            lifeAttestations += 1;
          }
          const retryWait = outcome === "retry_wait";
          const signs = retryWait ? ["provider_retry"] : (streamRecent ? [] : observedSigns);
          if (signs.length > 0 && (lastVitalSignEmitAt === null
            || stallNow() - lastVitalSignEmitAt >= VITAL_SIGN_EMIT_MIN_INTERVAL_MS)) {
            lastVitalSignEmitAt = stallNow();
            for (const status of signs) yield runtimeActivityEvent(status);
          }
          resetObservation();
          // 清静默段、不喂自适应学习（kimiWeb 0046 B5② 同款）。零 part 的两道门
          // 没有可清的静默段：门仍到点，下一拍重新开窗取证。重试等待续命**不**
          // 清静默段：退避窗一过、仍无进展即在预算处收口——窗内续命、窗外照旧，
          // 不为每次退避重置预算时钟（有体征的运行没有自动上限，决定 0067）。
          if (closeGate === "stalled" && !retryWait) stallTracker.resetSilent();
        } else if (outcome !== null && outcome !== "pending") {
          // 第 3 轮：完成判据成立、扣住收口的只剩非 subagent 任务在 running
          // （worker 留下的开发服务器），且停滞门到点没有任何生命体征——按已有
          // 内容正常收口，不判失败。还有 subagent 在跑就不适用，照旧停滞失败；
          // 有生命体征时照旧一直等，去留归 Lead。
          if (closeGate === "stalled" && finishReason === "stop"
            && backgroundVerdict !== null && backgroundVerdict.onlyCommands) {
            yield* this._completeTurn({
              child, newMsgs, anchors, sentContent, finish, toolLedger,
            });
            return;
          }
          finish();
          const streamFact = lastStreamChunks > 0
            ? `${lastStreamChunks} model stream chunk(s) seen this turn, none in the last ${Math.round(STREAM_ATTEST_RECENCY_MS / 1000)}s`
            : "no model stream chunk observed this turn";
          // 没有取样发生（两项证词都不适用）时，零 part 两道门的文案与此前逐字相同。
          const sampled = outcome === "process activity unavailable"
            ? ""
            : ` — no vital signs: ${streamFact}; ${outcome}`;
          // 本轮主轮请求链的最后状态已知时，文案末尾追加有界上游摘要（闭集
          // status + 整数 statusCode + attempt/maxAttempts；未知就不加，上面的
          // 文案逐字不变）——诊断按这段摘要归因，额度耗尽不再写成"无法区分"。
          // 收口时快照请求仍在途未应答：先于摘要写明已等秒数（自发出起整秒数、
          // 四舍五入，与停滞门同一只钟）；没有在途请求时文案逐字节不变。
          const upstreamNote = upstreamRequests.summarySuffix() ?? "";
          const unansweredNote = pollInFlight !== null
            ? `; session/messages unanswered for ${Math.round((stallNow() - pollInFlight.sentAt) / 1000)}s`
            : "";
          if (closeGate === "silent_timeout") {
            yield doneEvent(
              "failed",
              `silent timeout: no turn parts observed within ${silentTimeout}ms (provider may have silently rejected)${sampled}${unansweredNote}${upstreamNote}`,
            );
          } else if (closeGate === "zero_part") {
            yield doneEvent(
              "failed",
              `zcode thinking budget exceeded (no turn parts observed for ${ZERO_PART_POLL_LIMIT} consecutive polls, silentTimeout absent — bounded exit)${sampled}${unansweredNote}${upstreamNote}`,
            );
          } else {
            const d = stallTracker.diagnostics();
            yield doneEvent(
              "failed",
              `zcode turn stalled (${streamFact}; ${outcome}${lifeAttestations > 0 ? `; ${lifeAttestations} earlier attestation(s) since the last progress` : ""}; `
                + `silent stretch ${Math.round(stallTracker.stallMs())}ms exceeded adaptive budget `
                + `${Math.round(d.floorMs)}ms floor / ×${d.factor} / ${Math.round(d.ceilingMs)}ms ceiling; `
                + `max recovered gap this turn ${Math.round(d.maxObservedGapMs)}ms — no vital signs, bounded exit)${unansweredNote}${upstreamNote}`,
            );
          }
          return;
        } else {
          // 门未到点 / 取证中（pending）：本拍没有续命——续命段结束，下段重计。
          inGraceEpisode = false;
        }
        // 等待下一拍：interval 上界 + 进程死亡即时唤醒。没等到应答的拍等待已经
        // 占了这一拍，不再额外睡。
        if (pollAnswered) {
          const closedWait = wire.waitClosed();
          try {
            await Promise.race([sleep(pollInterval), closedWait.promise]);
          } finally {
            closedWait.cancel();
          }
        }
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * 第 280 批：完成判据成立后的后台活判定。session/read 读
   * result.projection.backgroundJobs（test/fixtures/zcode-4.2.0/ 实测形状），只认
   * 本运行启动的任务（toolCallId 对得上本轮新消息里的工具调用；历史确认过的
   * taskId 也算——续接运行的旧会话残留任务不得因它们等待）。
   * 返回 { unresolved, onlyCommands, jobEnded }：
   *   - unresolved = 有未了的活：还在 running；或已结束但通知未到且宽限（自首见
   *     起 BACKGROUND_NOTIFICATION_GRACE_MS）未过 / 会话非 idle；或本运行有已认领
   *     未收通知的任务而这一拍读不到状态（第 3 轮：确认过有后台活后读不到不放
   *     行，一直读不到由停滞门兜底；从没认领过才照旧放行——旧版本兼容）。
   *   - onlyCommands = 扣住收口的全是还在 running 的后台命令（worker 留下的开发
   *     服务器）：停滞门到点且无生命体征时按已有内容正常收口，不判失败。
   *   - jobEnded = 这一拍首次见到有任务结束。
   */
  async _backgroundJobsUnresolved({
    wire, sessionId, runToolCallIds, runTaskIds, notifiedTaskIds, notifWaitStart,
    backgroundChildSessions, now,
  }) {
    const hasUnnotifiedClaim = () => {
      for (const taskId of runTaskIds) {
        if (!notifiedTaskIds.has(taskId)) return true;
      }
      return false;
    };
    let read;
    try {
      read = await wire.request("session/read", { sessionId });
    } catch {
      return { unresolved: hasUnnotifiedClaim(), onlyCommands: false, jobEnded: false };
    }
    const jobs = read?.projection?.backgroundJobs;
    if (!Array.isArray(jobs)) return { unresolved: hasUnnotifiedClaim(), onlyCommands: false, jobEnded: false };
    let waiting = false;
    let commandRunning = false;
    let jobEnded = false;
    for (const job of jobs) {
      if (!job || typeof job !== "object") continue;
      const taskId = typeof job.taskId === "string" && job.taskId.length > 0 ? job.taskId : null;
      const toolCallId = typeof job.toolCallId === "string" && job.toolCallId.length > 0 ? job.toolCallId : null;
      if (!(toolCallId !== null && runToolCallIds.has(toolCallId))
        && !(taskId !== null && runTaskIds.has(taskId))) continue;
      if (taskId !== null) runTaskIds.add(taskId);
      if (typeof job.childSessionId === "string" && job.childSessionId.length > 0) {
        // 子会话流分片是等待期的生命体征（判定见 _streamEvents 的 streamChunksOf）。
        backgroundChildSessions.add(job.childSessionId);
      }
      if (job.status === "running") {
        if (job.taskKind === "subagent") waiting = true;
        else commandRunning = true;
        continue;
      }
      if (taskId !== null && notifiedTaskIds.has(taskId)) continue;
      // 已结束、通知未到：自首见起有界等；超时且会话 idle 才按已有内容收口。
      const idle = read?.session?.status === "idle" || read?.projection?.status === "idle";
      if (!notifWaitStart.has(taskId)) {
        notifWaitStart.set(taskId, now());
        jobEnded = true;
      }
      if (now() - notifWaitStart.get(taskId) < BACKGROUND_NOTIFICATION_GRACE_MS || !idle) waiting = true;
    }
    return { unresolved: waiting || commandRunning, onlyCommands: commandRunning && !waiting, jobEnded };
  }

  /**
   * completed 轮发射序列：进程回收 → tool part 证据（本轮消息的 type:"tool"
   * 帧逐帧投影——身份键台账，证据先行）→ 台账补漏
   * （TD-199：终态先补未发证据）→ user echo → assistant 发言分段（身份切片：只取
   * parentID===锚点的新 assistant 消息的 text parts——锚点 = 原始 prompt + 各条
   * 通知（第 280 批：收口覆盖本运行全部轮次）；回显启发式退役：echo 是 user 消息
   * 自己的 part，parent 过滤天然排除；一条消息的全部 text parts 首尾相接一段
   * （决定 0128：分段单位 = 整条消息），换了消息才是新的一段，每段一个 assistant
   * message 事件，最后一条即回答——约定见 docs/02-architecture.md §2.2；全部为
   * 空的复检保留，N1 教训）→ metrics（有逐步 tokens 才发）→ done(completed)。
   */
  async *_completeTurn({ child, newMsgs, anchors, sentContent, finish, toolLedger }) {
    // 身份切片 + 发言分段：本轮 assistant 发言 = 宿主为任一锚点的新 assistant 消息
    // 的 text parts——**一条 assistant 消息的全部 text parts 按顺序首尾相接是一段**
    // （决定 0128：分段单位是整条消息/一步，与基线在同一消息内的拼法相同；消息内
    // 的 reasoning / tool 等 part 不切段），换了一条 assistant 消息才是新的一段，
    // 纯空白段丢弃。newMsgs 保持快照顺序，跨锚点即跨轮的时间先后——最后一段就是
    // 运行的回答。真实形状实录见 test/fixtures/zcode-3.19.1/README.md（ZCode
    // 3.19.1 实测 session/messages：每条 assistant 消息是一步，叙述是带工具调用的
    // 那一步的 text，最终回答是最后一步——不调工具——的 text，与本切分一致）。
    const anchorIds = new Set(anchors);
    const segments = [];
    for (const { ident, message } of newMsgs) {
      if (ident.role !== "assistant" || !anchorIds.has(ident.parentID)) continue;
      segments.push((Array.isArray(message?.parts) ? message.parts : [])
        .filter((part) => part?.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join(""));
    }
    const speeches = segments.filter((segment) => segment.trim().length > 0);
    // TD-199（双席会审修正）：终态先跑台账补漏扫描再判失败——空文本路径下，已发生的
    // 工具事实必须保留；轮询期已增量发过的事件由台账天然去重。
    for (const event of projectTurnToolEvents(newMsgs, toolLedger)) {
      yield event;
    }
    // TD-361：轮次收口时仍停在 pending/running 的写入，其意图在这里（done 之前）收口。
    for (const event of closeStaleWriteIntents(toolLedger)) {
      yield event;
    }
    if (speeches.length === 0) {
      finish();
      yield doneEvent(
        "failed",
        "zcode turn completed without assistant text (step-finish reason stop, no text parts — refusing to fabricate completion)",
      );
      return;
    }
    // 进程回收先行（事件序列已定）。
    finish();
    if (typeof sentContent === "string" && sentContent.length > 0) {
      yield messageEvent("user", [{ type: "text", text: sentContent }]);
    }
    // 每段发言一个 assistant message 事件（约定见 docs/02-architecture.md §2.2），
    // 按发生先后发——最后一条就是运行的回答。
    for (const segment of speeches) {
      yield messageEvent("assistant", [{ type: "text", text: segment }]);
    }
    const metrics = metricsEventFromSteps(newMsgs, anchorIds);
    if (metrics !== null) yield metrics;
    yield doneEvent("completed");
  }

  // 进程树击杀（缺省 taskkill /T /F——ProcessBackend/deepSeekAcp 同款；killFn
  // 注入缝仅供测试确定性观察）。**只声明"已启动"**：killFn 同步抛错才回落
  // child.kill；taskkill 自身的成败不在此核实（见 defaultTreeKill 诚实边界）。
  // 对已退出进程（exitCode/signalCode 已置）是 no-op——终态回收与 abort 幂等
  // 都依赖这一点。
  _kill(child) {
    if (!child || child.exitCode !== null || child.signalCode) return;
    try {
      this._killFn(child);
    } catch {
      try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
    }
  }
}

