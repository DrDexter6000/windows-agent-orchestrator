// src/mcp/tools/run_consult.js
//
// TD-410（第 229 批）：run_consult（多席位只读会审）的输入/输出 schema、固定文案与席位分页辅助。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import { CONSULT_RESUME_OFF_REASONS } from "../../application/consultLineage.js";
import {
  CONSULT_WAIT_MAX_MS,
  consultTextSha256,
  runConsult,
  loadConsultRecordWithFallback,
  rerenderConsultFromRecord,
  CONSULT_PAGE_CAP_BYTES,
  paginateConsultText,
  projectConsultReceipt,
  DeclaredFieldRefusalError,
  ConsultFollowsRefusalError,
} from "../../application/consultService.js";
import { DISPATCH_LABEL_MAX_CHARS } from "../../application/dispatchLabel.js";
// 第 346 批：会审席位路线核对（拒派 typed LaneOffRouteError 的具名文案；route
// 回执值形状门经 runDispatch 转出的 core SSOT；路线状态路径测试缝）。
import { LANE_OFF_ROUTE_CODE } from "../../application/routeCheck.js";
import { ROUTE_FACT_VERDICTS, ROUTE_FACT_PURPOSE_MAX, ROUTE_FACT_WHY_MAX, ROUTE_FACT_EXPECTED_MAX, ROUTE_FACT_LANE_MAX } from "../../application/runDispatch.js";
import { defaultRouteStatePath } from "../../application/routeState.js";
import { TERMINAL_STATES } from "../../transcript.js";
import {
  LANE_RULES_OUTPUT,
  proveCallWorkspaceRoot,
  WORKSPACE_NOT_BOUND_TEXT,
  lanesMergeUnavailableTextOf,
  registryMigrationRequiredTextOf,
  laneRulesForReceipt,
} from "./shared.js";
import { assertNotNestedDispatchContext } from "../../nestedDispatchGuard.js";
import { join } from "node:path";
import { getWaoStateDir } from "../../waoDir.js";
import { resolveDispatchTarget, listRoleLibrary } from "../../dispatchResolution.js";

// ===== run_consult (M13-r2 multi-seat read-only council consult) constants =====
//
// Decision 0039 contract v0.2 on the MCP face: mechanical fan-out + collect +
// council-diff side-by-side presentation — NO semantic synthesis, no auto
// re-dispatch, zero truncation (full per-seat original text). ONE tool, TWO
// structurally exclusive modes (no file parameters anywhere on this face — the
// brief/perspectives are INLINE text, same discipline as run_dispatch's prompt):
//   create {brief, seats, perspectives?, fields?, reviewedRunId?, waitMs?}
//     → one read-only background sub-run per seat (service-owned fan-out) →
//       server-side bounded wait → council-diff snapshot JSON + consultId +
//       independence facts + per-seat runId backlinks.
//   read {consultId}
//     → re-render the stored group record (CLI `consult show` parity) with
//       ZERO dispatch — the read path never touches the dispatcher.
//
// waitMs is a CLOSED SET 0..600000, default 45000 (run_await_result-style floor
// 0 = fan out + immediate point-in-time snapshot; the CLI consult floor is the
// service's budgetFloorMs default, NOT this face's
// domain). 决定 0095：MCP 缺省从 270000 降到 45000（约 60s 宿主工具超时内，
// 留 15s 余量）；expiry = observation cutoff ONLY: seats keep running, states stay
// truthful (running/budgetExpired), never killed, never re-dispatched.
export const RUN_CONSULT_ERROR_TEXT = "run_consult failed before any seat was dispatched";
export const RUN_CONSULT_READ_ERROR_TEXT =
  "run_consult read failed: no readable consult record with this consultId — records live in " +
  "<workspace>/.wao/runs/consults (this call's expectedWorkspaceRoot, or the bound workspace; " +
  "a linked worktree uses its main worktree's .wao); check the id and pass the record's project root as expectedWorkspaceRoot";
export const RUN_CONSULT_RENDER_ERROR_TEXT =
  "run_consult read failed: the consult record was found, but rendering it failed — " +
  "read the seats directly: run_collect with each seat runId (lead_preflight recentRuns shows them)";
export const RUN_CONSULT_ERROR_AFTER_DISPATCH_TEXT =
  "run_consult failed after seats were dispatched: seat runs may be running — find them with lead_preflight recentRuns; " +
  "the consult record may not have been written";
export const RUN_CONSULT_MODE_TEXT =
  "run_consult refused: exactly one mode — consultId (read, zero dispatch) or " +
  "brief+seats (create); the create fields and consultId are mutually exclusive.";
// 0051 分页参数拒绝文案（固定文本；seat id 是模型供给的有界串，安全具名回显）。
export const RUN_CONSULT_PAGE_WITHOUT_SEAT_TEXT =
  "run_consult refused: page requires seat — read mode pages one seat at a time: " +
  "{consultId, seat, page}";
export const RUN_CONSULT_PAGING_IN_CREATE_TEXT =
  "run_consult refused: seat/page are read-mode-only parameters — create mode " +
  "({brief, seats}) returns a receipt; page it afterwards via {consultId, seat, page}";
export const RUN_CONSULT_WAIT_MIN_MS = 0;
// 决定 0095：MCP 缺省 45000（原 270000）。
const RUN_CONSULT_WAIT_DEFAULT_MS = 45000;

export const RUN_CONSULT_INPUT = z.object({
  // Read mode selector. consultId shape mirrors the service's isValidConsultId
  // gate (regex serializes to JSON Schema — M9-2B-01).
  consultId: z.string().min(1).max(128).regex(/^consult_[A-Za-z0-9_-]+$/).optional(),
  // Create mode: the shared brief kernel as INLINE text (numbered questions
  // Q1..Qn + output-format contract). Never a file path on this face.
  brief: z.string().min(1).optional(),
  seats: z.array(z.string().min(1).max(128)).min(1).optional(),
  // Per-seat perspective snippets, INLINE (0039: "answering posture" only —
  // never expected conclusions or candidate directions).
  perspectives: z.array(
    z.object({ agentId: z.string().min(1).max(128), text: z.string().min(1) }).strict(),
  ).optional(),
  // Closed-set declared field values {"Q1": ["A","B"]} — literal extraction +
  // "field value differs" markers only; the tool never concludes.
  fields: z.record(z.string().regex(/^Q\d+$/), z.array(z.string().min(1))).optional(),
  reviewedRunId: z.string().min(1).optional(),
  // 第 155 批：这是哪一场会审的下一轮（轮次 = 那一场 + 1；第 344 批起每轮结果带采纳提醒，第 2 轮起再接轮数句；不阻止）。
  follows: z.string().min(1).max(128).regex(/^consult_[A-Za-z0-9_-]+$/).optional(),
  // 第 163 批（TD-371）：默认续接各席自己上一轮的 provider 会话；fresh:true 显式
  // 开新支（与 run_dispatch 的 fresh 同名同义），之后 follows 这场会审接这条支。
  fresh: z.boolean().optional(),
  // 第 346 批：偏离路线的坚持理由（暂停席位/不在 order∪escalate/delivery-review
  // 的同族系席位）。脱敏+限长后随组记录持久（record.route.why）；不给时偏离
  // 路线的会审在任何席位派出之前被拒（lane_off_route）。
  why: z.string().min(1).max(ROUTE_FACT_WHY_MAX).optional(),
  // 0051 读模式分页参数：seat 选席（省略=回执重渲染）、page 选页（默认 1）。
  // 仅 read 模式合法——create 模式携带任一 → 固定文案拒绝（派发计数为 0）。
  seat: z.string().min(1).max(128).optional(),
  page: z.number().int().min(1).optional(),
  // 本次调用的目标（proveWorkspace 证明；handler 必传固定文案拒绝）。create
  // 模式：席位 cwd、组记录、转录归属全取它；read 模式：可选，给了就按它定位
  // 组记录，不给才跟随会话绑定缺省范围。create 字段与 consultId 互斥照旧。
  expectedWorkspaceRoot: z.string().min(1).max(1024).optional(),
  waitMs: z.number().int().min(RUN_CONSULT_WAIT_MIN_MS).max(CONSULT_WAIT_MAX_MS)
    .default(RUN_CONSULT_WAIT_DEFAULT_MS),
}).strict();

// Council-diff shapes (strict mirrors of the consultService result — the SAME
// schema parses both modes; they are the same object shape). Text fields are
// deliberately UNBOUNDED: capping them would collapse a long per-seat original
// text to the fixed error instead of returning it — a zero-truncation red line
// (0039 §2.2 invariant ①). runState stays an open string: it is transcript
// truth passed through verbatim (missing/dispatch_failed included), never
// rewritten by this layer.
const RUN_CONSULT_FORMAT_STATES = z.enum(["structured", "partial", "unstructured", "empty"]);
const RUN_CONSULT_QUESTION = z.object({
  q: z.number().int().positive(),
  heading: z.string(),
}).strict();
const RUN_CONSULT_BRIEF_FACT = z.object({
  path: z.string().nullable(),
  sha256: z.string().length(64),
}).strict();
// （0051：MCP 面不再携带 attribution 与组记录副本——正文拷贝随 finalText 一并
// 从回执剥离，record 语义由 recordPath 指针承载；内核结果仍全量，由 CLI
// consult show 完整渲染。原 RUN_CONSULT_RECORD(_SEAT) schema 镜像随之移除。）
// 0051 载荷合同：单一 strict 对象 + view 判别（"receipt" | "seatPage"）。
// 不用顶层 union——会在 tools/list 的 schema 序列化上重蹈 M9-2B-01（会审必改
// 2）。两视图的字段全为可选、按 view 组合，形状一致性由 handler 构造与测试
// 钉保证（schema 层不重复约束）。
const RUN_CONSULT_RECEIPT_SEAT = z.object({
  agentId: z.string().min(1),
  runId: z.string().nullable(),
  runState: z.string(),
  formatState: RUN_CONSULT_FORMAT_STATES,
  budgetExpired: z.boolean(),
  dispatchError: z.string().optional(),
  // 只读席位写了文件：该席意见判 FAIL。服务层会带出这个字段，回执必须认得它，
  // 否则带违规席位的会审在本面一律读取失败。
  readOnlyViolation: z.object({
    verdict: z.literal("FAIL"),
    fileWrittenCount: z.number().int().positive(),
  }).strict().optional(),
  // 0045 W3d（独立性三枚举）：读/写两路径均携带；缺事实=unknown/null。
  // backend/provider/perspectiveSnippet 不在此（回执去重/瘦身——bricks.
  // runtimeFacts 与 recordPath 已分别携带；视角全文是回执帽主要破帽项）。
  laneGroup: z.number().int().nullable().optional(),
  authorRelation: z.enum(["same_lane", "different_lane", "unknown"]).optional(),
  modelRelation: z.enum(["same_model", "different_model", "unknown"]).optional(),
  // 第 163 批：会审席默认续接自己上一轮的 provider 会话——按席位如实写
  // resumed_own / fresh（旧记录/无谱系 = unknown）。
  providerSessionRelation: z.enum(["resumed_own", "fresh", "unknown"]).optional(),
  // 第 163 批：每席二选一——resumedFrom 只在后端确实接回同一 provider 会话后写；
  // 按新会话模式启动的席位写 resumeOff.reason（闭集）。busy / parent_superseded /
  // resume_uncertain 三种不起进程：runState=not_dispatched + dispatchError 固定文案
  // （路由事实随组记录持久，见 recordPath）。
  resumedFrom: z.object({
    runId: z.string().min(1),
    consultId: z.string().min(1).max(128).nullable(),
    round: z.number().int().positive().nullable(),
  }).strict().optional(),
  resumeOff: z.object({ reason: z.enum(CONSULT_RESUME_OFF_REASONS) }).strict().optional(),
  // 0051 回执分页元数据：chars=正文 UTF-16 长度；pages=当前分页总页数（0=无
  // 正文：缺席/派发失败/空文本）；textFinal=runState 已终态（false=正文仍可能
  // 增长，分页边界会漂移——跨页必须比对每页 textSha256）。
  chars: z.number().int().nonnegative(),
  pages: z.number().int().nonnegative(),
  textFinal: z.boolean(),
}).strict();
export const RUN_CONSULT_OUTPUT = z.object({
  view: z.enum(["receipt", "seatPage"]),
  consultId: z.string().min(1),
  // —— receipt 视图（create 成功与 read 无 seat 同形，同一投影函数）——
  recordPath: z.string().optional(),
  // 第 344 批起每轮都带（round + 采纳提醒原文；第 2 轮起再接轮数句）。
  round: z.number().int().positive().optional(),
  roundAdvisory: z.string().optional(),
  // 第 163 批：本轮冻结的目标提交 SHA（整场会审所有席位共用；读取模式经记录回放）。
  targetSha: z.string().max(64).optional(),
  // 第 156 批：会审 label `[席位A+席位B] <任务书标题>`（服务在扇出时算好、随组
  // 记录持久；读取模式经记录回放）与 laneRules（创建路径快照；读取模式不带）。
  label: z.string().min(1).max(DISPATCH_LABEL_MAX_CHARS).optional(),
  laneRules: LANE_RULES_OUTPUT.optional(),
  // 第 346 批：路线核对结果——符合路线只给 "ok"；其余给事实对象（形状 SSOT
  // 与 run_dispatch 的回执同一条：enum 从 runDispatch 转出的 ROUTE_FACT_VERDICTS
  // 派生）。没写路线表 = 键缺省；读取模式经记录回放。
  route: z.union([
    z.literal("ok"),
    z.object({
      verdict: z.enum([...ROUTE_FACT_VERDICTS]),
      purpose: z.string().min(1).max(ROUTE_FACT_PURPOSE_MAX),
      expected: z.array(z.string().min(1).max(ROUTE_FACT_LANE_MAX)).max(ROUTE_FACT_EXPECTED_MAX),
      why: z.string().min(1).max(ROUTE_FACT_WHY_MAX).optional(),
    }).strict(),
  ]).optional(),
  questions: z.array(RUN_CONSULT_QUESTION).optional(),
  brief: RUN_CONSULT_BRIEF_FACT.optional(),
  budgetMs: z.number().int().nonnegative().optional(),
  // Create mode: measured elapsed; read mode: the record's historical value
  // (null only for a hand-corrupted record without it).
  elapsedMs: z.number().int().nonnegative().nullable().optional(),
  // 决定 0096：回执在有未终态席位时带一句 MCP 面下一步（工具名，不含任何 id）。
  nextStep: z.string().max(480).optional(),
  seats: z.array(RUN_CONSULT_RECEIPT_SEAT).optional(),
  fieldDiff: z.array(z.string()).optional(),
  fieldValues: z.record(z.record(z.string().nullable())).optional(),
  bricks: z.object({
    runtimeFacts: z.array(z.object({
      agentId: z.string().min(1),
      backend: z.string().nullable(),
      provider: z.string().nullable(),
      // 0045 W4c：注册表解析三态（ok/failed/registry-unreadable）——创建路径如实
      // 标注（席位不在册≠确无 provider）；读取路径（rerender，零注册表读）缺席。
      registryResolution: z.enum(["ok", "failed", "registry-unreadable"]).optional(),
    }).strict()),
    authorInSeats: z.boolean().nullable(),
    // 0045 W3d：被审作者与某席同车道（null=无法判定）。
    authorLaneInSeats: z.boolean().nullable().optional(),
    reviewedAgentId: z.string().nullable(),
    reviewedRunId: z.string().min(1).optional(),
    sessionIndependence: z.string(),
  }).strict().optional(),
  // —— seatPage 视图（read 模式 seat 选席；page 默认 1）——
  seat: z.string().min(1).optional(),
  runId: z.string().nullable().optional(),
  runState: z.string().optional(),
  formatState: RUN_CONSULT_FORMAT_STATES.optional(),
  budgetExpired: z.boolean().optional(),
  textFinal: z.boolean().optional(),
  page: z.number().int().positive().optional(),
  totalPages: z.number().int().nonnegative().optional(),
  totalChars: z.number().int().nonnegative().optional(),
  // 分页版本锚（0051）：全文 sha256。跨页拼接前比对每页此值——不一致=正文在
  // 读取间隙变化，从第 1 页重读（服务端无状态，不静默混拼的兑现=可检测）。
  textSha256: z.string().length(64).optional(),
  // 页正文（行边界优先切页；无损：各页按序拼接逐字节等于席位最终文本）。
  pageText: z.string().optional(),
}).strict();

// Consult convenes real worker sub-runs (spawned processes) and persists a group
// record — same annotation shape as the dispatch family (run_dispatch/run_continue).
export const RUN_CONSULT_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

export const RUN_CONSULT_DESCRIPTION =
  // 必须保留（MRC-E1 钉×13）：INLINE text / 0..600000 / default 数值插值
  //（决定 0095 起 45000）/ observation cutoff only / never killed or
  // re-dispatched / MECHANICAL RECEIPT /
  // no per-seat body text, no excerpts / 12KiB serialized / reassemble byte-exact /
  // textSha256 / restart from page 1 / never synthesizes / ZERO dispatch。
  // 决定 0128 续修（第 131 批）：压缩既有措辞腾字节，加进 fields 审查结论一句；
  // 三条字节帽（desc/hostVisible/wire）一个未抬——本工具描述实测 1152→1139。
  "Convene a multi-seat read-only consult. Create {brief, seats}: brief is INLINE text, " +
  "never a file path, one sub-run per seat; follows: prior consultId (next round); expectedWorkspaceRoot (absolute Git worktree " +
  "top) is required — seats run in it, records in its main worktree; " +
  "waitMs 0..600000 (default " +
  `${RUN_CONSULT_WAIT_DEFAULT_MS}; expiry = observation cutoff only — seats are never killed or ` +
  "re-dispatched); returns a MECHANICAL RECEIPT (no per-seat body text, no excerpts — " +
  "per-seat runId/state/pages, fieldDiff, independence facts, nextStep when a dispatched " +
  "seat is not terminal). Review verdicts: declare fields (Q1: " +
  "PASS/PASS_WITH_NOTES/FIX_FIRST); WAO appends the format line; see fieldValues. " +
  "Facts only — never synthesizes, merges, ranks or concludes. Read {consultId}: same " +
  "receipt, ZERO dispatch; {consultId, seat, page?}: ONE page of its " +
  "final text (page default 1; each page ≤12KiB serialized; pages reassemble " +
  "byte-exact; every page carries the full-text textSha256 — a mismatch " +
  "means a mid-read change: restart from page 1). expectedWorkspaceRoot also locates " +
  "the record (default binding). " +
  "seat/page in create, page without " +
  "seat, unknown/out-of-range → fixed refusal text. " +
  // 第 163 批（TD-371）：默认续接 + fresh + 每席二选一的回执事实。
  "follows resumes each seat's own provider session; fresh:true opens a new branch. Per seat " +
  "resumedFrom (backend-confirmed) or resumeOff.reason; busy/parent_superseded/resume_uncertain " +
  "seats are not dispatched.";

// 0051：seatPage 视图的唯一信封构造器——真实页与 measure 试算共用同一形状，
// 防两处漂移。measure 试算用 page/totalPages=text.length 作占位：每页至少一个
// UTF-16 码元 ⇒ totalPages ≤ pages ≤ text.length，合法 page ≤ totalPages——
// 占位是**已证明**的数字宽度上界（sol 验收修正：9999 非证明上界，10000 页即破）。
export function buildConsultSeatPageView({ consultId, seat, textFinal, textSha256, page, totalPages, pageText }) {
  const text = typeof seat.finalText === "string" ? seat.finalText : "";
  return {
    view: "seatPage",
    consultId,
    seat: seat.agentId,
    runId: seat.runId,
    runState: seat.runState,
    formatState: seat.formatState,
    budgetExpired: seat.budgetExpired,
    textFinal,
    page,
    totalPages,
    totalChars: text.length,
    textSha256,
    pageText,
  };
}

export function consultSeatPageMeasure(consultId) {
  // opus S1：sha/终态每席只算一次（二分每页 O(log n) 次试算，全文 sha 重复
  // 计算是实测 31s/95 万字的主要来源之一）。
  const shaCache = new Map();
  const finalCache = new Map();
  return (seat, candidate) => {
    let sha = shaCache.get(seat);
    if (sha === undefined) {
      const text = typeof seat.finalText === "string" ? seat.finalText : "";
      sha = consultTextSha256(text);
      shaCache.set(seat, sha);
      finalCache.set(seat, TERMINAL_STATES.includes(seat.runState));
    }
    const text = typeof seat.finalText === "string" ? seat.finalText : "";
    return Buffer.byteLength(JSON.stringify(buildConsultSeatPageView({
      consultId,
      seat,
      textFinal: finalCache.get(seat),
      textSha256: sha,
      page: text.length,
      totalPages: text.length,
      pageText: candidate,
    })), "utf8");
  };
}

// ===== registerRunConsult(ctx)：第 230 批（TD-410）自 src/mcp/server.js 原样搬入的
// 注册块（纯搬迁，行为不变）；ctx 携带 createWaoMcpServer 的局部接线，server.js
// 按原注册顺序调用本函数。 =====
export function registerRunConsult(ctx) {
  const {
    register,
    registryPath,
    runDir,
    consultsDir,
    certGateFailingLanes,
    dispatcher,
    readLanesDoc,
    readRegistryOfRequest,
    resolveWorkspaceBinding,
    runConsultFn,
    // 第 346 批：会审路线核对的路线状态文件路径缝（缺省生产路径；测试一律注入
    // 临时路径，绝不碰真实文件）。核对实现本身经 runConsultFn 缝替换。
    routeStatePath,
  } = ctx;
  // M13-r2: council consult wiring. The service receives the server's dispatcher
  // (the SAME injectable dispatchRunFn seam every dispatch-bearing tool uses);
  // the READ mode below never threads it — zero dispatch is structural there.
  const consultService = runConsultFn ?? runConsult;
  register(
    "run_consult",
    {
      description: RUN_CONSULT_DESCRIPTION,
      inputSchema: RUN_CONSULT_INPUT,
      outputSchema: RUN_CONSULT_OUTPUT,
      annotations: RUN_CONSULT_ANNOTATIONS,
    },
    async (input) => {
      // 0047 L1：防向下派发门（worker 会话拉起的 MCP 服务实例在 side effect 前被拒；
      // 判定 SSOT=nestedDispatchGuard，与 RunManager.start 同一函数零分叉）。
      try {
        assertNotNestedDispatchContext();
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: String(e.message) }] };
      }
      // M13-r2 (0039): dual-mode contract. Mode discrimination lives HERE in the
      // handler — a top-level .refine() on the inputSchema would break its
      // tools/list JSON-schema property serialization (M9-2B-01, same root cause
      // as RUN_DISPATCH_INPUT). Wrong-mode input is refused with a fixed text
      // BEFORE any service/dispatch call (counts stay 0).
      const readMode = input.consultId !== undefined;
      const hasCreateField = input.brief !== undefined || input.seats !== undefined
        || input.perspectives !== undefined || input.fields !== undefined
        || input.reviewedRunId !== undefined || input.follows !== undefined
        || input.fresh !== undefined;
      if (readMode && hasCreateField) {
        return { isError: true, content: [{ type: "text", text: RUN_CONSULT_MODE_TEXT }] };
      }
      if (!readMode && (input.brief === undefined || input.seats === undefined)) {
        return { isError: true, content: [{ type: "text", text: RUN_CONSULT_MODE_TEXT }] };
      }
      // 0051 分页参数守门（全部在 service/dispatch 调用之前——拒绝时派发计数
      // 恒为 0）：create 模式禁带 seat/page；page 只与 seat 同现。
      if (!readMode && (input.seat !== undefined || input.page !== undefined)) {
        return { isError: true, content: [{ type: "text", text: RUN_CONSULT_PAGING_IN_CREATE_TEXT }] };
      }
      if (readMode && input.page !== undefined && input.seat === undefined) {
        return { isError: true, content: [{ type: "text", text: RUN_CONSULT_PAGE_WITHOUT_SEAT_TEXT }] };
      }

      // — two scope authorities, by mode:
      //   read mode (B-class): the default binding remains the DEFAULT scope
      //     (records + paging follow it; no dispatch happens on this path) —
      //     but a call may pass expectedWorkspaceRoot to prove and use that
      //     root for this read instead, so a consult created under Y stays
      //     readable without rebinding the instance-wide selection;
      //   create mode (A-class): EVERY seat's cwd, the consult record, and the
      //     transcript attribution come ONLY from this call's
      //     expectedWorkspaceRoot — proved canonical Git top-level, never the
      //     default binding / MCP roots / server config, and no session state
      //     is ever written. The binding is not resolved on this path at
      //     all (no roots/list round-trip, no 5s wait).
      let consultTarget = null;
      let effectiveRoot = null;
      if (readMode) {
        if (input.expectedWorkspaceRoot !== undefined) {
          const target = proveCallWorkspaceRoot(input.expectedWorkspaceRoot);
          if (target.error) {
            return { isError: true, content: [{ type: "text", text: target.error }] };
          }
          effectiveRoot = target.proof.root;
        } else {
          let consultBinding = { bound: false };
          try {
            consultBinding = await resolveWorkspaceBinding();
          } catch {
            consultBinding = { bound: false };
          }
          effectiveRoot = consultBinding.bound ? consultBinding.root : null;
        }
      } else {
        const target = proveCallWorkspaceRoot(input.expectedWorkspaceRoot);
        if (target.error) {
          return { isError: true, content: [{ type: "text", text: target.error }] };
        }
        consultTarget = target.proof;
        effectiveRoot = target.proof.root;
      }
      // 没有可用项目根（读模式未绑定）、也没有显式给定记录目录：拒绝，不退回
      // 进程当前目录。
      if (effectiveRoot === null && consultsDir === undefined) {
        return { isError: true, content: [{ type: "text", text: WORKSPACE_NOT_BOUND_TEXT }] };
      }
      // 决定 0111：组记录是 .wao 本地状态——effectiveRoot 是链接工作树时取其
      // 主工作树的 .wao（getWaoStateDir 重定向；读不出照旧按根自身）。
      // legacyRecordsDir = 改动前的落点（<root>/.wao/runs/consults，不重定向），
      // 只在读模式作 ENOENT 回退。
      const recordsDir = consultsDir ?? join(getWaoStateDir(effectiveRoot), "runs", "consults");
      const legacyRecordsDir = effectiveRoot === null
        ? undefined
        : join(effectiveRoot, ".wao", "runs", "consults");

      if (readMode) {
        // 找不到 / 读不了记录，与记录读到了但重渲染或投影失败，是两回事，分开报。
        let record;
        let recordDir;
        try {
          ({ record, consultsDir: recordDir } = await loadConsultRecordWithFallback({
            consultId: input.consultId,
            consultsDir: recordsDir,
            fallbackConsultsDir: legacyRecordsDir,
          }));
        } catch {
          return { isError: true, content: [{ type: "text", text: RUN_CONSULT_READ_ERROR_TEXT }] };
        }
        try {
          const result = await rerenderConsultFromRecord({
            record,
            runDir,
            consultsDir: recordDir,
            lineageDirs: [recordsDir, legacyRecordsDir],
            env: process.env,
          });
          if (input.seat !== undefined) {
            const seatResult = (result.seats ?? []).find((s) => s.agentId === input.seat);
            if (!seatResult) {
              return {
                isError: true,
                content: [{
                  type: "text",
                  text: `run_consult refused: seat not in this consult record: ${input.seat}`,
                }],
              };
            }
            const text = typeof seatResult.finalText === "string" ? seatResult.finalText : "";
            if (text.length === 0) {
              return {
                isError: true,
                content: [{
                  type: "text",
                  text: `run_consult refused: seat ${seatResult.agentId} has no final text to page ` +
                    `(runState: ${seatResult.runState}, formatState: ${seatResult.formatState})`,
                }],
              };
            }
            const sha = consultTextSha256(text);
            const textFinal = TERMINAL_STATES.includes(seatResult.runState);
            const measureForSeat = consultSeatPageMeasure(result.consultId);
            const measure = (candidate) => measureForSeat(seatResult, candidate);
            const { pages, totalChars } = paginateConsultText(text, {
              capBytes: CONSULT_PAGE_CAP_BYTES,
              measure,
            });
            const page = input.page ?? 1;
            if (page > pages.length) {
              return {
                isError: true,
                content: [{
                  type: "text",
                  text: `run_consult refused: page ${page} out of range (totalPages: ${pages.length}) — ` +
                    "re-read the receipt for the current page count",
                }],
              };
            }
            const parsed = RUN_CONSULT_OUTPUT.parse(buildConsultSeatPageView({
              consultId: result.consultId,
              seat: seatResult,
              textFinal,
              textSha256: sha,
              page,
              totalPages: pages.length,
              pageText: pages[page - 1],
            }));
            return {
              content: [{ type: "text", text: JSON.stringify(parsed) }],
              structuredContent: parsed,
            };
          }
          // 0051 回执重渲染（与 create 成功同一投影函数——同形，不造第三种形状）。
          const parsed = RUN_CONSULT_OUTPUT.parse(projectConsultReceipt(result, {
            pageMeasure: consultSeatPageMeasure(result.consultId),
          }));
          return {
            content: [{ type: "text", text: JSON.stringify(parsed) }],
            structuredContent: parsed,
          };
        } catch {
          return {
            isError: true,
            content: [{ type: "text", text: RUN_CONSULT_RENDER_ERROR_TEXT }],
          };
        }
      }

      // ---- Create mode: closed-set input checks BEFORE any dispatch. Seat ids
      // are model-supplied bounded strings (safe to name back — they are not
      // secrets); every refusal below leaves the dispatch count at 0. The
      // target (consultTarget) was already proved above — every seat's cwd and
      // the record live under THAT root, regardless of the default binding.
      const seatIds = input.seats;
      const duplicates = [...new Set(seatIds.filter((id, i) => seatIds.indexOf(id) !== i))];
      if (duplicates.length > 0) {
        return {
          isError: true,
          content: [{
            type: "text",
            text: `run_consult refused: seats must be unique (duplicates: ${duplicates.join(", ")})`,
          }],
        };
      }
      if (input.perspectives !== undefined) {
        const stray = [...new Set(
          input.perspectives.map((p) => p.agentId).filter((id) => !seatIds.includes(id)),
        )];
        if (stray.length > 0) {
          return {
            isError: true,
            content: [{
              type: "text",
              text: `run_consult refused: perspectives mention seat(s) not in seats: ${stray.join(", ")}`,
            }],
          };
        }
      }
      // Per-seat registry existence (closed-set refusal naming the missing seats).
      // An unreadable registry fails closed here — existence cannot be proven,
      // so nothing is dispatched. b158a 修复二：一次请求恰合成一个注册表句柄——
      // 入口席位检查、认证门与扇出服务共用同一个；合并停用时也把这份表交给服务
      // （与 run_dispatch 的选择器同源，入口与服务不会各判一套）。
      const consultRequestLanesDoc = readLanesDoc();
      const consultLanesMergeDoc = consultRequestLanesDoc;
      const registryAttempt = await readRegistryOfRequest(consultLanesMergeDoc);
      if (registryAttempt.error) {
        const lanesText = lanesMergeUnavailableTextOf(registryAttempt.error);
        if (lanesText !== null) {
          return { isError: true, content: [{ type: "text", text: lanesText }] };
        }
        return { isError: true, content: [{ type: "text", text: RUN_CONSULT_ERROR_TEXT }] };
      }
      const registry = registryAttempt.registry;
      // 0046 ⑨：席位门走与 CLI 同款解析——席位名可能是车道别名（本会话首腿实测
      // 踩中：MCP 门裸 getAgent 拒掉别名席位，CLI 路径在 dogfood 时已修同款）。
      // 别名表当前为空（0046 步⑥），此修复为机制一致性——未来别名回用时不再漏。
      const consultSeatLaneId = (id) => {
        try {
          registry.getAgent(id);
          return id;
        } catch {
          // fallthrough 到别名解析
        }
        try {
          const resolution = resolveDispatchTarget({
            handle: registry,
            agentId: id,
            roleLibrary: listRoleLibrary(),
          });
          return resolution.kind === "resolved" ? resolution.agentId : null;
        } catch {
          return null;
        }
      };
      const missing = seatIds.filter((id) => consultSeatLaneId(id) === null);
      if (missing.length > 0) {
        return {
          isError: true,
          content: [{
            type: "text",
            text: `run_consult refused: seat(s) not in registry: ${missing.join(", ")}`,
          }],
        };
      }
      // 0046 收口补丁（三席会审双洞之二，opus+sol 双席独立复现）：consult 扇出不
      // 经 run_dispatch 处理器——门禁必须在此逐席生效，任一席位不在清单=整体拒绝
      // 零派发（点名缺席者）。
      let gateFailingSeats;
      try {
        gateFailingSeats = await certGateFailingLanes(seatIds, registryAttempt);
      } catch (error) {
        const migrationText = registryMigrationRequiredTextOf(error);
        if (migrationText !== null) {
          return { isError: true, content: [{ type: "text", text: migrationText }] };
        }
        throw error;
      }
      if (gateFailingSeats !== null && gateFailingSeats.length > 0) {
        return {
          isError: true,
          content: [{
            type: "text",
            text: `run_consult refused by the certification-list gate (WAO_MCP_REQUIRE_CERTIFIED=1): `
              + `seat(s) ${gateFailingSeats.join(", ")} have no certified/conditional record in the certification `
              + "ledger. Consult only fans out to list members. Certify via the CLI privileged "
              + "channel (npm run reliability -- --agent <lane>), then retry.",
          }],
        };
      }

      const perspectivesBySeat = new Map(
        (input.perspectives ?? []).map((p) => [p.agentId, p.text]),
      );
      // 失败时要能说清席位派出去了没有：数派发通道真正交回 runId 的次数（调用了但
      // 抛错、或没交回 runId 的不算）。
      let seatsDispatched = 0;
      const countingDispatcher = async (request) => {
        const dispatched = await dispatcher(request);
        if (typeof dispatched?.runId === "string" && dispatched.runId.length > 0) seatsDispatched += 1;
        return dispatched;
      };
      try {
        const result = await consultService({
          briefText: input.brief,
          seats: seatIds.map((agentId) => ({
            agentId,
            ...(perspectivesBySeat.has(agentId)
              ? { perspectiveText: perspectivesBySeat.get(agentId) }
              : {}),
          })),
          ...(input.fields !== undefined ? { declaredFields: input.fields } : {}),
          ...(input.reviewedRunId !== undefined ? { reviewedRunId: input.reviewedRunId } : {}),
          ...(input.follows !== undefined ? { follows: input.follows } : {}),
          // 第 163 批：显式 fresh（开新支）与会审目标根（冻结本轮目标 SHA + 谱系
          // 私有克隆的源仓）；两者都只在本调用内生效。
          ...(input.fresh === true ? { fresh: true } : {}),
          workspaceRoot: consultTarget.root,
          // 入口已证明过一次：根和此刻的 HEAD 原样交给服务层，不再证明第二遍。
          provenWorkspace: { root: consultTarget.root, gitHead: consultTarget.gitHead },
          // 决定 0111 的旧落点：读 follows 记录、数同谱系会审记录都与状态目录合并。
          ...(legacyRecordsDir !== undefined ? { fallbackConsultsDir: legacyRecordsDir } : {}),
          budgetMs: input.waitMs,
          // MCP face domain: 0..600000 (0 = fan out + immediate point-in-time
          // snapshot). The service's own default floor (CONSULT_WAIT_MIN_MS,
          // 180000 — the consult CLI domain since 决定 0095, decoupled from the
          // wait family) is the CLI/r1 policy — injected down to this face's
          // floor here.
          budgetFloorMs: RUN_CONSULT_WAIT_MIN_MS,
          registryPath,
          // b158a 修复一/二 + 第 266 批：入口一次的注册表读取结果（句柄 + 失败原因 +
          // 车道事实 + 车道表）整个交给服务——席位身份事实/别名解析/暂停提示/派发
          // 共用；服务不重读，也不在内部降级合成。
          registryAttempt,
          runDir,
          consultsDir: recordsDir,
          cwd: consultTarget.root,
          env: process.env,
          dispatchFn: countingDispatcher,
          // 第 346 批：偏离路线的坚持理由与路线状态文件路径（旋转记录与路线
          // 状态的读写都在注入路径上——测试绝不碰真实文件）。
          ...(typeof input.why === "string" && input.why.trim().length > 0 ? { routeWhy: input.why.trim() } : {}),
          ...(routeStatePath !== undefined ? { routeStatePath } : { routeStatePath: defaultRouteStatePath() }),
        });
        // 0051：create 成功 → 机械回执（正文零携带；分页经读模式按席取）。
        // 第 156 批修正一：laneRules 在回执组装前先按 LANE_RULES_OUTPUT 严格预
        // 校验——注入缝/未来改动返回越界值时换共享降级形；会审已扇出，绝不让它
        // 回成 isError（结构化回执里 consultId 必须在）。
        const receiptSource = result.laneRules != null
          ? { ...result, laneRules: laneRulesForReceipt(result.laneRules) }
          : result;
        const parsed = RUN_CONSULT_OUTPUT.parse(projectConsultReceipt(receiptSource, {
          pageMeasure: consultSeatPageMeasure(result.consultId),
        }));
        return {
          content: [{ type: "text", text: JSON.stringify(parsed) }],
          structuredContent: parsed,
        };
      } catch (error) {
        // 决定 0128 续修：候选值不合格的创建拒绝原样回自己的固定文案（点名
        // Qn、说明约束；不含候选值原文——service 层已保证）。
        if (error instanceof DeclaredFieldRefusalError || error instanceof ConsultFollowsRefusalError) {
          return { isError: true, content: [{ type: "text", text: error.message }] };
        }
        // 第 346 批：会审席位路线核对拒派（零席位派出）——具名文案。该用的席位
        // 与不合格原因来自 Owner 路线表/注册表（可回显，同 dispatchSelectorErrorText
        // 先例）；why 入参原文不回显。
        if (error && error.name === "LaneOffRouteError") {
          const expectedText = Array.isArray(error.expected) && error.expected.length > 0
            ? error.expected.join(", ")
            : "none (the route has no order/escalate seats)";
          const offenders = Array.isArray(error.seats)
            ? error.seats.join("；")
            : String(error.reason ?? "route reason unavailable");
          return {
            isError: true,
            content: [{
              type: "text",
              text: `run_consult refused: ${LANE_OFF_ROUTE_CODE}. Consult seat(s) fail the ${error.purpose} route `
                + `(${offenders}). Seats the route expects: ${expectedText}. `
                + `To insist on these seats, pass why: "<your reason>".`,
            }],
          };
        }
        // 旧格式注册表 → 具名拒绝 + 迁移命令（零派发，不折成通用失败）。
        {
          const migrationText = registryMigrationRequiredTextOf(error);
          if (migrationText !== null) {
            return { isError: true, content: [{ type: "text", text: migrationText }] };
          }
        }
        // Any service/output failure (including an oversized or malformed
        // result object) collapses to one of two fixed safe texts — never an
        // unstructured error, never dynamic content. Which one says whether
        // seat runs may already exist.
        return {
          isError: true,
          content: [{ type: "text", text: seatsDispatched === 0 ? RUN_CONSULT_ERROR_TEXT : RUN_CONSULT_ERROR_AFTER_DISPATCH_TEXT }],
        };
      }
    },
  );
}
