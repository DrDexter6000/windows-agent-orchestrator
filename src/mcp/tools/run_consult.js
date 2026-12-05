// src/mcp/tools/run_consult.js
//
// TD-410（第 229 批）：run_consult（多席位只读会审）的输入/输出 schema、固定文案与席位分页辅助。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import { CONSULT_RESUME_OFF_REASONS } from "../../application/consultLineage.js";
import {
  CONSULT_WAIT_MAX_MS,
  consultTextSha256,
} from "../../application/consultService.js";
import { DISPATCH_LABEL_MAX_CHARS } from "../../application/dispatchLabel.js";
import { TERMINAL_STATES } from "../../transcript.js";
import { LANE_RULES_OUTPUT } from "./shared.js";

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
  // 第 155 批：这是哪一场会审的下一轮（轮次 = 那一场 + 1，第 2 轮起结果带提醒；不阻止）。
  follows: z.string().min(1).max(128).regex(/^consult_[A-Za-z0-9_-]+$/).optional(),
  // 第 163 批（TD-371）：默认续接各席自己上一轮的 provider 会话；fresh:true 显式
  // 开新支（与 run_dispatch 的 fresh 同名同义），之后 follows 这场会审接这条支。
  fresh: z.boolean().optional(),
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
  // 第 155 批：第 2 轮起才带（round + 提醒原文）；第 1 轮回执与改前逐字节相同。
  round: z.number().int().positive().optional(),
  roundAdvisory: z.string().optional(),
  // 第 163 批：本轮冻结的目标提交 SHA（整场会审所有席位共用；读取模式经记录回放）。
  targetSha: z.string().max(64).optional(),
  // 第 156 批：会审 label `[席位A+席位B] <任务书标题>`（服务在扇出时算好、随组
  // 记录持久；读取模式经记录回放）与 laneRules（创建路径快照；读取模式不带）。
  label: z.string().min(1).max(DISPATCH_LABEL_MAX_CHARS).optional(),
  laneRules: LANE_RULES_OUTPUT.optional(),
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
