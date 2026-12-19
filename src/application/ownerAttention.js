// src/application/ownerAttention.js
//
// 决定 0131 §7（第 140c 批）：Owner 看板的事项推导。从一份快照（ownerReadModel.snapshot
// 的返回值）算出三栏事项与各处计数：
//   - decide：    值得你拿主意——交付会审结论不一致、交付验证没过 / 没验成 / 收口判定不清、
//                 等裁决超过 60 分钟、车道额度耗尽、worker 停手提问（worker_question）；
//   - anomalies： 异常——24 小时内失败且没有后续成功的运行、静默超过 30 分钟的运行、
//                 只剩进程体征超过 30 分钟的运行、车道被限流 / 上游过载、车道额度用尽
//                 （quota_exhausted 是 decide 那一件的镜像，两栏各一件，见下"额度"）；
//                 worker 提问不算失败异常，也不进 expired；
//   - resolved：  上面各类里已了结、且了结时刻在 24 小时内的，按了结时刻倒序。
//
// 边界：
//   - 纯函数。只读 snapshot() 的返回值和一个 now：不读盘、不调 git，不另写交付 / 谱系 /
//     会审 / 额度的判定——口径都在快照字段里，这里只做分组、比时间和计数。
//   - 读不到不当成"没有"，更不当成"已了结"。解除只认快照里明确的证据（裁决、被取代、
//     复验通过、后续成功、谱系已关）；该解除的字段读不到、因而确认不了"仍未解除"的，事项状态写
//     unknown。见下文"unknown 的来历"。
//   - id 是稳定的组 ID：同一份快照、同一个 now 算多少次都一样；换 now 只改时效。
//   - 时间一律照抄快照里的 ISO 串；读不到（不是字符串）就是 null。这里只查类型、不校验
//     ISO 形状：形状不合的串原样留在 since / evidence.at 里，参与时间比较时按读不出处理
//     （事项不成立，或不进"已了结"栏）；不替快照补时刻。
//
// 事项（Item）的字段：
//   id、kind、state（open | unknown | resolved）、runIds（事项挂着的运行）、
//   projectSlugs（事项归属的项目，去重排序：会审事项含会审所在项目与被审运行的项目，
//   其余事项含它全部 runIds 的项目）、
//   since（证据事件自己的时间，不是"被观测到"的时间，所以服务重启后能从转录事实重建）、
//   evidence（[{ runId, at, seq }]；seq 是该时间点所取事件的事件号，快照里读不到——旧转录
//   没有 seq——就是 null，不编造）。
//   交付类事项（consult_split、verification_failed / unavailable、verification_pending、
//   delivery_ambiguous、awaiting_decision）另带 commit：当前绑定的交付提交（会审事项取被审运行的）；
//   交付事实自相矛盾、读不出时是 null（"未知"）。consult_split 另带 seatRunIds：会审的全部席位运行
//   （evidence 只列给了结论的席位；牵涉的 worker = runIds 的被审运行 + seatRunIds）。
//   resolvedAt 与 resolution 只在 resolved 时有；此时 evidence 末尾多一条解除证据。
//   第 238 批：未了结的主控事项（consult_split、verification_failed / unavailable、
//   verification_pending、delivery_ambiguous、awaiting_decision、failed、worker_question）另带 handling：null（真在等）或
//   { kind: "newer_run" | "merged_elsewhere", evidence }（主控在处理：evidence 是更新的那个
//   runId，或收进它的那条本地分支名）。见下"主控在处理"。worker_question 未了结时 handling 恒为
//   null（答复由 answered 了结，不由"更新的运行"接手）。
//   个别种类带自己的字段：额度事项带 laneKey 与 capacityCode（quota_exhausted |
//   rate_limited | overloaded，最后一次观测的码）；failed 事项带 failure（快照里的
//   failure.{category, code}），未了结时再带 followUp 与 followUpRuns（exists | none | unknown，见
//   followUpsOf：有链到它的后续运行就是 exists，followUpRuns 列出它们与各自当前状态——运行中、失败等
//   都只是状态；快照读得全、谱系根已知、没有链到它的后续时才是 none；缺一条证据是 unknown。
//   "后续"要求在失败之后才开始）；worker_question 事项带 questionKind（快照里的
//   workerQuestion.kind，读不出为 null）。
//
// 各类事项的 since 与证据取自哪里：
//   - consult_split：since 是会审的 createdAt；证据是每个给了结论的席位（runId 是席位
//     运行，at 取该席位运行的 terminalAt——快照里没有"席位给出结论"这条事件自己的时间，
//     terminalAt 是最接近的事实；席位运行不在快照里或没有终态时刻就是 null）。
//     Q1 为 null 的席位不参与判定，也不进证据。
//   - verification_failed / verification_unavailable：有效验证状态是 failed / unavailable；
//     since 与证据是 settledAt（收口时刻 = 终态与有效验证结果事件里较晚的那个）。
//   - verification_pending（第 240f 批）：交付已打包（commit 读得到）、未裁决、未落地、分支还在，
//     但有效验证状态一直是 pending，且运行终态已超过 60 分钟（"长期没有结果"）。这类运行不失败也
//     不收口，本来没有任何事项，终态一过 24 小时连默认列表都不在；这条事项让这一轮有一行可找。
//     since 与证据是终态时刻（与"已等"同一个计时起点）。
//   - delivery_ambiguous：收口判定为 undeterminable，或理由是 terminal_delivery_ambiguous，
//     且**确有交付记录**（commit 读得到，或交付视图 ambiguous 为真——读模型对"创建与验证
//     引用了不同提交"的交付故意不给 commit、只给 ambiguous）。没有交付记录的失败 / 中止
//     运行（commit 与 ambiguous 都读不出）不算交付事项。since 与证据是终态时刻
//     （undeterminable 没有收口时刻）。
//   - awaiting_decision：delivery_settled、待裁决、等了超过 60 分钟；since 与证据是 settledAt。
//     "等了多久"算到解除那一刻：仍待裁决算到现在，已裁决 / 已被取代 / 谱系已关的算到 resolvedAt。所以
//     收口后不到 60 分钟就被裁决的交付哪一栏都不在；等过 3 小时才被裁决的，裁决当下就进
//     "已了结"栏（resolvedAt 在 24 小时内）。
//   - quota_exhausted：额度耗尽，进 decide；Owner 已定额度用尽也计入 Alerts，所以异常栏再列
//     一件镜像（id 为 capacity_alert:<车道键>，其余字段相同；已了结的镜像不进 resolved，
//     避免同一件事列两遍）。rate_limited / overloaded 归 rate_limited，只进 anomalies（同一
//     运行另有 failed 异常照留）。都按车道键分组，since 是最后一次观测的 observedAt，证据是
//     最新的 10 次观测（按观测时刻升序；解除证据附在末尾）。第 248 批：runIds 与 projectSlugs
//     只列本轮的观测——同车道最近一次成功（state 为 completed，口径同 earliestSuccess）之后
//     的那些；已了结的取解除之前那一轮；算不出本轮起点（这一轮之前没有成功可指）时退回证据
//     里距最后一条观测 24 小时以内的那几条（最后一条观测本身一定保留），不把几个月前的老运行
//     拉回看板。
//   - failed：since 与证据是失败的终态时刻。
//   - worker_question（第 331b 批）：worker 按合同停手提问（终态 failed reason worker_question）——
//     进 decide，不设 24 小时年龄窗口（需要主控现在处理）；since 与证据是终态事件。它取代该运行
//     的 failed 事项：同一运行绝不也出现在 failed / expired / anomalies 里。
//   - silent / process_only：since 与证据是 quietSince。
//
// 第 238 批：主控在处理（handling）与已落地（不列）。三种事分开，不混在一个"等主控处理"里：
//   - 真在等：未了结、handling 为 null 的主控事项；
//   - 主控在处理：未了结，且（1）同一个 taskKey 里有一个 startedAt 晚于 since、并且**还挂着**的
//     "新动静"——更新的一轮工作还在跑，或它自己还挂着未了结的主控事项（第 240f 批：已打包、未裁决、
//     没落地的交付事实也算挂着——验证还在跑或验证失败都算，不等 60 分钟的待裁决提醒生成）；或一场还没结束的会审
//     （席位 / 审查续修还在跑；已经结束的席位与续修不算证据），或（2）交付提交是某个别的本地
//     分支头的祖先（快照 delivery.branches.mergedBranch，不含本运行的 wao/<runId>、也不含任何
//     wao/run_* 分支）。
//     两种证据都在时 merged_elsewhere 先说话。仓库读不出 → 两条 git 证据都无从谈起，
//     handling 按 newer_run 或 null 给，不当作"没收进去"（读模型给的 delivery.branches 是 null）。
//   - 已落地：交付提交已是**默认分支**头的祖先（delivery.branches.landed）、这次交付还没
//     裁决——不进 decide 任何一栏（历史页写"已落地 · 没记收下"，lead_preflight 单列一行）。
//     B 优先于 A：同时算"已落地"与"在处理"的按已落地处理。
//   上述两件事实都由快照给出（读模型现查 git），这里只做分组与比较。
//   counts.decide 只数真在等的那批（handling 为 null）；counts.anomalies 照旧数全部未了结
//   异常（失败本身仍是一条异常）。
//
// 解除与它的证据（evidence 里多出的那一条）：
//   - decided：delivery.acceptance.status 是 accepted / rejected，resolvedAt = decidedAt。
//   - superseded：supersededByRunId 非空，resolvedAt 取取代者的 decidedAt，取代者不在快照
//     里或它没有裁决时间就是 null（也就不进"已了结"栏）。
//   - reverify_passed：有效验证状态 passed 且复验链完成，resolvedAt = settledAt（复验完成
//     时它就是复验结果事件的时间）。种类记 verification_failed：能开复验链的原始验证只
//     可能是 failed（runDeliveryReverify 的前置条件），快照本身不留原始状态。
//   - later_success：同车道（额度事项）或同谱系 / retryOf（failed 事项）里，有运行在证据
//     时刻之后完成；多个取最早的那个，resolvedAt = 它的 terminalAt。failed 的"后续"
//     （解除用的后续成功，与未了结时的 followUp: exists）还要求后续运行在失败运行的
//     terminalAt 之后才开始（startedAt >= terminalAt）：并发跑着的兄弟运行不算后续。
//   - redispatched（第 242a 批）：会审失败席位所在的那场会审，有一条 follows 链（传递闭包）
//     指向它的后续会审，其中同名 agentId 的席位已答复（replied）且其运行 completed、结束在
//     这次失败之后。按"已经重发过并且答上了"了结（看板显示"已重发"）；第一个成功的后续
//     取最早完成的那个作证据。还在跑 / 又失败了 / 换了席位的跟进轮都不算。
//   - subject_settled：交付审查会审（组记录有 reviewedRunId）的席位失败之后，被审的那次
//     交付有了结论——自己的裁决 / 取代者的裁决 / 所在谱系已关闭，取严格晚于这次失败的最早一个。
//     证据给那次裁决 / 取代所属的运行（谱系关闭给根 runId）。方案会审不适用。
//   - answered（第 331b 批）：worker 提问被一个已启动的续修子运行答复了（快照行的
//     workerQuestion.answeredByRunId 非空——子运行把提问运行记为 parentRunId 或绑定的
//     run.session_reuse.priorRunId，取最早的一个）。resolvedAt = answeredAt（子运行自己的开始
//     时刻，读不出为 null），证据是那个子运行。worker_question 只认 answered 与 lineage_closed，
//     且 answered 优先。
//   - lineage_closed（第 238 批；第 244 批扩到交付类事项）：主控关掉了这条谱系——根转录里有
//     run.lineage_closed（`wao runs lineage-close`），谱系里各运行的 failed、以及要等裁决的交付类
//     事项（verification_failed / verification_unavailable、verification_pending、delivery_ambiguous、
//     consult_split、awaiting_decision）一并了结，resolvedAt = 那条事件的时间（根的运行 id 作证据）。
//     关线的意思是"这条线结束了，不再需要裁决"；席位自己就是谱系根时同样适用。
//     只了结关线之前就开始的轮次：这一轮的开始时间（startedAt，读不到就用事项自己的开始时间）
//     晚于关线事件、或两个时间都读不到的，不了结，事项照常显示（第 244 批续修）。
//     worker_question 同样认 lineage_closed（排在 answered 之后）。
//   同一事项多种解除并存时按上面的先后取第一种（lineage_closed 排最后）。
//   awaiting_decision 只认 decided、superseded 与 lineage_closed；consult_split 不认 reverify_passed。
//
// 第 242a 批、第 270 批：未收尾（expired，字段名沿用）——未了结的 failed 事项里，超出 24 小时
// 窗口的那些（含终态时刻读不出、说不清年龄的）不再凭空消失，也不占"等主控处理"：它们只进
// 返回值的 expired 栏，不进 decide / anomalies，不计入 counts。时间不能了结一条失败，只有事实
// 或主控带原因关线才能；这里换的只是它占不占那两栏。
//
// unknown 的来历（都不是"已了结"，也都不带 resolvedAt / resolution）：
//   - 交付类事项（awaiting_decision 除外，它本来就要求待裁决）：delivery.acceptance.status
//     读不到，或 supersessionUndeterminable 为真；
//   - awaiting_decision：supersessionUndeterminable 为真；或 settledAt 读不到（说不清等了
//     多久，照样列）；
//   - silent / process_only：quietSince 读不到；
//   - 额度事项：最后一次观测之后没有同车道的运行完成，且证据超过 6 小时（说不清现在是否
//     仍然耗尽）。
//   列入窗口（24 小时）按种类——不是所有种类都看年龄：
//   - failed 与额度事项的未了结项（open / unknown）按证据时刻列：证据在 24 小时内才列；
//   - 交付类与会审事项（consult_split、verification_failed / verification_unavailable、
//     verification_pending、delivery_ambiguous、awaiting_decision）不设年龄窗口：只要分支还在
//     （delivery.branchPresent === true）就列，收口 / 会审多老都不影响；worker_question 也不设
//     年龄窗口（未答复就一直在 decide，不进 expired）；
//   - silent / process_only 只看现时状态（活性不再是 silent / process_only 就消失）；
//   - resolved 一律按 resolvedAt 的 24 小时窗口列，与证据多老无关（25 小时前失败、
//     1 小时前有后续成功 → 只进"已了结"栏）。
//   时刻读不到就不在窗口内，事项不成立（交付类与会审事项不受年龄窗口限制）；failed 的未了结项
//   例外：时刻读不出的进了 expired，照样列（只是说不清年龄）。
//
// 交付类事项的前提（consult_split、三个交付验证类、awaiting_decision）：只看
// delivery.branchPresent === true 的运行。false 说明交付已回收，不再列（已了结的也不进
// "已了结"栏）；null（仓库不可观测）不列，但计入 counts.deliveryUnobservable，不当作 0。
// 验证还在跑（有效状态 pending）通常只计入 counts.verifying；超过 60 分钟还没有结果的那批
// 另列 verification_pending 事项（第 240f 批，见上），让这一轮有一行可找。
//
// 车道键：laneId，没有时回退 agentId（会审席没有 laneId）。两者都没有的额度证据成不了组，
// 事项不成立。额度事项按车道键跨项目分组（额度是车道的事，与项目无关）；projectSlugs 含
// 本轮观测所在的项目（会审所在项目与被审运行项目同理，见上）。
//
// silent / process_only 只有现时状态：活性一旦不是 silent / process_only，事项就从列表消失，
// 不进 resolved（快照里没有能重建"它曾经静默"的事实）。
//
// counts：全局一份、每个项目一份，字段相同——running（非终态）、starting、liveness（各活性
// 值的个数）、verifying、deliveryUnobservable、decide / anomalies 的 open 数与 unknown 数。
// 定不了项目的运行与事项只进全局。projects 按 slug 码元序。
//
// 同源的两个选择函数（接口的 DTO 白名单在服务层，这里只管范围与排序）：
//   - selectOwnerWorkers：Workers 页的默认范围 = 非终态 ∪ 挂着 open / unknown 交付或会审
//     事项的运行 ∪ 挂着未收尾 failed 事项的运行（第 242a 批）∪ 终态时刻在 24 小时内的；
//     按 startedAt 倒序（读不到的排最后）。
//     "挂着的事项"只算未了结的（额度、失败事项也算挂着）；"把运行带进范围"只算交付或会审
//     事项与未收尾的失败事项（历史页要能标"未收尾"）。给了 project 时，attentionIds 只列
//     projectSlugs 含该项目的未了结事项——与
//     /api/attention?project=X 同一筛选，不会"有 id 查不到"。卡片标题：续修运行
//     （lineageRootRunId 不是自己）用谱系根的标题作主标题、本轮标题作副标题；根不在快照里
//     （或根没有标题）就只用本轮标题。每行另带 taskKey（这一行属于哪件事，页面据此"一件事
//     一行"）与 reviewOf，派生见 ownerTaskFacts。
//   - ownerLanes：有运行在跑、或有未了结额度事项的车道各一行；额度摘要取 since 最晚的
//     那一件（同一时刻 quota_exhausted 在前）。额度事项分属 decide（quota_exhausted）与
//     anomalies（rate_limited）两栏，汇总两栏都读。
//
// 快照里还没有、所以这里给不出的事实（详情页那一批再补）：席位给出结论的时刻；
// 原始验证状态。父子边（parentRunId）不用来认后续——failed 的后续（后续成功与
// followUp）只按谱系根与 retryOf 认，且要在失败之后才开始。
//
// 架构契约：不 import src/commands/*、src/mcp/*、MCP SDK 或 zod。

import { OWNER_CONSULT_Q1_VALUES, OWNER_LIVENESS_VALUES } from "./ownerReadModel.js";
// 第 242a 批：会审失败席位被"跟进的一轮成功作答"了结（已重发）——follows 链的传递
// 闭包与 lead_preflight 的失败会审一行共用 consultFailures.js 的同一份派生。
import { consultFailureVerdict, consultFollowsDescendants } from "./consultFailures.js";
import { TERMINAL_STATES } from "../transcript.js";

/**
 * 等裁决：交付收口后待裁决超过这么久才列。这是给 Owner 的催办线，不是"交付在等裁决"的事实：
 * 12-08 实测（11 月起 642 次裁决）验证通过到裁决中位 22 分钟、87% 在 2 小时内；现在按 Owner 12-16
 * 定的 60 分钟取这个门槛（看板与 Lead 的"等 Lead 收口"提醒用同一个时钟）。
 * 要判断"这份交付是否还在等主控"，读交付本身（见 deliveryStillWithLead），不要读这条事项在不在。
 */
export const OWNER_ATTENTION_DECIDE_AFTER_MS = 60 * 60 * 1000;
/** 额度证据：最后一次观测之后这么久没有后续成功，就说不清现在是否仍然耗尽（待校准）。 */
export const OWNER_ATTENTION_CAPACITY_FRESH_MS = 6 * 60 * 60 * 1000;
/** 静默：非终态运行没有实质动作超过这么久才列（待校准）。 */
export const OWNER_ATTENTION_QUIET_AFTER_MS = 30 * 60 * 1000;
/** 额度事项的证据最多带最近这么多次观测（按观测时刻取最新的；解除证据另加一条）。 */
export const OWNER_ATTENTION_CAPACITY_EVIDENCE_MAX = 10;
/** 窗口：失败、额度观测、已了结、Workers 默认范围里的终态，都只看这么多时间以内的（待校准）。 */
export const OWNER_ATTENTION_WINDOW_MS = 24 * 60 * 60 * 1000;

export const OWNER_ATTENTION_DECIDE_KINDS = Object.freeze([
  "consult_split",
  "verification_failed",
  "verification_unavailable",
  "verification_pending",
  "delivery_ambiguous",
  "awaiting_decision",
  "worker_question",
  "quota_exhausted",
]);
// quota_exhausted 两栏都出现：值得拿主意（decide），同时计入异常（Owner 已定：车道限流或额度
// 用尽都计入 Alerts）。异常栏里的那一件是 decide 那件的镜像（id 为 capacity_alert:<车道键>）。
export const OWNER_ATTENTION_ANOMALY_KINDS = Object.freeze(["failed", "silent", "process_only", "rate_limited", "quota_exhausted"]);
/** 事项种类的闭集 = decide 栏的 + anomalies 栏的（quota_exhausted 两栏都有，只算一种）。 */
export const OWNER_ATTENTION_KINDS = Object.freeze([...new Set([...OWNER_ATTENTION_DECIDE_KINDS, ...OWNER_ATTENTION_ANOMALY_KINDS])]);
export const OWNER_ATTENTION_STATES = Object.freeze(["open", "unknown", "resolved"]);
export const OWNER_ATTENTION_RESOLUTIONS = Object.freeze([
  "decided", "superseded", "reverify_passed", "later_success", "lineage_closed",
  // 第 242a 批：会审失败席位被跟进的一轮成功作答（看板原因写"已重发"）。
  "redispatched",
  // 第 269 批：交付审查会审的失败席位跟着被审交付的结论了结（subject_settled）。
  "subject_settled",
  // 第 331b 批：worker 提问被已启动的续修子运行答复。
  "answered",
]);
/** failed 事项的后续：exists 有链到它的后续运行（followUpRuns 带各自当前状态）；none 有证据表明没有；unknown 证据不足。 */
export const OWNER_ATTENTION_FOLLOW_UPS = Object.freeze(["exists", "none", "unknown"]);
/** followUpRuns 至多带这么多个（最近开始的，按开始先后，最新的在最后）。 */
export const OWNER_ATTENTION_FOLLOW_UP_RUNS_MAX = 5;
/**
 * 第 238 批：参与"主控在处理"判定的主控事项——6 类交付 / 会审 decide 事项，加上 failed。
 * 额度事项（quota_exhausted）不是"等主控拍板"的事，不参与。
 */
export const OWNER_ATTENTION_HANDLING_KINDS = Object.freeze([
  "consult_split", "verification_failed", "verification_unavailable", "verification_pending", "delivery_ambiguous", "awaiting_decision", "worker_question", "failed",
]);
/** 主控在处理（handling.kind）的两种证据：更新的运行（evidence = runId）、别的本地分支（evidence = 分支名）。 */
export const OWNER_ATTENTION_HANDLING_EVIDENCE = Object.freeze(["newer_run", "merged_elsewhere"]);

/** 交付或会审事项：Workers 默认范围里，只有它们能把一个终态超过 24 小时的运行带进来
 *  （worker_question 不设年龄窗口，未答复时同样把运行带进列表）。 */
const DELIVERY_CONSULT_KINDS = new Set([
  "consult_split", "verification_failed", "verification_unavailable", "verification_pending", "delivery_ambiguous", "awaiting_decision", "worker_question",
]);
/** 额度码 → 事项种类（rate_limited 与 overloaded 同归 rate_limited）。 */
const CAPACITY_KINDS = new Map([
  ["quota_exhausted", "quota_exhausted"],
  ["rate_limited", "rate_limited"],
  ["overloaded", "rate_limited"],
]);
const CAPACITY_ITEM_KINDS = new Set(CAPACITY_KINDS.values());

// ===== 小工具 =====

/** 快照里的字符串字段；不是字符串（含 null / undefined）→ null。 */
const text = (value) => (typeof value === "string" ? value : null);
const nonEmptyText = (value) => {
  const s = text(value);
  return s !== null && s.length > 0 ? s : null;
};

/**
 * 第 331b 批：快照行上的 worker 提问事实（null = 不是提问行）。
 *   - workerQuestion 是对象 → { kind, answeredByRunId, answeredAt }；
 *   - workerQuestion 显式为 null → 不是提问；
 *   - 没有这个键（旧手工夹具）时，failure.category === "worker_question" 仍认作提问（未答复）。
 */
export function workerQuestionOf(run) {
  const raw = run?.workerQuestion;
  if (raw !== null && typeof raw === "object") {
    return {
      kind: nonEmptyText(raw.kind),
      answeredByRunId: nonEmptyText(raw.answeredByRunId),
      answeredAt: nonEmptyText(raw.answeredAt),
    };
  }
  if (raw !== null && raw !== undefined) return null;
  // 没有 workerQuestion 键（或旧形状给 null）但诊断类别是 worker_question：仍认作提问（未答复）。
  return run?.failure?.category === "worker_question"
    ? { kind: null, answeredByRunId: null, answeredAt: null }
    : null;
}

/** ISO 时刻 → epoch ms；读不出 → null。 */
function msOf(value) {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** 在窗口内：年龄（未来时间钳成 0，与读模型的 withinWindow 同口径）不超过窗口；时刻读不到 → false。 */
function withinWindow(atMs, now, windowMs) {
  return atMs !== null && Math.max(0, now - atMs) <= windowMs;
}

const slugOf = (run) => text(run.project?.slug);

/** 项目归属：去重、按码元序；不是字符串的丢弃（读不出项目的运行不凭空造一个项目）。 */
function projectSlugsOf(...slugs) {
  const out = new Set();
  for (const slug of slugs) if (typeof slug === "string") out.add(slug);
  return [...out].sort();
}

/** 车道键：laneId，没有时回退 agentId；两者都没有 → null。 */
export function ownerLaneKey(run) {
  const laneId = text(run?.laneId);
  if (laneId !== null && laneId.length > 0) return laneId;
  const agentId = text(run?.agentId);
  return agentId !== null && agentId.length > 0 ? agentId : null;
}

/**
 * 卡片标题：续修运行（lineageRootRunId 不是自己）用谱系根的标题作主标题、本轮标题作
 * 副标题；根不在快照里（或根没有标题）就只用本轮标题。第 335 批：续接的会审席（本场
 * 有 follows，consultBySeatRun 给的 round.number > 1）借首轮的标题作主标题、本轮自己的
 * 作副标题——首轮席位运行里第一个有标题的（同一车道者优先）；首轮不在快照里、或链断
 * 了/成环（rootSeatRunIds 为空）时没有可借的，只用本轮标题，与从前一致。谱系根的规则
 * 照旧优先。Workers 列表与单个 worker 详情（第 141 批）共用这一份，两边要给同一个答案
 * （seatByRun 都传 consultBySeatRun(snapshot) 的同一张表）。
 * @param {object} run — 快照里的运行行
 * @param {Map<string, object>} runsById — 快照里的运行（按 runId）
 * @param {Map<string, object>|null} [seatByRun] — consultBySeatRun 的结果（缺省不借首轮标题）
 * @returns {{title: string|null, subtitle: string|null}}
 */
export function ownerRunTitles(run, runsById, seatByRun = null) {
  const own = text(run.title);
  const rootId = text(run.lineageRootRunId);
  const rootTitle = rootId !== null && rootId !== run.runId ? text(runsById.get(rootId)?.title) : null;
  const firstTitle = rootTitle !== null || seatByRun === null ? null
    : firstRoundTitleOf(seatByRun.get(run.runId), runsById, ownerLaneKey(run));
  return { title: rootTitle ?? firstTitle ?? own, subtitle: rootTitle === null && firstTitle === null ? null : own };
}

/**
 * 首轮席位的标题（续接席借的）：首轮席位运行里第一个有标题的，同一车道者优先；没有 → null。
 * seat 是 consultBySeatRun 里本席自己的条目：只有续接轮（round.number > 1）才借，
 * rootSeatRunIds 是首轮全部席位的运行 id（链断了/成环时为空，即没有可借的）。
 */
function firstRoundTitleOf(seat, runsById, laneKey) {
  if (seat === null || seat === undefined || !Number.isInteger(seat.round?.number) || seat.round.number <= 1) return null;
  const rootSeatRunIds = Array.isArray(seat.rootSeatRunIds) ? seat.rootSeatRunIds : [];
  let fallback = null;
  for (const runId of rootSeatRunIds) {
    const seatRun = runsById.get(runId);
    const title = text(seatRun?.title);
    if (title === null) continue;
    if (ownerLaneKey(seatRun) === laneKey) return title;
    if (fallback === null) fallback = title;
  }
  return fallback;
}

/** 事件号：快照里记下的 seq（正整数）；读不到（旧转录、没有这项事实）就是 null，不编造。 */
const seqValue = (seq) => (Number.isInteger(seq) && seq > 0 ? seq : null);

/** 一条证据：时间点 at 与它所取事件的事件号 seq（读不到为 null）。 */
const evidenceOf = (runId, at, seq = null) => ({ runId, at: text(at), seq: seqValue(seq) });

/**
 * 会审几席"已到"：已到终态**且**收到了答复——席位的运行状态与答复各自独立，不用一项代替
 * 另一项（完成但没有答复不算，失败但有答复算）。单个 worker 详情的会审轴
 * （ownerWorkerDetail.consultAxis）与 Workers 行上的会审摘要共用这一个口径。
 */
export function consultSeatsArrived(seats) {
  return (Array.isArray(seats) ? seats : []).filter((seat) => TERMINAL_STATES.includes(seat?.runState) && seat?.replied === true).length;
}

function requireNow(now) {
  if (!Number.isFinite(now)) {
    throw new TypeError("ownerAttention: now must be a finite epoch ms");
  }
}

/** 按 since 从早到晚（等得最久的在前），读不到的排最后；同一时刻按 id。 */
function bySince(a, b) {
  const left = msOf(a.since);
  const right = msOf(b.since);
  if (left !== right) return left === null ? 1 : right === null ? -1 : left - right;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** 按证据时刻从早到晚；同一时刻按 runId。 */
function byEvidenceAt(a, b) {
  if (a.atMs !== b.atMs) return a.atMs - b.atMs;
  return a.run.runId < b.run.runId ? -1 : a.run.runId > b.run.runId ? 1 : 0;
}

// ===== 解除证据 =====

/** 已裁决：acceptance.status 是 accepted / rejected。 */
function decisionOf(runId, acceptance) {
  return {
    resolution: "decided",
    resolvedAt: text(acceptance.decidedAt),
    evidence: evidenceOf(runId, acceptance.decidedAt, acceptance.decidedSeq),
  };
}

/** 已被取代：resolvedAt 取取代者的裁决时间，取代者不在快照里就是 null。 */
function supersessionOf(run, runsById) {
  const by = text(run.supersededByRunId);
  if (by === null) return null;
  const acceptance = runsById.get(by)?.delivery?.acceptance;
  return { resolution: "superseded", resolvedAt: text(acceptance?.decidedAt), evidence: evidenceOf(by, acceptance?.decidedAt, acceptance?.decidedSeq) };
}

/**
 * 主控是否已关掉这一轮所在的谱系（快照把根转录里 run.lineage_closed 的时间给到谱系里每一轮）。
 * 关线就是"这条线结束了，不再需要裁决"；交付轴（ownerWorkerDetail 的 awaitingDecision）共用这一份。
 */
export function isLineageClosed(run) {
  return msOf(text(run?.lineageClosedAt)) !== null;
}

/**
 * 谱系已关 → failed 与要等裁决的交付类事项一并了结，resolvedAt 取关线事件的时间，证据引用谱系根。
 * 排在所有已有的解除方式之后：关线之前已经裁决 / 被取代 / 复验通过的照旧按各自的方式记。
 */
function lineageCloseOf(run) {
  if (!isLineageClosed(run)) return null;
  const at = text(run.lineageClosedAt);
  return {
    resolution: "lineage_closed",
    resolvedAt: at,
    evidence: evidenceOf(text(run?.lineageRootRunId) ?? run.runId, at),
  };
}

const isDecided = (acceptance) => acceptance?.status === "accepted" || acceptance?.status === "rejected";

/**
 * 一轮工作的交付是否还在主控手上：有交付提交、分支没有消失（读不出不当作消失），而且还没裁决、没被
 * 后续轮取代、谱系没关、也没落地；验证在跑、失败或收口判不出都算。中途断掉、没打成包的不算——没有
 * 东西可裁决。看板"主控在处理"与未收尾清单的 next 共用这一份。
 */
export function deliveryStillWithLead(run) {
  const delivery = run?.delivery;
  if (delivery === null || delivery === undefined) return false;
  if (delivery.branchPresent === false) return false; // 分支被收回：没有可等的交付
  if (isDecided(delivery.acceptance)) return false; // 已裁决（含被拒收）
  if (text(run?.supersededByRunId) !== null || run?.superseded === true) return false; // 后面的一轮取代了它
  if (isLineageClosed(run)) return false; // 谱系已关：这条线结束了
  if (delivery.branches?.landed === true) return false; // 已落地：主控已经收下，只差补记
  return text(delivery.commit) !== null;
}

/**
 * 候选运行里，在 afterMs 之后完成的最早一个（state 为 completed 且 terminalAt 更晚）。
 * 没有就 null。
 */
function earliestSuccess(runs, isCandidate, afterMs) {
  let best = null;
  for (const other of runs) {
    if (other.state !== "completed" || !isCandidate(other)) continue;
    const atMs = msOf(other.terminalAt);
    if (atMs === null || atMs <= afterMs) continue;
    if (best === null || atMs < best.atMs || (atMs === best.atMs && other.runId < best.run.runId)) best = { run: other, atMs };
  }
  return best === null
    ? null
    : { resolution: "later_success", resolvedAt: text(best.run.terminalAt), evidence: evidenceOf(best.run.runId, best.run.terminalAt, best.run.terminalSeq) };
}

/**
 * 第 248 批：额度事项本轮观测的起点——同一车道上最近一次成功完成（state 为 completed、
 * terminalAt 读得出）的时刻，"成功"与 earliestSuccess 同一套口径。只认在最后一条观测之前
 * 完成的：完成在观测之后的那一次就是解除证据，不属于这一轮（已了结的事项因此取解除之前那一轮）。
 * 没有这样的成功（这一轮之前没有成功可指），或成功时刻都读不出时返回 null。
 */
function lastLaneSuccessMs(runs, laneKey, beforeMs) {
  let bestMs = null;
  for (const other of runs) {
    if (other.state !== "completed" || ownerLaneKey(other) !== laneKey) continue;
    const atMs = msOf(other.terminalAt);
    if (atMs === null || atMs >= beforeMs) continue;
    if (bestMs === null || atMs > bestMs) bestMs = atMs;
  }
  return bestMs;
}

/** failed 事项的后续：同一谱系（lineageRootRunId 相同）或 retryOf 指向它。 */
function isFollowUp(other, run) {
  const sameLineage = typeof run.lineageRootRunId === "string" && other.lineageRootRunId === run.lineageRootRunId;
  return (sameLineage || other.retryOf === run.runId) && other.runId !== run.runId;
}

/**
 * failed 事项的后续成功候选：先得是后续运行，且它是在失败之后才开始
 * （startedAt >= 失败的 terminalAt）——并发跑着的兄弟运行不算解除；开始时刻读不到、
 * 或失败时刻读不到（确认不了"之后"），都不算。
 */
function isLaterFollowUp(other, failed, failedAtMs) {
  if (failedAtMs === null || !isFollowUp(other, failed)) return false;
  const startedMs = msOf(other.startedAt);
  return startedMs !== null && startedMs >= failedAtMs;
}

/**
 * failed 事项的后续：只认链到它的运行（同谱系 lineageRootRunId 或 retryOf），且要在失败之后才开始。
 *   - exists：有这样的运行。followUpRuns 列出它们（按开始先后，至多 OWNER_ATTENTION_FOLLOW_UP_RUNS_MAX 个，
 *     最新的在最后），每个带当前 state——运行中、失败、停止等都只是状态，不是"有没有"的区别。
 *   - none：证据表明没有——快照里每个运行都读得出、没有谱系声明冲突的运行（否则读不出的那个可能就是
 *     后续）、失败运行自己的谱系根已知（否则认不出谁链到它）、链到它的运行开始时刻都读得出（否则
 *     确认不了先后）。这是"没有链到它的后续"的证据，不是"没人再派过同一件事"。
 *   - unknown：以上缺一条。
 * 后续成功的情形走 earliestSuccess（事项已了结），不在这里。
 */
function followUpsOf(runs, run, failedAtMs, censusComplete) {
  const linked = runs.filter((other) => isFollowUp(other, run));
  const later = linked
    .filter((other) => isLaterFollowUp(other, run, failedAtMs))
    .sort((a, b) => msOf(a.startedAt) - msOf(b.startedAt) || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));
  if (later.length > 0) {
    return {
      followUp: "exists",
      followUpRuns: later.slice(-OWNER_ATTENTION_FOLLOW_UP_RUNS_MAX).map((other) => ({ runId: other.runId, state: text(other.state) })),
    };
  }
  const provable = censusComplete && text(run.lineageRootRunId) !== null && linked.every((other) => msOf(other.startedAt) !== null);
  return { followUp: provable ? "none" : "unknown", followUpRuns: [] };
}

/**
 * 组装一条事项。resolution 为 null 就是未了结（state 取传入的 open / unknown）；否则是
 * resolved，带上 resolvedAt / resolution，证据末尾追加解除证据。extra 是该种类自己的字段。
 */
function makeItem(fields, resolution, extra) {
  const resolved = resolution !== null;
  const item = {
    id: fields.id,
    kind: fields.kind,
    state: resolved ? "resolved" : fields.state,
    runIds: fields.runIds,
    projectSlugs: fields.projectSlugs,
    since: fields.since,
    evidence: resolved ? [...fields.evidence, resolution.evidence] : fields.evidence,
  };
  // 交付类事项带当前交付提交（取自快照里绑定的交付事实；确定不了就是 null）。
  if (fields.commit !== undefined) item.commit = fields.commit;
  if (resolved) {
    item.resolvedAt = resolution.resolvedAt;
    item.resolution = resolution.resolution;
  }
  return extra === undefined ? item : { ...item, ...extra };
}

// ===== 事项推导 =====

function emptyCounts() {
  return {
    running: 0,
    starting: 0,
    liveness: Object.fromEntries(OWNER_LIVENESS_VALUES.map((value) => [value, 0])),
    verifying: 0,
    deliveryUnobservable: 0,
    decide: { open: 0, unknown: 0 },
    anomalies: { open: 0, unknown: 0 },
  };
}

/**
 * 从一份快照推导三栏事项与计数。纯函数，零 I/O；不改动传入的快照。
 *
 * @param {object} snapshot — ownerReadModel.snapshot({ now }) 的返回值
 * @param {{now: number}} options — 与出那份快照同一个 now（epoch ms）
 * @returns {{decide: object[], anomalies: object[], resolved: object[], expired: object[], counts: object}}
 *   decide / anomalies 只含未了结的（open 与 unknown），各按 since 从早到晚；resolved 是
 *   各类里 state === resolved 且 resolvedAt 在 24 小时内的，按 resolvedAt 倒序；
 *   expired（第 242a / 270 批）是过了 24 小时窗口仍未了结的 failed 事项（含年龄读不出的；
 *   不进前两栏与计数），按 since 从早到晚。counts 另有 projects：按 slug 码元序的数组，
 *   每项 { slug, …与全局相同的计数字段 }。
 */
export function deriveOwnerAttention(snapshot, { now } = {}) {
  requireNow(now);
  const runs = Array.isArray(snapshot?.runs) ? snapshot.runs : [];
  const consults = Array.isArray(snapshot?.consults) ? snapshot.consults : [];
  const runsById = new Map(runs.map((run) => [run.runId, run]));
  // 快照是否"读得全"：没有读不出的运行、没有谱系声明冲突的运行——"没有后续"的证据要以此为前提。
  const censusComplete = runs.every((run) => run.availability === "ok" && run.lineageRootConflict !== true);
  // 第 238 批：这两栏在补"主控在处理"时整份重建（已落地的主控事项不留下），所以是 let。
  let decide = [];
  let anomalies = [];
  /** 第 242a 批：过了 24 小时窗口、仍未了结的 failed 事项（只有历史页列它们）。 */
  let expired = [];
  const counts = emptyCounts();
  // slug → { slug, …计数字段 }。快照的项目行先各建一份（没有运行的也如实是 0）。
  const projectCounts = new Map();
  for (const project of Array.isArray(snapshot?.projects) ? snapshot.projects : []) {
    if (typeof project?.slug === "string") projectCounts.set(project.slug, { slug: project.slug, ...emptyCounts() });
  }
  /** 某个项目的计数；slug 读不到 → null（只进全局）。 */
  const countsFor = (slug) => {
    if (typeof slug !== "string") return null;
    let entry = projectCounts.get(slug);
    if (entry === undefined) {
      entry = { slug, ...emptyCounts() };
      projectCounts.set(slug, entry);
    }
    return entry;
  };
  // 两处都加一：全局与该项目（有的话）。
  const bump = (project, key) => {
    counts[key] += 1;
    if (project !== null) project[key] += 1;
  };
  const bumpLiveness = (project, value) => {
    counts.liveness[value] += 1;
    if (project !== null) project.liveness[value] += 1;
  };

  /** 额度观测分组：kind + 车道键 → { kind, laneKey, observations: [{ run, atMs }] }。 */
  const capacityGroups = new Map();
  // 第 242a 批：失败席位 → 它所在的那场会审；follows 链的传递闭包（"已重发"了结用）。
  const consultById = new Map();
  const consultOfSeatRun = new Map();
  for (const consult of consults) {
    const consultId = text(consult?.consultId);
    if (consultId !== null && !consultById.has(consultId)) consultById.set(consultId, consult);
    for (const seat of Array.isArray(consult?.seats) ? consult.seats : []) {
      if (typeof seat?.runId === "string" && !consultOfSeatRun.has(seat.runId)) {
        consultOfSeatRun.set(seat.runId, { consult, seat });
      }
    }
  }
  const consultDescendants = consultFollowsDescendants(consults);
  /**
   * 第 242a 批：失败席位所在会审的**成功跟进轮**——follows 链（传递闭包，环已排除）里
   * 有一场后发会审，其中同名 agentId 的席位已答复（replied），其绑定运行 completed 且
   * 在这次失败之后才结束；多个取最早。判定本体是 consultFailures.consultFailureVerdict
   * （与 lead_preflight 共用同一份时间先后 + 谱系关闭条件）。成立时按 redispatched
   * （"已重发"）了结；谱系关闭那一支照旧由下面自己的 lineageClosed 表示。
   */
  const redispatchSuccessOf = (run, failedAtMs) => {
    const origin = consultOfSeatRun.get(run.runId);
    if (origin === undefined) return null;
    const originId = text(origin.consult?.consultId);
    const seatAgent = text(origin.seat?.agentId);
    const later = originId === null ? undefined : consultDescendants.get(originId);
    if (seatAgent === null || later === undefined) return null;
    const followUps = [];
    for (const laterId of later) {
      const consult = consultById.get(laterId);
      if (consult === undefined) continue;
      for (const seat of Array.isArray(consult.seats) ? consult.seats : []) {
        if (text(seat?.agentId) !== seatAgent) continue;
        const seatRun = runsById.get(text(seat?.runId));
        if (seatRun === undefined) continue;
        followUps.push({
          runId: seatRun.runId,
          completed: seatRun.state === "completed",
          answered: seat.replied === true,
          terminalAtMs: msOf(seatRun.terminalAt),
          terminalAt: text(seatRun.terminalAt),
          terminalSeq: seatRun.terminalSeq,
        });
      }
    }
    const verdict = consultFailureVerdict({ failedAtMs, followUps });
    if (verdict === null || verdict.resolution !== "redispatched") return null;
    return {
      resolution: "redispatched",
      resolvedAt: verdict.resolvedAt,
      evidence: evidenceOf(verdict.runId, verdict.resolvedAt, verdict.seq),
    };
  };
  /**
   * 交付审查会审的失败席位：被审运行"已有结论"的候选时刻——自己被裁决、被取代者的裁决、
   * 所在谱系已关闭（都在快照里，不读盘）。只列成立的那些；时间比较与取舍在
   * consultFailureVerdict 里（与 preflight 同一份）。方案会审没有 reviewedRunId → 空清单。
   */
  const subjectConclusionsOf = (run) => {
    const origin = consultOfSeatRun.get(run.runId);
    if (origin === undefined) return [];
    const reviewedRunId = text(origin.consult?.reviewedRunId);
    if (reviewedRunId === null || reviewedRunId.length === 0) return [];
    const subject = runsById.get(reviewedRunId);
    if (subject === undefined) return [];
    const conclusions = [];
    const acceptance = subject.delivery?.acceptance;
    if (isDecided(acceptance)) conclusions.push(evidenceOf(subject.runId, acceptance.decidedAt, acceptance.decidedSeq));
    const supersededBy = text(subject.supersededByRunId);
    if (supersededBy !== null) {
      const successorAcceptance = runsById.get(supersededBy)?.delivery?.acceptance;
      conclusions.push(evidenceOf(supersededBy, successorAcceptance?.decidedAt, successorAcceptance?.decidedSeq));
    }
    const lineageClosedAt = text(subject.lineageClosedAt);
    if (lineageClosedAt !== null) {
      conclusions.push(evidenceOf(text(subject.lineageRootRunId) ?? subject.runId, lineageClosedAt));
    }
    return conclusions;
  };
  /** 被审交付已了结（subject_settled）的解除证据；不成立 → null。 */
  const subjectSettledOf = (run, failedAtMs) => {
    const verdict = consultFailureVerdict({
      failedAtMs,
      followUps: [],
      subjectConclusions: subjectConclusionsOf(run),
    });
    if (verdict === null || verdict.resolution !== "subject_settled") return null;
    return {
      resolution: "subject_settled",
      resolvedAt: verdict.resolvedAt,
      evidence: evidenceOf(verdict.runId, verdict.resolvedAt, verdict.seq),
    };
  };
  // 额度事项落栏：quota_exhausted 值得拿主意（decide）；限流 / 上游过载是异常（anomalies）。
  const capacityListFor = (kind) => (kind === "quota_exhausted" ? decide : anomalies);
  /** quota_exhausted 在异常栏里的镜像件（不进 resolved，不重复列已了结）。 */
  const mirrors = new Set();

  for (const run of runs) {
    const project = countsFor(slugOf(run));

    // —— 计数 ——
    if (run.terminal === false) bump(project, "running");
    if (run.stage === "starting") bump(project, "starting");
    bumpLiveness(project, OWNER_LIVENESS_VALUES.includes(run.liveness) ? run.liveness : "unknown");

    // —— 交付类事项（前提：分支还在）——
    const delivery = run.delivery;
    const question = workerQuestionOf(run);
    if (delivery !== null && delivery.branchPresent === null) bump(project, "deliveryUnobservable");
    if (delivery !== null && delivery.branchPresent === true) {
      const verification = delivery.verification;
      const effective = text(verification?.status);
      const acceptance = delivery.acceptance;
      const acceptanceStatus = text(acceptance?.status);
      const decided = isDecided(acceptance);
      const settledAt = text(delivery.settledAt);
      if (effective === "pending") bump(project, "verifying");

      const reverifyPassed = effective === "passed" && verification.reverify?.status === "complete";
      // 第 244 批：谱系已关 → 要等裁决的交付类事项一并了结；已有的解除方式优先，它排最后。
      const decidedOrSuperseded = decided
        ? decisionOf(run.runId, acceptance)
        : supersessionOf(run, runsById);
      const lineageClosed = lineageCloseOf(run);
      const verificationResolution = reverifyPassed
        ? { resolution: "reverify_passed", resolvedAt: settledAt, evidence: evidenceOf(run.runId, settledAt, delivery.settledSeq) }
        : decidedOrSuperseded ?? lineageClosed;
      // 解除不了、也确认不了"仍未解除"：裁决状态读不到，或"是否已被取代"没能判定。
      const unresolvedUnknown = acceptanceStatus === null || run.supersessionUndeterminable === true;
      const base = { runIds: [run.runId], projectSlugs: projectSlugsOf(slugOf(run)), commit: text(delivery.commit) };

      if (effective === "failed" || effective === "unavailable" || reverifyPassed) {
        const kind = effective === "unavailable" ? "verification_unavailable" : "verification_failed";
        decide.push(makeItem({
          ...base,
          id: `${kind}:${run.runId}`,
          kind,
          state: unresolvedUnknown ? "unknown" : "open",
          since: settledAt,
          // 复验通过的：原始失败那条事件的时刻快照里没有，证据只留复验结果这一条。
          evidence: reverifyPassed ? [] : [evidenceOf(run.runId, settledAt, delivery.settledSeq)],
        }, verificationResolution));
      }

      const settlement = delivery.settlement;
      // 没有交付记录（commit 与 ambiguous 都读不出）的失败 / 中止运行不算交付事项：
      // 真实存储里隔离时建的分支没回收，收口判定一直 ambiguous，但它们从未交出东西。
      const hasDeliveryRecord = text(delivery.commit) !== null || delivery.ambiguous === true;
      if (hasDeliveryRecord && (settlement?.status === "undeterminable" || settlement?.reason === "terminal_delivery_ambiguous")) {
        decide.push(makeItem({
          ...base,
          id: `delivery_ambiguous:${run.runId}`,
          kind: "delivery_ambiguous",
          state: unresolvedUnknown ? "unknown" : "open",
          since: text(run.terminalAt),
          evidence: [evidenceOf(run.runId, run.terminalAt, run.terminalSeq)],
        }, reverifyPassed ? verificationResolution : decidedOrSuperseded ?? lineageClosed));
      }

      if (settlement?.status === "settled" && settlement?.reason === "delivery_settled" && (acceptanceStatus === "pending" || decided)) {
        const resolution = decidedOrSuperseded ?? lineageClosed;
        // "等了多久"算到解除那一刻：仍待裁决算到现在，已解除的算到 resolvedAt。
        const settledMs = msOf(settledAt);
        const untilMs = resolution === null ? now : msOf(resolution.resolvedAt);
        const waitedMs = settledMs === null || untilMs === null ? null : untilMs - settledMs;
        // 仍待裁决而收口时刻读不到的说不清等了多久，照样列（unknown）；已解除而说不清它
        // 等过多久的，不进"已了结"栏。
        const raised = waitedMs === null ? resolution === null && settledMs === null : waitedMs > OWNER_ATTENTION_DECIDE_AFTER_MS;
        if (raised) {
          decide.push(makeItem({
            ...base,
            id: `awaiting_decision:${run.runId}`,
            kind: "awaiting_decision",
            state: run.supersessionUndeterminable === true || settledMs === null ? "unknown" : "open",
            since: settledAt,
            evidence: [evidenceOf(run.runId, settledAt, delivery.settledSeq)],
          }, resolution));
        }
      }

      // —— 第 240f 批（sol 必改 4）：交付已打包、验证长期不出结果 ——
      // 这种交付既不"失败"也不"收口"，本来没有任何事项；运行终态一过 24 小时，它连默认列表都不在——
      // 新一轮会从看板上消失（旧一轮的事项却还在"主控在处理"）。超过主控宽限（与"等裁决"同一条
      // 60 分钟）还没有验证结果，就列成一条 decide 事项：这一轮因此有一行可找，带上它的等待时长与"验证中"。
      const endedMs = msOf(run.terminalAt);
      const verificationPendingTooLong = effective === "pending" && !decided
        && text(delivery.commit) !== null
        && delivery.branches?.landed !== true
        && endedMs !== null
        && now - endedMs > OWNER_ATTENTION_DECIDE_AFTER_MS;
      if (verificationPendingTooLong) {
        decide.push(makeItem({
          ...base,
          id: `verification_pending:${run.runId}`,
          kind: "verification_pending",
          state: unresolvedUnknown ? "unknown" : "open",
          since: text(run.terminalAt),
          evidence: [evidenceOf(run.runId, run.terminalAt, run.terminalSeq)],
        }, supersessionOf(run, runsById) ?? lineageClosed));
      }
    }

    // —— worker_question（第 331b 批）：worker 停手提问，需要主控现在处理 ——
    // 进 decide、不设 24 小时年龄窗口；取代同一运行的 failed 事项（下面不再建 failed）。
    // 解除顺序：answered（已启动的续修子运行答复）先，lineage_closed 后。
    if (question !== null) {
      const answered = question.answeredByRunId === null
        ? null
        : {
          resolution: "answered",
          resolvedAt: question.answeredAt,
          evidence: evidenceOf(question.answeredByRunId, question.answeredAt),
        };
      const resolution = answered ?? lineageCloseOf(run);
      const extra = { questionKind: question.kind };
      if (resolution === null) extra.handling = null;
      decide.push(makeItem({
        id: `worker_question:${run.runId}`,
        kind: "worker_question",
        state: "open",
        runIds: [run.runId],
        projectSlugs: projectSlugsOf(slugOf(run)),
        since: text(run.terminalAt),
        evidence: [evidenceOf(run.runId, run.terminalAt, run.terminalSeq)],
      }, resolution, extra));
    }

    // —— failed ——
    // 列入窗口：未了结的按失败时刻在 24 小时内列；已了结的按 resolvedAt 在 24 小时内列，
    // 与失败多老无关（25 小时前失败、1 小时前有后续成功 → 进"已了结"栏）。
    const failedAtMs = msOf(run.terminalAt);
    if (run.state === "failed" && question === null) {
      const success = failedAtMs === null
        ? null
        : earliestSuccess(runs, (other) => isLaterFollowUp(other, run, failedAtMs), failedAtMs);
      // 第 242a 批：失败席位被跟进的一轮成功作答 → "已重发"（redispatched）。
      const redispatch = redispatchSuccessOf(run, failedAtMs);
      // 第 269 批：交付审查会审的席位失败后，被审的那次交付已经有了结论 → 失败跟着了结
      // （subject_settled）。排在"自己的裁决"之后、"谱系关闭"之前。
      const subjectSettled = subjectSettledOf(run, failedAtMs);
      const acceptance = delivery?.acceptance ?? null;
      // 第 238 批：主控关掉了这条谱系（根转录里的 run.lineage_closed）→ failed 事项了结，
      // resolvedAt 取那条事件的时间。已有解除方式（后续成功、裁决、被审交付已了结）先说话，
      // 它排最后。
      const lineageClosed = lineageCloseOf(run);
      const resolution = success !== null
        ? success
        : redispatch !== null ? redispatch
          : isDecided(acceptance) ? decisionOf(run.runId, acceptance)
            : subjectSettled ?? lineageClosed;
      // 第 242a / 270 批：未了结、又不在 24 小时窗口里的 failed 事项（终态时刻读不出、说不清
      // 年龄的也算）只进 expired——"等主控处理"一栏照旧只列窗口内的。时间不能了结失败。
      const listed = resolution === null ? withinWindow(failedAtMs, now, OWNER_ATTENTION_WINDOW_MS) : withinWindow(msOf(resolution.resolvedAt), now, OWNER_ATTENTION_WINDOW_MS);
      const extra = {
        // 失败原因只给闭集码；快照里没有这一项（读不出的运行）就是 null。
        failure: run.failure === null || run.failure === undefined ? null : { category: text(run.failure.category), code: text(run.failure.code) },
      };
      const item = () => {
        if (resolution === null) {
          // followUp 只对未了结的失败有意义：见 followUpsOf（有后续 / 有证据没有后续 / 证据不足）。
          Object.assign(extra, followUpsOf(runs, run, failedAtMs, censusComplete));
        }
        return makeItem({
          id: `failed:${run.runId}`,
          kind: "failed",
          state: "open",
          runIds: [run.runId],
          projectSlugs: projectSlugsOf(slugOf(run)),
          since: text(run.terminalAt),
          evidence: [evidenceOf(run.runId, run.terminalAt, run.terminalSeq)],
        }, resolution, extra);
      };
      if (listed) anomalies.push(item());
      else if (resolution === null) expired.push(item());
    }

    // —— silent / process_only（只有现时状态）——
    if (run.terminal === false && (run.liveness === "silent" || run.liveness === "process_only")) {
      const quietMs = msOf(run.quietSince);
      if (quietMs === null || now - quietMs > OWNER_ATTENTION_QUIET_AFTER_MS) {
        anomalies.push({
          id: `${run.liveness}:${run.runId}`,
          kind: run.liveness,
          state: quietMs === null ? "unknown" : "open",
          runIds: [run.runId],
          projectSlugs: projectSlugsOf(slugOf(run)),
          since: text(run.quietSince),
          evidence: [evidenceOf(run.runId, run.quietSince, run.quietSinceSeq)],
        });
      }
    }

    // —— 额度观测：先收集（不限 24 小时——已了结的事项按 resolvedAt 进窗口），循环后
    //    按车道键分组。观测时刻读不到或没有车道键的成不了组。
    const kind = run.capacity === null || run.capacity === undefined ? undefined : CAPACITY_KINDS.get(run.capacity.code);
    const laneKey = ownerLaneKey(run);
    const observedAtMs = msOf(run.capacity?.observedAt);
    if (kind !== undefined && laneKey !== null && observedAtMs !== null) {
      const key = `${kind}\u0000${laneKey}`;
      if (!capacityGroups.has(key)) capacityGroups.set(key, { kind, laneKey, observations: [] });
      capacityGroups.get(key).observations.push({ run, atMs: observedAtMs });
    }
  }

  // —— consult_split：挂在被审运行上 ——
  for (const consult of consults) {
    if (typeof consult.reviewedRunId !== "string" || consult.q1Declared !== true) continue;
    // 判定只看 Q1：给了结论的席位才参与（Q1 为 null 的不参与）。证据只列得出可指的席位运行。
    const verdicts = Array.isArray(consult.seats)
      ? consult.seats.filter((seat) => OWNER_CONSULT_Q1_VALUES.includes(seat?.q1))
      : [];
    const split = new Set(verdicts.map((seat) => seat.q1)).size >= 2 || verdicts.some((seat) => seat.q1 === "FIX_FIRST");
    const reviewed = runsById.get(consult.reviewedRunId);
    if (!split || reviewed === undefined || reviewed.delivery?.branchPresent !== true) continue;
    const acceptance = reviewed.delivery.acceptance;
    // 第 244 批：被审运行的谱系已关 → 会审分裂一并了结；已有的解除方式优先。
    const resolution = isDecided(acceptance)
      ? decisionOf(reviewed.runId, acceptance)
      : supersessionOf(reviewed, runsById) ?? lineageCloseOf(reviewed);
    decide.push(makeItem({
      id: `consult_split:${text(consult.projectSlug) ?? ""}:${text(consult.consultId) ?? ""}`,
      kind: "consult_split",
      state: text(acceptance?.status) === null || reviewed.supersessionUndeterminable === true ? "unknown" : "open",
      runIds: [reviewed.runId],
      projectSlugs: projectSlugsOf(text(consult.projectSlug), slugOf(reviewed)),
      since: text(consult.createdAt),
      evidence: verdicts
        .filter((seat) => typeof seat.runId === "string")
        .map((seat) => evidenceOf(seat.runId, runsById.get(seat.runId)?.terminalAt, runsById.get(seat.runId)?.terminalSeq)),
      commit: text(reviewed.delivery.commit),
    }, resolution, {
      // 牵涉的 worker = 被审运行（runIds）+ 会审的全部席位运行（不论给没给结论；证据只列给了结论的）。
      seatRunIds: [...new Set((Array.isArray(consult.seats) ? consult.seats : []).map((seat) => seat?.runId).filter((id) => typeof id === "string"))],
    }));
  }

  // —— 额度事项：每组取最后一次观测；窗口按解除与否分别看 ——
  for (const { kind, laneKey, observations } of capacityGroups.values()) {
    let latest = observations[0];
    for (const observation of observations) if (observation.atMs >= latest.atMs) latest = observation;
    const resolution = earliestSuccess(runs, (other) => ownerLaneKey(other) === laneKey, latest.atMs);
    // 未了结：按最后一次证据的 24 小时窗口；已了结：按 resolvedAt 的窗口，与证据多老无关。
    const listed = resolution === null
      ? withinWindow(latest.atMs, now, OWNER_ATTENTION_WINDOW_MS)
      : withinWindow(msOf(resolution.resolvedAt), now, OWNER_ATTENTION_WINDOW_MS);
    if (!listed) continue;
    // 第 248 批：runIds / projectSlugs 只列本轮的观测——同一车道上最近一次成功之后的那批。
    // 已了结的事项里，解除那次成功在最后一条观测之后，不在本轮起点里（见 lastLaneSuccessMs）。
    // 算不出本轮从哪里开始（没有成功可作起点）时，只取距最后一条观测 24 小时以内的观测（第 248b 批：
    // 最后一条观测本身差 0，一定保留，所以本轮不会为空），再按观测时刻只留最近的
    // OWNER_ATTENTION_CAPACITY_EVIDENCE_MAX 条——与第 248 批"退回证据那几条"逐条一致，
    // 更不把几个月前的老运行拉回看板。since、window、解除方式都不动。
    const roundStartMs = lastLaneSuccessMs(runs, laneKey, latest.atMs);
    let roundObservations;
    if (roundStartMs === null) {
      const windowed = observations.filter((observation) => withinWindow(observation.atMs, latest.atMs, OWNER_ATTENTION_WINDOW_MS));
      const kept = new Set(windowed.slice().sort(byEvidenceAt).slice(-OWNER_ATTENTION_CAPACITY_EVIDENCE_MAX));
      // 第 248b 批：最后一条观测永远在本轮里（本轮不会为空；同一毫秒的观测再多也一样）。
      kept.add(latest);
      // 保持观测在快照里的原有顺序（runIds 的次序不因收窄而变）。
      roundObservations = observations.filter((observation) => kept.has(observation));
    } else {
      roundObservations = observations.filter((observation) => observation.atMs > roundStartMs);
    }
    // 第 250 批：证据也只取本轮（按观测时刻升序，最多 OWNER_ATTENTION_CAPACITY_EVIDENCE_MAX 条）——
    // 几个月前的老观测不再进 Copy for the Lead 的引用；已了结时解除证据由 makeItem 追加在末尾。
    const evidenceObservations = roundObservations
      .slice()
      .sort(byEvidenceAt)
      .slice(-OWNER_ATTENTION_CAPACITY_EVIDENCE_MAX);
    const item = makeItem({
      id: `${kind === "quota_exhausted" ? "capacity" : "rate_limited"}:${laneKey}`,
      kind,
      state: resolution === null && now - latest.atMs > OWNER_ATTENTION_CAPACITY_FRESH_MS ? "unknown" : "open",
      runIds: roundObservations.map((observation) => observation.run.runId),
      projectSlugs: projectSlugsOf(...roundObservations.map((observation) => slugOf(observation.run))),
      since: text(latest.run.capacity.observedAt),
      evidence: evidenceObservations
        .map((observation) => evidenceOf(observation.run.runId, observation.run.capacity.observedAt, observation.run.capacity.observedSeq)),
    }, resolution, { laneKey, capacityCode: text(latest.run.capacity.code) });
    capacityListFor(kind).push(item);
    if (kind === "quota_exhausted") {
      // Owner 已定：额度用尽也计入 Alerts。同一件事在异常栏再列一件镜像（自己的 id，内容相同），
      // 这样顶部计数、两栏列表与项目标记的数口径一致；已了结的只在 resolved 里出现一次（见下）。
      const mirror = {
        ...item,
        id: `capacity_alert:${laneKey}`,
        runIds: [...item.runIds],
        projectSlugs: [...item.projectSlugs],
        evidence: item.evidence.map((entry) => ({ ...entry })),
      };
      mirrors.add(mirror);
      anomalies.push(mirror);
    }
  }

  // —— 第 238 批：主控在处理 / 已落地（只看未了结的主控事项）——
  //
  // 事实全在快照里，这里只做分组与比较：
  //   - newer_run：同一个 taskKey 里，有一个在事项证据时刻（since）之后才开始的"新动静"，且
  //     它**还挂着**：更新的一轮**工作**还在跑，或它自己还挂着未了结的主控事项（它那件事还
  //     在等主控）；一场**还没结束**的会审（席位还在跑）也算。事项自己挂着的运行、它自己的
  //     证据运行与全部席位都不算"更新的"——它们是这件事本身。**已经结束、自己也没有未了结
  //     事项的一轮不算证据**（被停、失败超过窗口、没有交付、交付被拒……之后，这件事回到
  //     "等主控处理"）；已结束的审查席位 / 审查续修同样不算（第 240b 批：续修按谱系根识别）；
  //   - merged_elsewhere：交付提交已是某个**别的本地分支**头的祖先（快照的
  //     delivery.branches.mergedBranch；wao/run_* 分支不参与，仓库读不出就是 null）；
  //   - 已落地：交付提交已是默认分支头的祖先（delivery.branches.landed），且这次交付
  //     还没有裁决——不进任何一栏（历史页与 lead_preflight 管），B 优先于 A。
  // 两种证据同时在场时 merged_elsewhere 先说话（它点名收进了哪条分支）。仓库读不出时
  // merged_elsewhere 无从谈起、handling 按 newer_run 或 null 给，不当作"没收进去"。
  const seatByRun = consultBySeatRun(snapshot);
  const taskKeyByRun = new Map();
  const runsByTask = new Map();
  for (const run of runs) {
    const taskKey = taskKeyOf(run, runsById, seatByRun, new Set(), 0);
    taskKeyByRun.set(run.runId, taskKey);
    if (!runsByTask.has(taskKey)) runsByTask.set(taskKey, []);
    runsByTask.get(taskKey).push(run);
  }
  /**
   * 这一代里"自己还挂着未了结的主控事项"的运行：它就是某条未了结事项的被挂运行，且这条事项不会
   * 因为"已落地"被拿掉（已落地的交付不是"在等主控"，它只是没记收下）。第 240b 批：
   * 更新的一轮工作只有自己还挂着事项，才算"主控在处理"的证据。
   * 第 240f 批：交付事实本身也算"还挂着"——交付已打包（有交付提交）、还没裁决、也没落地，就有一件事
   * 在主控手上（验证还在跑或验证失败都算）；待裁决提醒要满 60 分钟才生成，不能让它生出来之前旧事项先变回
   * "真在等"（满 60 分钟再变回"在处理"）。
   */
  const pendingOwnerRuns = new Set();
  for (const item of [...decide, ...anomalies]) {
    if (item.state === "resolved") continue;
    if (!OWNER_ATTENTION_HANDLING_KINDS.includes(item.kind)) continue;
    const branches = runsById.get(item.runIds[0])?.delivery?.branches ?? null;
    if (item.kind !== "failed" && item.kind !== "worker_question" && branches?.landed === true) continue;
    pendingOwnerRuns.add(item.runIds[0]);
  }
  // 仓库读不出（branchPresent 为 null）时不说"在处理"：那一轮自己也不会出待裁决事项，两边都不列就漏了。
  for (const run of runs) if (deliveryStillWithLead(run) && run.delivery.branchPresent === true) pendingOwnerRuns.add(run.runId);
  /**
   * 同一件事里在 since 之后才开始、并且**还挂着**的最晚一个"新动静"，没有就 null。排除事项
   * 自己的运行与证据（它们是这件事本身）。第 240b 批：只认三种证据——
   *   - 更新的一轮**工作**还在跑（非终态）；
   *   - 更新的一轮**工作**自己还挂着未了结的主控事项（它那件事还在等主控）；第 240f 批：它自己的
   *     交付已打包、还没裁决、也没落地，也算挂着（验证在跑或失败都算；待裁决提醒要满 60 分钟才生成）；
   *   - **还没结束**的会审席位（审查正在进行），以及它的续修（谱系根是席位：还在跑才算）。
   * 结束了、自己也没有未了结事项的一轮不算：被停 / 失败超过 24 小时 / 没有交付 / 交付被拒之后，
   * 旧事项要回到"等主控处理"，不能被一条早已结束的运行永远停在"主控在处理"。
   */
  const newerRunOf = (item) => {
    const sinceMs = msOf(item.since);
    const taskKey = taskKeyByRun.get(item.runIds[0]);
    if (sinceMs === null || taskKey === undefined) return null;
    const own = new Set([
      ...item.runIds,
      ...(Array.isArray(item.seatRunIds) ? item.seatRunIds : []),
      ...(Array.isArray(item.evidence) ? item.evidence.map((entry) => entry?.runId).filter((id) => typeof id === "string") : []),
    ]);
    let best = null;
    for (const other of runsByTask.get(taskKey) ?? []) {
      if (own.has(other.runId)) continue;
      const startedMs = msOf(other.startedAt);
      if (startedMs === null || startedMs <= sinceMs) continue;
      // 会审席位与它的续修（谱系根是席位）：只有还在跑的才算"审查在进行"；结束的不算证据。
      const reviewLineage = seatByRun.has(other.runId) || seatByRun.has(lineageKey(other));
      if (reviewLineage) {
        if (other.terminal !== false) continue;
      } else if (other.terminal !== false && !pendingOwnerRuns.has(other.runId)) {
        // 工作轮：结束了、自己也没有未了结的主控事项 → 旧事项回到"真在等"。
        continue;
      }
      if (best === null || startedMs > best.startedMs || (startedMs === best.startedMs && other.runId < best.runId)) {
        best = { runId: other.runId, startedMs };
      }
    }
    return best === null ? null : { kind: "newer_run", evidence: best.runId };
  };
  /** 给一栏事项补 handling；已落地的主控事项不留下。 */
  const annotateHandling = (list) => {
    const kept = [];
    for (const item of list) {
      if (item.state === "resolved" || !OWNER_ATTENTION_HANDLING_KINDS.includes(item.kind)) {
        kept.push(item);
        continue;
      }
      const branches = runsById.get(item.runIds[0])?.delivery?.branches ?? null;
      // 已落地（B 优先于 A）：交付提交在默认分支上、还没裁决——看板不列它。
      if (item.kind !== "failed" && item.kind !== "worker_question" && branches?.landed === true) continue;
      const mergedBranch = text(branches?.mergedBranch);
      item.handling = item.kind === "worker_question"
        ? null
        : mergedBranch !== null
          ? { kind: "merged_elsewhere", evidence: mergedBranch }
          : newerRunOf(item);
      kept.push(item);
    }
    return kept;
  };
  decide = annotateHandling(decide);
  anomalies = annotateHandling(anomalies);
  // 第 310 批：expired（过窗口的未收尾失败）同样带 handling——"已有新运行在跟进 / 已在别处合入"
  // 的旧失败不该被 Lead 提醒再提一次（failed 不会因落地被丢，只补字段）。
  expired = annotateHandling(expired);

  decide.sort(bySince);
  anomalies.sort(bySince);

  // —— 已了结：resolvedAt 在 24 小时内的，按 resolvedAt 倒序；resolvedAt 为 null 的不进 ——
  const resolved = [...decide, ...anomalies]
    .filter((item) => item.state === "resolved" && !mirrors.has(item) && withinWindow(msOf(item.resolvedAt), now, OWNER_ATTENTION_WINDOW_MS))
    .sort((a, b) => {
      const left = msOf(a.resolvedAt);
      const right = msOf(b.resolvedAt);
      if (left !== right) return right - left;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  // 前两栏只留未了结的：已了结的只出现在 resolved（窗口外的哪一栏都不在）。
  const pendingDecide = decide.filter((item) => item.state !== "resolved");
  const pendingAnomalies = anomalies.filter((item) => item.state !== "resolved");

  // —— decide / anomalies 的 open 数与 unknown 数：直接数上面两张表 ——
  // 每个项目一行：事项归属的每个项目都计（跨项目额度 / 会审事项在两边都算，与
  // /api/attention?project=X 能查到它一致）。
  // 第 238 批：已经有主控在处理（handling 非空）的 decide 事项不算"等主控拍板"的件数——
  // 橙色只给真在等的；异常栏照旧全数（失败本身仍然是一条异常）。
  for (const item of pendingDecide) {
    if (item.handling !== null && item.handling !== undefined) continue;
    counts.decide[item.state] += 1;
    for (const slug of item.projectSlugs) {
      const project = countsFor(slug);
      if (project !== null) project.decide[item.state] += 1;
    }
  }
  for (const item of pendingAnomalies) {
    counts.anomalies[item.state] += 1;
    for (const slug of item.projectSlugs) {
      const project = countsFor(slug);
      if (project !== null) project.anomalies[item.state] += 1;
    }
  }

  counts.projects = [...projectCounts.values()].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  // 第 242a / 270 批：未收尾的 failed 事项（超出 24 小时窗口，含年龄读不出的）——不进
  // decide / anomalies（"等主控处理"只列 24 小时内的），也不进 counts；看板历史页与
  // lead_preflight 的未收尾清单读它。
  expired = expired.slice().sort(bySince);
  return { decide: pendingDecide, anomalies: pendingAnomalies, resolved, expired, counts };
}

// ===== Workers 默认范围与车道汇总 =====

/**
 * 席位运行 → 它所在会审组的摘要，外加本席自己已给出的结论 q1（闭集；没答复或结论不在闭集内为 null）。
 * 一个运行同时出现在多个组里时取 createdAt 最早的那个组（快照里的 consults 已按 createdAt 升序）。
 * 没有座位或没有 consultId 的组记录不成摘要。
 * 值是 { consult: 上面的摘要, reviewedRunId: 该组记录的被审运行（方案会审为 null）,
 * round: 本场会审的轮次, rootSeatRunIds: 首轮全部席位的运行 id }；Workers 行取 consult 与 round，
 * taskKey / reviewOf 取 reviewedRunId（ownerTaskFacts），续接席借标题取 rootSeatRunIds（ownerRunTitles）。
 *
 * round（第 335 批）：{ number, complete }——1 = 没有 follows；沿 follows 链往上数（continuationRound
 * 同一口径：声明了父边就至少还有上一轮），父记录不在快照里 / 成环 / 两边项目可读且不同（同项目优先，
 * 与 consultFollowsDescendants 按 consultId 键控一致）时停在原地，complete: false。链一次算好
 * （快照里有一千多场会审，不每席重走）；同一张表里所有席位拿到同一场的轮次。
 *
 * rootSeatRunIds：链走通时是首轮（没有 follows 的那场）全部席位的运行 id（续接席借首轮的标题用，
 * ownerRunTitles）；断链 / 成环时为空——没有可指的首轮，标题不借。
 *
 * finished（第 143b 批修正一）：整组是否结束，按**全部**席位的运行状态判定（每一席都到终态），
 * 与列表上可见的席位无关——按车道等筛选掉还在启动的那一席后，整组仍不能算结束。前端只筛可见卡片，
 * 不再用"看得见的席都结束了"代替整组事实。
 */
export function consultBySeatRun(snapshot) {
  const consults = Array.isArray(snapshot?.consults) ? snapshot.consults : [];
  const out = new Map();
  // consultId → 组记录（同一 consultId 出现多次取第一次；与 deriveOwnerAttention 的 consultById 同一口径）。
  const consultById = new Map();
  for (const consult of consults) {
    const consultId = text(consult?.consultId);
    if (consultId !== null && !consultById.has(consultId)) consultById.set(consultId, consult);
  }
  // 同项目优先：两边的项目都可读且不同时，这条父边不算（同"缺席"）。项目读不出时不猜，照旧连。
  const sameProject = (a, b) => {
    const left = text(a?.projectSlug);
    const right = text(b?.projectSlug);
    return left === null || right === null || left === right;
  };
  // consultId → { round, rootSeatRunIds }（每场一次）。
  const factsById = new Map();
  const factsOf = (consultId) => {
    const cached = factsById.get(consultId);
    if (cached !== undefined) return cached;
    const consult = consultById.get(consultId);
    if (consult === undefined) return null;
    const path = [consult];
    const seen = new Set([consultId]);
    let cursor = consult;
    let cyclic = false;
    for (;;) {
      const follows = text(cursor?.follows);
      if (follows === null) break; // 没有父边：这里就是首轮
      const parent = consultById.get(follows);
      if (parent === undefined || seen.has(follows) || !sameProject(cursor, parent)) {
        cyclic = seen.has(follows);
        break;
      }
      seen.add(follows);
      path.push(parent);
      cursor = parent;
    }
    const complete = !cyclic && text(cursor?.follows) === null;
    const root = complete ? cursor : null;
    const rootSeatRunIds = root === null ? [] : (Array.isArray(root.seats) ? root.seats : [])
      .map((seat) => (typeof seat?.runId === "string" ? seat.runId : null))
      .filter((runId) => runId !== null);
    // 完整链与断链：链上各点的轮次只差"离停点几步"，一次遍历逐点缓存。成环的链各点自己数
    // （环上的轮次随起点变），只缓存起点。
    for (let index = 0; index < path.length; index += 1) {
      if (cyclic && index > 0) break;
      const node = path[index];
      if (factsById.has(text(node.consultId))) continue;
      factsById.set(text(node.consultId), {
        round: { number: (complete ? path.length : path.length + 1) - index, complete },
        rootSeatRunIds,
      });
    }
    return factsById.get(consultId);
  };
  for (const consult of consults) {
    const seats = Array.isArray(consult?.seats) ? consult.seats : [];
    const consultId = text(consult?.consultId);
    if (seats.length === 0 || consultId === null) continue;
    const summary = {
      groupId: `${text(consult.projectSlug) ?? ""}:${consultId}`,
      seatsIn: consultSeatsArrived(seats),
      seatsTotal: seats.length,
      finished: seats.every((seat) => TERMINAL_STATES.includes(seat?.runState)),
    };
    // 交付审查会审记录里的被审运行；方案会审没有（null）。
    const reviewed = text(consult.reviewedRunId);
    const reviewedRunId = reviewed !== null && reviewed.length > 0 ? reviewed : null;
    const fact = factsOf(consultId);
    for (const seat of seats) {
      // q1: this seat's own verdict (closed set), only for a seat that has answered; null otherwise.
      if (typeof seat?.runId === "string" && !out.has(seat.runId)) {
        out.set(seat.runId, {
          consult: { ...summary, q1: seat.replied === true && OWNER_CONSULT_Q1_VALUES.includes(seat.q1) ? seat.q1 : null },
          reviewedRunId,
          round: fact.round,
          rootSeatRunIds: fact.rootSeatRunIds,
        });
      }
    }
  }
  return out;
}

/** 谱系键：谱系根的 runId；读不到（没有、空串、谱系声明冲突）就是自己的 runId。 */
function lineageKey(run) {
  const root = text(run.lineageRootRunId);
  return root !== null && root.length > 0 ? root : run.runId;
}

/** taskKey 递归追"被审运行"的层数上限：审查席位 → 被审运行 → 它若也是席位 → 它的被审运行 …… */
const TASK_KEY_MAX_DEPTH = 4;

/**
 * 一个运行的 taskKey = 它的**谱系根运行**按下面三条规则算出的键（根不在快照里、读不到谱系根，就用这个运行自己），
 * 所以续修各轮一律继承根的键，根是哪类席位就按哪条规则。键是不透明的非空串，页面只拿它做相等比较：
 *   - 交付审查会审的席位（会审组记录有 reviewedRunId）：被审那次运行的 taskKey（递归用本函数）；被审运行不在
 *     快照里就用 reviewedRunId 本身；
 *   - 方案会审的席位（没有 reviewedRunId）：consult:<groupId>，同一场会审的各席相同；
 *   - 其余（普通运行）：谱系键——谱系根的 runId，读不到就是自己的 runId。
 * 递归有深度上限（TASK_KEY_MAX_DEPTH）并防环（chain 是递归路上已经算过的席位）：超限或成环时退回
 * 被审运行的 runId，不挂死。一个席位在多个组里取 createdAt 最早的组（见 consultBySeatRun）。
 * 只读快照里的运行与会审组，与 Workers 的项目筛选无关（筛选只决定哪些行出现，不改键）。
 */
function taskKeyOf(run, runsById, seatByRun, chain, depth) {
  const rootId = text(run.lineageRootRunId);
  const root = rootId !== null && rootId !== run.runId ? runsById.get(rootId) : undefined;
  const base = root ?? run;
  const seat = seatByRun.get(base.runId);
  if (seat === undefined) return lineageKey(base);
  if (seat.reviewedRunId === null) return `consult:${seat.consult.groupId}`;
  const reviewed = runsById.get(seat.reviewedRunId);
  const path = new Set(chain).add(base.runId);
  if (reviewed === undefined || depth >= TASK_KEY_MAX_DEPTH || path.has(seat.reviewedRunId)) return seat.reviewedRunId;
  return taskKeyOf(reviewed, runsById, seatByRun, path, depth + 1);
}

/**
 * 一个运行属于哪件事（taskKey，见 taskKeyOf）与它审的是哪次运行（reviewOf）——Owner 看板"一件事一行"的分组事实。
 * reviewOf 只给交付审查席位本身（会审记录里的席位）：直接被审的那次运行；其余（含席位的续修轮）null。
 *
 * @param {object} run — 快照里的运行行
 * @param {Map<string, object>} runsById — 快照里的运行（按 runId）
 * @param {Map<string, {consult: {groupId: string}, reviewedRunId: string|null}>} seatByRun — consultBySeatRun 的结果
 * @returns {{taskKey: string, reviewOf: string|null}}
 */
function ownerTaskFacts(run, runsById, seatByRun) {
  return {
    taskKey: taskKeyOf(run, runsById, seatByRun, new Set(), 0),
    reviewOf: seatByRun.get(run.runId)?.reviewedRunId ?? null,
  };
}

/**
 * 单个 worker 详情用的 taskKey：与 Workers 行同一个派生（ownerTaskFacts），详情据它列出同一件事的各轮。
 * @param {object} run — 快照里的运行行
 * @param {Map<string, object>} runsById
 * @param {object} snapshot — 同一份快照（会审组）
 * @returns {string}
 */
export function ownerTaskKey(run, runsById, snapshot) {
  return ownerTaskFacts(run, runsById, consultBySeatRun(snapshot)).taskKey;
}

/**
 * 每个运行属于哪件事（taskKey），按 runId 一张表——与 Workers 行同一个派生（ownerTaskFacts），
 * 只是会审席位表只建一次（未收尾清单按同一把键分组）。
 * @param {object} snapshot — 同一份快照
 * @returns {Map<string, string>}
 */
export function ownerTaskKeyByRun(snapshot) {
  const runs = Array.isArray(snapshot?.runs) ? snapshot.runs : [];
  const runsById = new Map(runs.map((run) => [run.runId, run]));
  const seatByRun = consultBySeatRun(snapshot);
  const chain = new Set();
  return new Map(runs.map((run) => [run.runId, taskKeyOf(run, runsById, seatByRun, chain, 0)]));
}

/**
 * Workers 页默认范围内的运行，按 startedAt 倒序（读不到的排最后，同一时刻按 runId）。
 * 纯函数；行里带快照行本身（run）与三个派生值，字段白名单由接口的 DTO 负责。
 *
 * @param {object} snapshot
 * @param {object} attention — 同一份快照、同一个 now 的 deriveOwnerAttention 结果
 * @param {{now: number, project?: string|null}} options — now 与那份 attention 同一个；
 *   project 给了就只留该项目的运行
 * @returns {Array<{run: object, laneKey: string|null, title: string|null, subtitle: string|null,
 *   attentionIds: string[], consult: {groupId: string, seatsIn: number, seatsTotal: number,
 *   finished: boolean, q1: string|null}|null, taskKey: string, reviewOf: string|null}>}
 *   attentionIds 是该运行挂着的未了结事项的 id（先 decide 后 anomalies、最后 expired，各按列表顺序；给了
 *   project 时只列 projectSlugs 含该项目的事项，与 /api/attention?project=X 一致）；
 *   consult 是这个运行（当会审席位时）所在会审组的摘要：groupId 是 <项目 slug>:<consultId>，
 *   seatsIn 是几席已到（consultSeatsArrived 口径：已到终态且收到答复），seatsTotal 是总席数，
 *   finished 是整组是否结束（全部席位都到终态；与可见席位无关）；
 *   不是会审席位、或没有会审组记录就是 null；reviewRound 是那场会审的轮次 { number, complete }（同样可为 null）；
 *   taskKey（非空串）是这一行属于哪件事、reviewOf 是交付审查席位所审的运行 id（其余 null），
 *   派生见 ownerTaskFacts（页面只拿 taskKey 做相等比较）
 */
export function selectOwnerWorkers(snapshot, attention, { now, project = null } = {}) {
  requireNow(now);
  const runs = Array.isArray(snapshot?.runs) ? snapshot.runs : [];
  const runsById = new Map(runs.map((run) => [run.runId, run]));
  const attached = new Map(); // runId → 事项 id
  const flagged = new Set(); // 挂着 open / unknown 交付或会审事项的运行
  for (const item of [...attention.decide, ...attention.anomalies]) {
    if (item.state === "resolved") continue;
    // 给了项目就与 /api/attention?project=X 同一筛选：只列这个项目能查到的事项。
    if (project !== null && !item.projectSlugs.includes(project)) continue;
    for (const runId of item.runIds) {
      const list = attached.get(runId);
      if (list === undefined) attached.set(runId, [item.id]);
      else list.push(item.id);
      if (DELIVERY_CONSULT_KINDS.has(item.kind)) flagged.add(runId);
    }
  }
  // 第 242a 批：未收尾的 failed 事项也把它的运行带进列表（历史页要有一行可标"未收尾"）；
  // 同样的项目筛选。
  for (const item of Array.isArray(attention.expired) ? attention.expired : []) {
    if (project !== null && !item.projectSlugs.includes(project)) continue;
    for (const runId of item.runIds) {
      const list = attached.get(runId);
      if (list === undefined) attached.set(runId, [item.id]);
      else list.push(item.id);
      flagged.add(runId);
    }
  }
  const consultOf = consultBySeatRun(snapshot);
  const rows = [];
  for (const run of runs) {
    if (project !== null && slugOf(run) !== project) continue;
    if (run.terminal !== false && !flagged.has(run.runId) && !withinWindow(msOf(run.terminalAt), now, OWNER_ATTENTION_WINDOW_MS)) continue;
    rows.push({
      run,
      laneKey: ownerLaneKey(run),
      ...ownerRunTitles(run, runsById, consultOf),
      attentionIds: [...(attached.get(run.runId) ?? [])],
      consult: consultOf.get(run.runId)?.consult ?? null,
      reviewRound: consultOf.get(run.runId)?.round ?? null,
      // 项目筛选只决定哪些行出现；键用整份快照算，不随筛选变。
      ...ownerTaskFacts(run, runsById, consultOf),
    });
  }
  rows.sort((a, b) => {
    const left = msOf(a.run.startedAt);
    const right = msOf(b.run.startedAt);
    if (left !== right) return left === null ? 1 : right === null ? -1 : right - left;
    return a.run.runId < b.run.runId ? -1 : a.run.runId > b.run.runId ? 1 : 0;
  });
  return rows;
}

/**
 * 两件未了结额度事项里 a 更适合当车道的摘要：since 更晚；读不到时刻的让给读得到的；
 * 同一时刻（或都读不到）id 小的在前——所以 quota_exhausted 排在 rate_limited 之前。
 */
function laterSummary(a, b) {
  const left = msOf(a.since);
  const right = msOf(b.since);
  if (left === right) return a.id < b.id;
  return left === null ? false : right === null ? true : left > right;
}

/**
 * 车道汇总：有运行在跑、或有未了结额度事项的车道各一行，按车道键码元序。
 *
 * @param {object} snapshot
 * @param {object} attention — 同一份快照、同一个 now 的 deriveOwnerAttention 结果
 * @returns {Array<{laneKey: string, running: number,
 *   capacity: {kind: string, state: string, observedAt: string|null}|null}>}
 *   running 是非终态运行的个数；capacity 是该车道未了结额度事项里 since 最晚的那一件
 *   （见 laterSummary），没有就是 null。
 */
export function ownerLanes(snapshot, attention) {
  const capacityOf = new Map(); // laneKey → 该车道未了结额度事项里当摘要的那一件
  // 额度事项分属两栏（quota_exhausted → decide，rate_limited → anomalies）：两栏都读。
  for (const item of [...attention.decide, ...attention.anomalies]) {
    if (item.state === "resolved" || !CAPACITY_ITEM_KINDS.has(item.kind)) continue;
    const current = capacityOf.get(item.laneKey);
    if (current === undefined || laterSummary(item, current)) capacityOf.set(item.laneKey, item);
  }
  const lanes = new Map();
  const lane = (laneKey) => {
    let entry = lanes.get(laneKey);
    if (entry === undefined) {
      entry = { laneKey, running: 0, capacity: null };
      lanes.set(laneKey, entry);
    }
    return entry;
  };
  for (const run of Array.isArray(snapshot?.runs) ? snapshot.runs : []) {
    const laneKey = ownerLaneKey(run);
    if (run.terminal === false && laneKey !== null) lane(laneKey).running += 1;
  }
  for (const [laneKey, item] of capacityOf) {
    lane(laneKey).capacity = { kind: item.kind, state: item.state, observedAt: item.since };
  }
  return [...lanes.values()].sort((a, b) => (a.laneKey < b.laneKey ? -1 : a.laneKey > b.laneKey ? 1 : 0));
}
