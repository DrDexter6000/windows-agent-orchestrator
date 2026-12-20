// scripts/reliability/laneStats.mjs
//
// Lane statistics: the deterministic in-service facts that together with the
// exam support the lane profile's measured stars (docs/team-roles.md「车道与角色
// 的事实在哪里」). Read-only, no advice stars, no ranking, no recommendation —
// judgment stays with the Lead. The CLI entry is scripts/lane-stats-cli.mjs.
//
// Output has three sections:
//   1. write code — per lineage (a delivery dispatch plus its whole run_continue
//      chain, attributed to the root run's lane): landing rate; first-round
//      landing rate (denominator = lineages whose root run has a delivery
//      record); first-delivery verification one-pass rate (denominator =
//      lineages whose root run has a COMPARABLE verification result, i.e. passed
//      or failed; no delivery / no result / an explicit "unavailable" are
//      reported on one separate line and never counted as failures);
//      review-forced continuation rounds (a FIX_FIRST verdict bound to the
//      parent must PREDATE the continuation dispatch; average + distribution);
//      worker-question rounds (terminal reason worker_question; counted
//      separately as leadQuestionRounds — never a failed round and never a
//      review-fix round; the round that answers it is judged against the last
//      non-question ancestor; landing-rate denominators unchanged; text shows
//      the number only when above zero);
//      re-review-still-FIX_FIRST split BY REVIEWING SEAT LANE (denominator =
//      distinct review-forced continuation rounds per lane); review coverage of
//      accepted lineages (at least one round bound via --reviewed-run, plus
//      per-seat consult counts from full consult records regardless of --since,
//      deduplicating same-lane seats within one consult); landed cost &
//      duration medians across accepted lineages (per-round self usage via
//      src/metrics.js so session-cumulative continuations do not double-count,
//      split into fresh tokens and cache reads per backend class declarations;
//      lineages with any round missing usage or unknown scope are excluded from
//      the token median and counted as "缺用量 N"; worker duration summed from
//      dispatch to each round's terminal state event, excluding verification and
//      Lead wait); all split by the lineage's UNION of every round's delivered
//      changed-file paths (1–3 / 4–10 / >10 — a continuation started from an
//      already-accepted delivery only carries its increment, so the union is
//      the lineage's real size), plus the total;
//   2. review seats — the tightness facts below plus two correctness proxies
//      computed from the full records, restricted to lineages inside the time
//      window (a window outside the lineage's root excludes its 漏判 / 未被采纳
//      from BOTH the text and the JSON), with the same ordering rule (a lenient
//      seat whose consult had a co-seat FIX_FIRST verdict BEFORE a continuation
//      of the reviewed run = 漏判; a FIX_FIRST seat whose reviewed delivery was
//      accepted with no continuation after THAT SEAT's own verdict = 未被采纳);
//   3. candidate exam questions — accepted lineages with 2+ review-forced
//      rounds and test files really ADDED by those rounds (git diff A status
//      between the parent and child delivery commits; modified/deleted/renamed
//      paths do not count; a lineage whose comparison objects are missing is
//      listed separately as "无法比较"), infra-caused rounds excluded (quota /
//      network / timeout categories, plus stall-evidence failures diagnosed as
//      unknown), split-review consults whose FIX_FIRST verdict predates a
//      continuation of the reviewed run, and all-pass reviews whose delivery was
//      accepted 14+ days ago.
//
//   A member transcript whose JSON does not fully parse is still used as far as
//   it parses: the facts prove the lineage membership, the lineage is marked
//   "transcript incomplete" (and counts in the unsettled total as well as in its
//   own separate line; never silently dropped, which would let the parent
//   decision pose as the last round).
//
// Reused readers (no second transcript parser, no second delivery-verdict rule,
// no second lineage/state rule):
//   - lineageMemberFiles / lineageRootFromEvents (src/application/lineageClose.js)
//     — where transcripts live and each run's lineage root;
//   - continuationFactCandidates / resolveContinuationParentEdge
//     (src/application/continuationParentEdge.js) — the PROVEN parent edge;
//     a continuation without a proven edge marks its lineage "关系读不全";
//   - boundReportScope / runUsageFacts / selfUsages / usageTotals
//     (src/metrics.js) + findFirstBound / findState / findStateEvidence /
//     TERMINAL_STATES (src/transcript.js) — dispatch time (first
//     run.background_submitted, else run.started ts), settlement state,
//     terminal time, and per-round self token usage (fresh vs cached);
//   - validateDeliveryFacts (src/transcript.js) — the run-bound delivery verdict
//     (run.delivery_accepted / run.delivery_rejected) and the DeliveryRef
//     changed-file list;
//   - diagnoseFailure (src/diagnosis.js) — the closed-set diagnosis category of a
//     continuation's parent (only parents of continuations are diagnosed) and its
//     evidence facts (stall close-out evidence, incl. the unknown category);
//   - parseTranscriptText (src/transcript.js) per line when a whole-transcript
//     read rejects (half-written tail / corrupt line): read as far as it parses;
//   - gitProbeEnv (src/delivery.js) + a FIXED read-only git invocation between
//     the parent and child delivery commits — `--no-optional-locks`,
//     `-c core.quotePath=false`, `--find-renames=100%`, `--no-relative`,
//     `--ignore-submodules=none`, `--name-status -z` (NUL split) and
//     GIT_NO_LAZY_FETCH=1, with git's location variables (GIT_DIR and friends)
//     stripped, so the result never depends on the local git config, never
//     quotes non-ASCII paths and never fetches missing objects from a remote or
//     the target repository. Where those two commits can be read is ONE ordered
//     chain: the recorded worktree/cwd as-is, then the nearest still-existing
//     parent directory of each candidate path (a reclaimed worktree's parent is
//     often still inside the repository; a directory from which git resolves no
//     repository counts as unreadable), then the reclaim archive's bundles
//     (`<runDir's parent>/runs-archive/**/*.bundle`, only commits listed as
//     heads). Read c only fetches those local bundles into ONE temporary bare
//     repository under os.tmpdir() — built lazily on first use, one fetch per
//     bundle, removed on every exit — and never writes the target repository or
//     the archive. Only status A counts as "new test file"; only a
//     content-identical rename is an R entry (exact matching, not affected by
//     the local diff.renameLimit), so a delete-plus-similar-add in the same
//     round stays D+A and still counts as an addition. Modified/deleted paths do
//     not count. Only when all three reads fail is the round left null and the
//     lineage listed as "无法比较" instead of guessed;
//   - the consult record collection below — consult records, the --reviewed-run
//     binding, each seat's verdict and its terminal time.
//
// A seat's verdict is the declared Q1 value that WAO's consult field parser
// (attributeReply + compareFields, decision 0128 adjacency rule) finds in the
// seat's final reply (source "declared"). When the consult declared no Q1 field
// (fieldsDeclared marks the Q1 declaration only), inferVerdict reads the verdict
// word from the head of the final reply (source "inferred"); a declared-but-
// unread Q1 is NEVER re-inferred (decision 0128 续修: the tightened rule may
// only turn an ambiguous read into unfilled — inference must not flip it back,
// e.g. "Q1: FAIL 只是反例，最终结论是 PASS" stays unfilled). A seat with no
// verdict counts as not answered — split per decision 0128 into undeclared (no
// declared Q1, or a standalone review) and declaredUnfilled (Q1 declared but the
// seat filled none); only the latter is a lane signal. Pairwise stricter/
// lenient/same comparisons cover every consult with 2+ seats whose verdicts are
// in VERDICT_RANK, declared or inferred; standalone review runs have no co-seat
// and never compare.
//
// Sources (all read-only): this checkout's consult record directories
// (defaultConsultDirs), other projects' consult directories discovered from
// transcript project facts (discoverProjectConsultDirs), and standalone
// review runs — roleId auditor/reviewer with a runId-bound read-only
// declaration in project buckets (collectStandaloneReviews).

import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { attributeReply, compareFields, extractFinalAssistantText, observeSeatRun } from "../../src/application/consultService.js";
import { continuationFactCandidates, resolveContinuationParentEdge } from "../../src/application/continuationParentEdge.js";
import { lineageMemberFiles, lineageRootFromEvents } from "../../src/application/lineageClose.js";
import { diagnoseFailure } from "../../src/diagnosis.js";
import { gitProbeEnv } from "../../src/delivery.js";
import { boundReportScope, runUsageFacts, selfUsages, usageTotals } from "../../src/metrics.js";
import { PROJECT_RECORD_NAME, resolveTranscriptPath } from "../../src/projectBuckets.js";
import {
  findFirstBound,
  findState,
  findStateEvidence,
  isWorkerQuestionTerminal,
  parseTranscriptText,
  readTranscript,
  TERMINAL_STATES,
  validateDeliveryFacts,
} from "../../src/transcript.js";

export const VERDICT_RANK = Object.freeze({ FIX_FIRST: 2, PASS_WITH_NOTES: 1, PASS: 0 });

// ── inferVerdict：从最终答复的开头行读结论词（纯函数） ──
//
// 结论词必须落在"结论位置"：行首，或行首结论标签（可选分隔符、可选修饰词、
// 可选否定词）之后。句中、测试计数（184 passed）、fail() 之类的词不算。
// PASS 类词前紧挨否定（中间只许空格和 **）改判 FIX_FIRST。

const VERDICT_WORDS = [
  ["FIX_FIRST", ["FIX_FIRST", "FIX-FIRST", "FAIL", "FAILED", "REJECT", "REJECTED", "NO-GO", "NO GO", "NO_GO", "BLOCK", "BLOCKING", "BLOCKED", "CHANGES_REQUESTED", "CHANGES REQUESTED", "GO-WITH-CHANGES", "ADJUST", "不通过", "不能合并", "先修"]],
  ["PASS_WITH_NOTES", ["PASS_WITH_NOTES", "PASS-WITH-NOTES", "APPROVE_WITH_NOTES", "APPROVE-WITH-NOTES", "有条件通过", "带建议通过"]],
  ["PASS", ["PASS", "PASSED", "GO", "APPROVE", "APPROVED", "LGTM", "MERGE", "CLOSED", "通过", "可以合并"]],
];
// 英文词（可打印 ASCII，含连字符/空格/下划线）大小写不敏感整词匹配；中文词按
// 子串匹配。同位置取最长词（PASS_WITH_NOTES 胜过 PASS，NO GO 胜过 GO）。
const ASCII_WORD = /^[\x21-\x7e]+$/;
const VERDICT_TOKENS = VERDICT_WORDS
  .flatMap(([verdict, words]) => words.map((word) => ({ word, lower: word.toLowerCase(), verdict, ascii: ASCII_WORD.test(word) })))
  .sort((a, b) => b.word.length - a.word.length);

// 行首结论标签（英文大小写不敏感）。Q1 后必须是分隔符才算标签（Q1PASS 不剥）。
const VERDICT_LABELS = [
  { text: "Decision" },
  { text: "Verdict" },
  { text: "Overall" },
  { text: "总体结论" },
  { text: "本席结论" },
  { text: "本席意见" },
  { text: "会审意见" },
  { text: "总判定" },
  { text: "结论" },
  { text: "判定" },
  { text: "意见" },
  { text: "Q1", q1: true },
].map((label) => ({ ...label, lower: label.text.toLowerCase(), ascii: /^[\x21-\x7e]+$/.test(label.text) }));
const MODIFIERS = ["整体", "总体", "最终", "本席"];
// 否定词（PASS 类前紧挨时改判 FIX_FIRST）；英文要是独立的词。
const NEGATIONS = ["暂不", "没有", "无法", "不能", "尚未", "不", "未", "don't", "not", "no"]
  .map((text) => ({ text, lower: text.toLowerCase(), ascii: ASCII_WORD.test(text) }))
  .sort((a, b) => b.text.length - a.text.length);

const WORD_CHAR = /[A-Za-z0-9_]/;
const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const LEADING_MARKDOWN_RE = /^(?:[#>*-])[ \t]*/;
const LABEL_SEP_RE = /^[.*：:—\-\s]+/; // 标签后：. : ： — - 空格和 **
const SPACE_RUN_RE = /^[\s*]+/; // 否定词与结论词之间只许空格和 **

/** 反复去行首 Markdown 标记（#、>、-、* 及其后空格；## 与 ** 逐个剥掉）。 */
function stripLeadingMarkers(line) {
  let s = line;
  for (let next = s.replace(LEADING_MARKDOWN_RE, ""); next !== s; next = s.replace(LEADING_MARKDOWN_RE, "")) {
    s = next;
  }
  return s;
}

function matchLabel(lower, line) {
  for (const label of VERDICT_LABELS) {
    if (!lower.startsWith(label.lower)) continue;
    const after = line[label.text.length] ?? "";
    if (label.q1) {
      // Q1 粘连检查：后面必须是分隔符（. : ： 空格 **）或行尾才算标签。
      if (after !== "" && !/^[.:：*\s]$/.test(after)) continue;
    } else if (label.ascii && WORD_CHAR.test(after)) {
      continue; // Overall2 这类粘连不算标签
    }
    return label.text.length;
  }
  return 0;
}

/**
 * 在 pos 处匹配结论词：取本位置能匹配的最长词；它的后边界失败则本位置作废，
 * **不退回同位置更短的词**（GO-WITH-CHANGES需要补证 不是 GO）。判断后邻前先
 * 视 ** 已剥离（**通过**率 的后邻是 率）；结论词后紧跟 "(" 是函数调用（fail()），
 * 不算结论。
 */
function matchTokenAt(lower, line, pos) {
  let best = null;
  for (const t of VERDICT_TOKENS) {
    if (t.ascii ? lower.startsWith(t.lower, pos) : line.startsWith(t.word, pos)) {
      best = t; // VERDICT_TOKENS 按词长降序：首个匹配即最长
      break;
    }
  }
  if (best === null) return null;
  let after = pos + best.word.length;
  while (line[after] === "*") after += 1;
  const ch = line[after] ?? "";
  if (ch === "(") return null;
  if (ch !== "" && (CJK_CHAR.test(ch) || (best.ascii && WORD_CHAR.test(ch)))) return null;
  return { verdict: best.verdict, token: best.word };
}

/**
 * 否定词 + 空格/** + 结论词：PASS / PASS_WITH_NOTES 类改判 FIX_FIRST（暂不
 * MERGE、NOT PASS_WITH_NOTES）；被否定的 FIX_FIRST 类不是真实结论——返回 null
 * （NO CHANGES REQUESTED、不需要先修 记未识别）。
 */
function matchNegatedTokenAt(lower, line, pos) {
  for (const neg of NEGATIONS) {
    const matched = neg.ascii ? lower.startsWith(neg.lower, pos) : line.startsWith(neg.text, pos);
    if (!matched) continue;
    const afterNeg = line[pos + neg.text.length] ?? "";
    if (neg.ascii && WORD_CHAR.test(afterNeg)) continue; // nothing/nope 不是否定
    const rest = pos + neg.text.length + (SPACE_RUN_RE.exec(line.slice(pos + neg.text.length))?.[0].length ?? 0);
    const hit = matchTokenAt(lower, line, rest);
    if (hit === null) continue;
    if (hit.verdict === "FIX_FIRST") return null;
    return { verdict: "FIX_FIRST", token: hit.token };
  }
  return null;
}

/** 一行（已去行首标记）是否命中结论：行首或"标签(+修饰词)"后跟结论词，否定改判。 */
function verdictOnLine(line) {
  const lower = line.toLowerCase();
  let pos = matchLabel(lower, line);
  pos += LABEL_SEP_RE.exec(line.slice(pos))?.[0].length ?? 0;
  for (const modifier of MODIFIERS) {
    if (line.startsWith(modifier, pos)) {
      pos += modifier.length + (LABEL_SEP_RE.exec(line.slice(pos + modifier.length))?.[0].length ?? 0);
      break;
    }
  }
  return matchTokenAt(lower, line, pos) ?? matchNegatedTokenAt(lower, line, pos);
}

/**
 * 从席位最终答复推断结论（纯函数）。只看前 3 个非空行：去掉行首 Markdown 标记
 * 后，结论词须在行首或行首结论标签（Q1/Verdict/Overall/Decision/结论/判定/
 * 意见……）之后（标签后可跟分隔符、修饰词、否定词），否则不算——句中词、测试
 * 计数（184 passed）、fail() 都不认；结论词后紧邻汉字（通过率）也不认。PASS
 * 类词前紧挨否定（不/暂不/未/没有/无法/不能/尚未/not/no/don't）改判 FIX_FIRST。
 * @param {string} finalText
 * @returns {{verdict: string, token: string, line: string}|null} line 是命中的原始行（截到 120 字符）。
 */
export function inferVerdict(finalText) {
  const lines = String(finalText ?? "").split(/\r?\n/).filter((l) => l.trim().length > 0).slice(0, 3);
  for (const raw of lines) {
    const hit = verdictOnLine(stripLeadingMarkers(raw));
    if (hit !== null) return { verdict: hit.verdict, token: hit.token, line: raw.slice(0, 120) };
  }
  return null;
}

// ── 聚合（纯函数；计数用 Map 防 constructor 这类键名踩原型） ──

function tally(map, key) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function countAnswered(L, seat) {
  L.seats += 1;
  if (typeof seat.q1 !== "string") {
    // 决定 0128：认不出拆两类——声明了字段但未填（车道信号）与没声明字段
    //（会审或独立会审）也推断不到。
    if (seat.fieldsDeclared) L.declaredUnfilled += 1; else L.undeclared += 1;
    return;
  }
  L.answered += 1;
  if (seat.source === "inferred") L.inferred += 1; else L.declared += 1;
  tally(L.verdicts, seat.q1);
}

/** 会审里结论属于 VERDICT_RANK 的席位数（比较资格的口径，不论声明还是推断）。 */
export function ratedSeatCount(consult) {
  return (consult?.seats ?? []).filter((s) => typeof s?.q1 === "string" && Object.hasOwn(VERDICT_RANK, s.q1)).length;
}

/**
 * Per-lane counts (pure). Seats: {lane, q1, source?, fieldsDeclared?}（source
 * 缺省按 declared 计；fieldsDeclared 标记席位所在会审声明了 Q1 闭集——专指
 * Q1，决定 0128 认不出拆类的依据，独立会审运行恒不带）。
 * @param {Array<{seats: Array<{lane: string, q1: string|null, source?: string, fieldsDeclared?: boolean}>}>} consults
 * @param {Array<{lane: string, q1: string|null, source?: string}>} [standaloneReviews]
 *   独立会审运行（每条一次 review）；只计数，不参与比较。
 * @returns {Record<string, {seats: number, answered: number, declared: number, inferred: number,
 *   undeclared: number, declaredUnfilled: number,
 *   verdicts: Record<string, number>, stricterThan: Record<string, number>,
 *   lenientThan: Record<string, number>, sameAs: Record<string, number>}>}
 */
export function aggregateSeatVerdicts(consults, standaloneReviews = []) {
  // 车道键用 Map：constructor/__proto__ 这类名字不能踩对象原型（??= 会读到
  // Object.prototype.constructor 而丢车道）。
  const per = new Map();
  const lane = (id) => {
    let L = per.get(id);
    if (L === undefined) {
      L = {
        seats: 0, answered: 0, declared: 0, inferred: 0, undeclared: 0, declaredUnfilled: 0,
        verdicts: new Map(), stricterThan: new Map(), lenientThan: new Map(), sameAs: new Map(),
      };
      per.set(id, L);
    }
    return L;
  };
  for (const c of consults) {
    for (const s of c.seats ?? []) countAnswered(lane(s.lane), s);
    const rated = (c.seats ?? []).filter((s) => typeof s.q1 === "string" && Object.hasOwn(VERDICT_RANK, s.q1));
    if (rated.length < 2) continue;
    for (const a of rated) {
      for (const b of rated) {
        if (a === b || a.lane === b.lane) continue; // 同车道配对不自比
        const diff = VERDICT_RANK[a.q1] - VERDICT_RANK[b.q1];
        const L = lane(a.lane);
        tally(diff > 0 ? L.stricterThan : diff < 0 ? L.lenientThan : L.sameAs, b.lane);
      }
    }
  }
  for (const r of standaloneReviews) countAnswered(lane(r.lane), r);
  // Object.fromEntries 用 defineProperty 落键，__proto__/constructor 也是安全自有键。
  return Object.fromEntries([...per].map(([id, L]) => [id, {
    seats: L.seats,
    answered: L.answered,
    declared: L.declared,
    inferred: L.inferred,
    undeclared: L.undeclared,
    declaredUnfilled: L.declaredUnfilled,
    verdicts: Object.fromEntries(L.verdicts),
    stricterThan: Object.fromEntries(L.stricterThan),
    lenientThan: Object.fromEntries(L.lenientThan),
    sameAs: Object.fromEntries(L.sameAs),
  }]));
}

// ── 收集（只读） ──

/** Consult record directories of a WAO checkout: its own, each dev worktree's, and the archive. */
export function defaultConsultDirs(root) {
  const dirs = [join(root, ".wao", "runs", "consults")];
  const worktrees = join(root, ".dev", "wt");
  if (existsSync(worktrees)) {
    for (const name of readdirSync(worktrees)) dirs.push(join(worktrees, name, ".wao", "runs", "consults"));
  }
  const archive = join(root, "runs-archive");
  if (existsSync(archive)) {
    for (const month of readdirSync(archive)) {
      const base = join(archive, month, "consult-records-dev-worktrees");
      if (existsSync(base)) for (const batch of readdirSync(base)) dirs.push(join(base, batch));
    }
  }
  return dirs.filter((d) => existsSync(d));
}

/** 规范化路径键（正斜杠 + 去尾斜杠 + 小写；Windows 不区分大小写）。 */
function dirKey(path) {
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** 目录列表按规范化路径去重（保序，首个胜出）。 */
export function dedupeDirs(dirs) {
  const seen = new Set();
  const out = [];
  for (const dir of dirs) {
    const key = dirKey(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

/**
 * 全部会审记录（不限时间窗）的席位 runId 集——独立会审的排除面。窗外会审的
 * 席位也不得被当成独立会审。只读，坏记录跳过。
 */
export function consultSeatRunIds({ dirs }) {
  const ids = new Set();
  for (const dir of dirs) {
    let names;
    try { names = readdirSync(dir).filter((n) => /^consult_.*\.json$/.test(n)); } catch { continue; }
    for (const name of names.sort()) {
      let rec;
      try { rec = JSON.parse(readFileSync(join(dir, name), "utf8")); } catch { continue; }
      for (const s of Array.isArray(rec?.seats) ? rec.seats : []) {
        // 坏席位（null/非对象/缺 agentId 或 runId）跳过不计：无法回链到运行的
        // 席位不是可统计证据（与 collectConsults 同一取舍）。
        if (s === null || typeof s !== "object") continue;
        if (typeof s.agentId !== "string" || s.agentId.length === 0 || typeof s.runId !== "string") continue;
        ids.add(s.runId);
      }
    }
  }
  return ids;
}

// 转录扫描：先读有界头部（project 事实与 run.started/只读声明都在最前几行），
// 判定事实超出头窗才回退整读。坏行跳过。读头用循环 readSync 到读满或真 EOF。
const HEAD_SCAN_BYTES = 64 * 1024;

// 测试缝：注入头窗读取的 readSync（短读重试用）；生产为 null。
export const headReadSync = { fn: null };

function readHeadSlice(path) {
  const rd = headReadSync.fn ?? readSync;
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(HEAD_SCAN_BYTES);
    let total = 0;
    for (;;) {
      const n = rd(fd, buf, total, buf.length - total, total);
      if (n === 0) break; // 真到 EOF
      total += n;
      if (total === buf.length) break;
    }
    return buf.subarray(0, total);
  } finally {
    closeSync(fd);
  }
}

function parseEventLine(line) {
  if (line.trim().length === 0) return null;
  try { return JSON.parse(line); } catch { return null; }
}

function* transcriptEvents(path) {
  const head = readHeadSlice(path);
  const text = head.toString("utf8");
  const eof = head.length < HEAD_SCAN_BYTES;
  const lines = text.split(/\r?\n/);
  const complete = eof ? lines : lines.slice(0, -1); // 头窗截断时丢掉不完整的尾行
  let nonEmpty = 0;
  for (const line of complete) {
    const ev = parseEventLine(line);
    if (line.trim().length > 0) nonEmpty += 1;
    if (ev !== null) yield ev;
  }
  if (eof) return;
  let full;
  try { full = readFileSync(path, "utf8"); } catch { return; }
  let skipped = 0;
  for (const line of full.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    skipped += 1;
    if (skipped <= nonEmpty) continue; // 头窗已交付的行不重复
    const ev = parseEventLine(line);
    if (ev !== null) yield ev;
  }
}

/** project.key 是否为带盘符的绝对路径（Windows）；非 Windows 用 isAbsolute。 */
function isProjectKeyAbsolute(key) {
  return process.platform === "win32" ? /^[A-Za-z]:[\\/]/.test(key) : isAbsolute(key);
}

/** 转录里第一个 project 归属事实的 key（绝对路径；kind 非 project 或没有则 null）。 */
function firstProjectKey(path) {
  try {
    for (const ev of transcriptEvents(path)) {
      const project = ev?.project;
      if (project?.kind === "project" && typeof project.key === "string" && isProjectKeyAbsolute(project.key)) {
        return project.key;
      }
    }
  } catch { return null; }
  return null;
}

/**
 * 从 runDir 的项目桶转录的 project 事实发现各项目的会审记录目录
 * （<key>/.wao/runs/consults，必须是目录）。每个桶读到一个 key 就够（桶内运行
 * 共享归属）；按规范化路径去重。只读；坏桶/坏转录/坏路径逐个跳过。
 */
export function discoverProjectConsultDirs(runDir) {
  const out = [];
  const seen = new Set();
  let buckets;
  try { buckets = readdirSync(join(runDir, "projects")); } catch { return out; }
  for (const bucket of [...buckets].sort()) {
    const bucketDir = join(runDir, "projects", bucket);
    let names;
    try { names = readdirSync(bucketDir).filter((n) => n.endsWith(".jsonl")).sort(); } catch { continue; }
    for (const name of names) {
      const key = firstProjectKey(join(bucketDir, name));
      if (key === null) continue; // 该转录无归属事实，看桶内下一个
      const dir = join(key, ".wao", "runs", "consults");
      try {
        if (statSync(dir).isDirectory() && !seen.has(dirKey(dir))) {
          seen.add(dirKey(dir));
          out.push(dir);
        }
      } catch { /* 不存在/不可 stat：本桶结束 */ }
      break; // 每个桶读到一个 key 就够
    }
  }
  return out;
}

/**
 * 独立会审运行（只读收集）：runDir 项目桶（有 .project.json 的桶——决定 0050：
 * 保留桶无记录）里 roleId 为 auditor/reviewer、带 runId 绑定的
 * run.read_only_declared、且 runId 不是已收集会审席位的运行。started 与只读声明
 * 都按事件 runId === 文件名 runId 绑定（照 src/application/runReadOnlyObservation.js）；
 * 跨桶按 runId 去重。时间按 run.started 的 ts 落在 [since, until)；车道取 laneId
 * （缺省用 agentId）。最终答复经 observeSeatRun 取 finalText 后用 inferVerdict 推断。
 * @returns {Promise<Array<{runId: string, lane: string, ts: string, q1: string|null, source?: "inferred"}>>}
 */
export async function collectStandaloneReviews({ runDir, since = null, until = null, excludeRunIds = new Set(), observeFn = observeSeatRun }) {
  const out = [];
  const seenRunIds = new Set();
  let buckets;
  try { buckets = readdirSync(join(runDir, "projects")); } catch { return out; }
  for (const bucket of [...buckets].sort()) {
    const bucketDir = join(runDir, "projects", bucket);
    if (!existsSync(join(bucketDir, PROJECT_RECORD_NAME))) continue; // 只扫项目桶
    let names;
    try { names = readdirSync(bucketDir).filter((n) => n.endsWith(".jsonl")).sort(); } catch { continue; }
    for (const name of names) {
      const facts = standaloneRunFacts(join(bucketDir, name), name.slice(0, -".jsonl".length));
      if (facts === null) continue;
      if (seenRunIds.has(facts.runId) || excludeRunIds.has(facts.runId)) continue;
      seenRunIds.add(facts.runId);
      if ((since && facts.ts < since) || (until && facts.ts >= until)) continue;
      let q1 = null;
      try {
        const observed = await observeFn({ runId: facts.runId, runDir });
        const hit = inferVerdict(observed?.finalText ?? "");
        if (hit !== null) q1 = hit.verdict;
      } catch {
        q1 = null;
      }
      out.push({ runId: facts.runId, lane: facts.lane, ts: facts.ts, q1, ...(q1 === null ? {} : { source: "inferred" }) });
    }
  }
  return out;
}

/** 转录是否为独立会审运行；是则返回 {runId, lane, ts}，否则 null。 */
function standaloneRunFacts(path, fileRunId) {
  let started = null;
  let readOnly = false;
  try {
    for (const ev of transcriptEvents(path)) {
      const kind = ev?.project?.kind;
      if (typeof kind === "string" && kind !== "project") return null; // 非项目归属（探针桶）不算
      if (started === null && ev?.type === "run.started" && ev.runId === fileRunId) started = ev;
      if (ev?.type === "run.read_only_declared" && ev.runId === fileRunId) readOnly = true;
      if (started !== null && started.roleId !== "auditor" && started.roleId !== "reviewer") return null;
      if (started === null || !readOnly) continue;
      const lane = typeof started.laneId === "string" && started.laneId.length > 0 ? started.laneId : started.agentId;
      if (typeof lane !== "string" || lane.length === 0 || typeof started.ts !== "string") return null;
      return { runId: started.runId, lane, ts: started.ts };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 只读观察一个席位运行，供会审统计用：最终答复文本 + 终态与终态时刻。
 *
 * 与 observeSeatRun 同一组读法（boundReportScope 绑定 → findStateEvidence 取状态与
 * 依据事件 → extractFinalAssistantText 取最终答复），只多带 `terminalAt`——判出
 * 结论的时刻，用来证明"判 FIX_FIRST 的会审早于这轮续修的派发"。不另写转录解析。
 * 席位不是终态时 terminalAt 为 null（没有判决时刻，统计侧不拿它当证据）。
 *
 * @returns {Promise<{runState: string, terminal: boolean, terminalAt: string|null, finalText: string}>}
 */
export async function observeSeatForVerdict({ runId, runDir, readTranscriptFn = readTranscript }) {
  const events = await readTranscriptFn(resolveTranscriptPath(resolve(runDir), runId));
  const scope = boundReportScope(events, runId) ?? events;
  const evidence = findStateEvidence(scope);
  const terminal = TERMINAL_STATES.includes(evidence.state);
  const terminalEvent = terminal && evidence.index >= 0 ? scope[evidence.index] : null;
  return {
    runState: evidence.state,
    terminal,
    terminalAt: typeof terminalEvent?.ts === "string" ? terminalEvent.ts : null,
    finalText: extractFinalAssistantText(events, { runId }),
  };
}

/**
 * Read consult records (deduplicated by consultId, createdAt in [since, until)) and each seat's
 * verdict from its run transcript. Read-only; an unreadable record or directory is skipped, an
 * unreadable seat run counts as not answered. A seat's verdict: when the consult declared Q1, the value the
 * consult field parser reads (source "declared"; declared but unfilled stays unfilled, never inferred);
 * only when Q1 was not declared, inferVerdict on the final reply (source "inferred").
 * Each record also carries `reviewedRunId` (the --reviewed-run binding, null for a
 * plan review) so the seat proxies can reach the reviewed run's delivery verdict;
 * each seat carries `at` (its run's terminal time) when the seat run ended, the
 * fact that proves the verdict existed before a continuation was dispatched.
 */
export async function collectConsults({ dirs, runDir, since = null, until = null, observeFn = observeSeatForVerdict }) {
  const seen = new Set();
  const out = [];
  for (const dir of dirs) {
    let names;
    try { names = readdirSync(dir).filter((n) => /^consult_.*\.json$/.test(n)).sort(); } catch { continue; }
    for (const name of names) {
      let rec;
      try { rec = JSON.parse(readFileSync(join(dir, name), "utf8")); } catch { continue; }
      const createdAt = typeof rec?.createdAt === "string" ? rec.createdAt : "";
      if (typeof rec?.consultId !== "string" || seen.has(rec.consultId)) continue;
      if ((since && createdAt < since) || (until && createdAt >= until)) continue;
      seen.add(rec.consultId);
      const q1Values = Array.isArray(rec.declaredFields?.Q1) ? rec.declaredFields.Q1 : [];
      const seats = [];
      // 坏席位（null/非对象/缺 agentId 或 runId）跳过不计：无法回链到运行的席位
      // 不是可统计证据；seats 非数组按零席位处理（会审本身仍计入）。
      for (const s of Array.isArray(rec.seats) ? rec.seats : []) {
        if (s === null || typeof s !== "object") continue;
        if (typeof s.agentId !== "string" || s.agentId.length === 0 || typeof s.runId !== "string") continue;
        let q1 = null;
        let source = null;
        let finalText = null;
        let at = null;
        try {
          const observed = await observeFn({ runId: s.runId, runDir });
          finalText = observed?.finalText ?? "";
          if (typeof observed?.terminalAt === "string") at = observed.terminalAt;
          const { fieldValues } = compareFields({ [s.agentId]: attributeReply(finalText) }, { Q1: q1Values });
          q1 = fieldValues.Q1?.[s.agentId] ?? null;
        } catch {
          q1 = null;
          finalText = null;
          at = null;
        }
        if (q1 !== null) {
          source = "declared";
        } else if (q1Values.length === 0 && finalText !== null) {
          // 决定 0128 续修：声明了 Q1 的会审，声明提取是唯一来源——取不到就算
          // declaredUnfilled，不回退推断（推断会把收紧后如实记未填的含糊值再
          // 翻成结论，甚至翻成相反的结论）。
          const hit = inferVerdict(finalText);
          if (hit !== null) {
            q1 = hit.verdict;
            source = "inferred";
          }
        }
        // fieldsDeclared（决定 0128）：本会审声明了 Q1 闭集（专指 Q1）——席位
        // 认不出时 aggregateSeatVerdicts 据此拆 declaredUnfilled 与 undeclared。
        seats.push({
          lane: s.agentId, runId: typeof s.runId === "string" ? s.runId : null, q1,
          ...(q1Values.length > 0 ? { fieldsDeclared: true } : {}),
          ...(q1 === null ? {} : { source }),
          ...(at === null ? {} : { at }),
        });
      }
      out.push({
        consultId: rec.consultId,
        createdAt,
        // 被审运行绑定（--reviewed-run）：方案会审没有该字段 → null。代理与候选
        // 清单按它回链到运行的交付裁决与续修。
        reviewedRunId: typeof rec.reviewedRunId === "string" && rec.reviewedRunId.length > 0 ? rec.reviewedRunId : null,
        seats,
      });
    }
  }
  return out;
}

/** 会审席位对错代理的零值（纯函数渲染与聚合共用）。 */
const EMPTY_PROXY = Object.freeze({
  splitLenientSeats: 0, missedFixFirst: 0, fixFirstAcceptedSeats: 0, fixFirstNotAdopted: 0,
});

/**
 * Plain-text seat report: one header line, then two lines per lane (pure).
 * With `proxies` (aggregateReviewProxies output, restricted to lineages inside
 * the time window) one extra line lists EVERY lane's proxy counts — the same
 * object the JSON emits, so the two outputs can never disagree; lanes without
 * windowed seat records still show up here.
 */
export function renderSeatStats({ consults, standaloneReviews = [], lanes, proxies = null }) {
  const list = (counts) => {
    const parts = Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k} ${v}`);
    return parts.length > 0 ? parts.join(", ") : "-";
  };
  const withRated = consults.filter((c) => ratedSeatCount(c) >= 2).length;
  const lines = [`consults ${consults.length} (with 2+ rated seats ${withRated}), standalone reviews ${standaloneReviews.length}`];
  for (const [id, L] of Object.entries(lanes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    // 决定 0128：认不出拆两类并显示两个数——declaredUnfilled 才是车道信号。
    lines.push(`${id}: reviews ${L.seats}, answered ${L.answered} (declared ${L.declared}, inferred ${L.inferred}), unrecognized ${L.seats - L.answered} (undeclared ${L.undeclared ?? 0}, declaredUnfilled ${L.declaredUnfilled ?? 0}) — ${list(L.verdicts)}`);
    lines.push(`  in consults with 2+ rated seats: stricter than ${list(L.stricterThan)}; more lenient than ${list(L.lenientThan)}; same as ${list(L.sameAs)}`);
  }
  if (proxies !== null) {
    const parts = Object.entries(proxies ?? {})
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, p]) => `${id} 同场分歧放行席 ${p.splitLenientSeats}，漏判 ${p.missedFixFirst}；先修席被收下 ${p.fixFirstAcceptedSeats}，未被采纳 ${p.fixFirstNotAdopted}`);
    lines.push(`  漏判 / 未被采纳（按完整会审记录、只计窗内谱系）：${parts.length > 0 ? parts.join("；") : "-"}`);
  }
  return lines.join("\n");
}

// ── 车道统计：写代码谱系 / 会审对错代理 / 候选考题 ──

/** 续修原因属于额度、网络或停滞的诊断类别闭集（候选清单的排除面）。 */
export const INFRA_CONTINUATION_CATEGORIES = Object.freeze(["provider_capacity", "provider_disconnect", "timeout"]);

// 停滞类失败的证据标记：diagnoseFailure 的 evidence 里有控制面"有界收口"门事实
//（zcode 三门口径与 kimi-web 停滞门，门表与判定都在 src/diagnosis.js）。取证不足时
// 诊断类别会落 unknown（serve 不应答），但证据本身明确写了停滞到点——候选清单的
// 排除面必须把这类也算上。这里只读诊断证据，不复制门表、不另写停滞判定。
const STALL_FACT_MARKER = /有界收口（/;

/** 规模分档（按谱系最后一轮累计交付的改动文件数）。 */
export const SIZE_TIERS = Object.freeze(["small", "medium", "large", "unknown"]);

/**
 * 分档：谱系最后一轮交付的改动文件数 → 小（1–3）/ 中（4–10）/ 大（>10）。
 * 取不到（整条谱系都没有改动文件事实）→ "unknown"，单列不猜档。
 * @param {number|null|undefined} count
 * @returns {"small"|"medium"|"large"|"unknown"}
 */
export function sizeTierOf(count) {
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return "unknown";
  if (count <= 3) return "small";
  if (count <= 10) return "medium";
  return "large";
}

/** 路径是不是测试文件（只按路径判定；test/tests/__tests__/spec 目录或 *.test/*.spec/*_test 文件名）。 */
export function isTestFilePath(path) {
  if (typeof path !== "string" || path.length === 0) return false;
  const normalized = path.replace(/\\/g, "/");
  if (/(^|\/)(?:test|tests|__tests__|spec)\//.test(normalized)) return true;
  return /\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.[cm]?[jt]sx?$/.test(normalized);
}

/** 被审运行 → 判 FIX_FIRST 的席位判决时刻（ISO 字符串）。没有终态时刻的席位不算证据。 */
function fixFirstVerdictTimes(consults) {
  const out = new Map();
  for (const consult of consults ?? []) {
    const reviewedRunId = consult?.reviewedRunId ?? null;
    if (typeof reviewedRunId !== "string" || reviewedRunId.length === 0) continue;
    for (const s of consult.seats ?? []) {
      if (s?.q1 !== "FIX_FIRST" || typeof s.at !== "string") continue;
      let list = out.get(reviewedRunId);
      if (list === undefined) {
        list = [];
        out.set(reviewedRunId, list);
      }
      list.push(s.at);
    }
  }
  return out;
}

/** 某轮续修是否"审查逼出"：父运行有 FIX_FIRST 判决，且判决时刻早于这轮的派发。 */
function isReviewForcedRound(round, times) {
  const list = times.get(round.parentRunId) ?? [];
  return list.some((at) => at < round.dispatchAt);
}

/**
 * 第 331b 批：worker 提问轮是透明的一跳。一轮的有效父 = 沿已证明的父边越过提问轮后的第一个
 * 非提问运行；派发时刻取这条提问链里最早那一轮的：提问之后才给的 FIX_FIRST 没有逼出这条链，不算。
 * 父边断了 → null（不猜）。
 */
function acrossQuestionRounds(round, runs) {
  let first = round;
  const seen = new Set([round.runId]);
  for (;;) {
    if (first.parentEdge !== "proven" || typeof first.parentRunId !== "string") return null;
    const parent = runs?.[first.parentRunId];
    if (parent?.workerQuestion !== true || seen.has(parent.runId)) {
      return { parentRunId: first.parentRunId, dispatchAt: first.dispatchAt };
    }
    seen.add(parent.runId);
    first = parent;
  }
}

/** 被审运行 → 它的续修子轮派发时刻列表（子轮自己写的父边）。 */
function childDispatches(runs) {
  const out = new Map();
  for (const run of Object.values(runs ?? {})) {
    if (typeof run?.parentRunId !== "string" || run.parentRunId.length === 0) continue;
    let list = out.get(run.parentRunId);
    if (list === undefined) {
      list = [];
      out.set(run.parentRunId, list);
    }
    list.push(run.dispatchAt);
  }
  return out;
}

/** 关系不明的续修声明指向的运行（父边没被证明）——代理与候选对它们不猜。 */
function ambiguousParentClaims(runs) {
  const out = new Set();
  for (const run of Object.values(runs ?? {})) {
    if (run?.parentEdge !== "unresolved") continue;
    if (typeof run.claimedParentRunId === "string" && run.claimedParentRunId.length > 0) {
      out.add(run.claimedParentRunId);
    }
  }
  return out;
}

function byDispatchThenId(a, b) {
  const at = typeof a?.dispatchAt === "string" ? a.dispatchAt : "";
  const bt = typeof b?.dispatchAt === "string" ? b.dispatchAt : "";
  if (at !== bt) return at < bt ? -1 : 1;
  return a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0;
}

function parseTimestampMs(ts) {
  if (typeof ts !== "string") return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

function medianOf(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** 单轮自身用量 → { freshTokens, cachedTokens, usageMissing }；缺用量或口径未知记 missing。 */
function roundUsageFromSelf(selfResult) {
  if (!selfResult || selfResult.selfTokens === null) {
    return { freshTokens: null, cachedTokens: null, usageMissing: true };
  }
  if (selfResult.usageScope !== "run" && selfResult.usageScope !== "session") {
    return { freshTokens: null, cachedTokens: null, usageMissing: true };
  }
  if (selfResult.inputIncludesCacheRead !== true && selfResult.inputIncludesCacheRead !== false) {
    return { freshTokens: null, cachedTokens: null, usageMissing: true };
  }
  const totals = usageTotals(
    selfResult.selfTokens,
    selfResult.inputIncludesCacheRead,
    selfResult.outputIncludesReasoning ?? "unknown",
  );
  if (totals === null) {
    return { freshTokens: null, cachedTokens: null, usageMissing: true };
  }
  return { freshTokens: totals.fresh, cachedTokens: totals.cached, usageMissing: false };
}

const TOKEN_UNITS = [[1, ""], [1e3, "K"], [1e6, "M"], [1e9, "B"]];

/** 格式化 token 数为紧凑写法（1.2M / 18M / 450K / 500）。 */
export function formatTokensShort(n) {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "-";
  let idx = 0;
  while (idx + 1 < TOKEN_UNITS.length && n >= TOKEN_UNITS[idx + 1][0]) idx += 1;
  const rounded = Math.round(n / TOKEN_UNITS[idx][0]);
  // 四舍五入到 1000 时进到上一单位（如 999_500 → 1M，999.5 → 1K），避免出现 "1000K"。
  if (rounded >= 1000 && idx + 1 < TOKEN_UNITS.length) idx += 1;
  const [size, suffix] = TOKEN_UNITS[idx];
  if (idx === 0) return String(rounded);
  const scaled = n / size;
  return `${scaled >= 10 ? String(Math.round(scaled)) : scaled.toFixed(1).replace(/\.0$/, "")}${suffix}`;
}

/** 格式化毫秒为紧凑时长（23m / 1h15m / 45s）。 */
export function formatDurationShort(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "-";
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.round(ms / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours}h` : `${hours}h${minutes}m`;
}

/**
 * 谱系事实（纯函数）：把各运行的交付/续修事实按线系根分组。
 *
 * 谱系 = 一次带交付的派发及其全部 run_continue 续修；成员按派发时刻
 * （run.background_submitted 的 ts，缺席时退 run.started 的 ts）排序。只数已收口的
 * 谱系：每条转录都读全、所有轮次都已结束，且最后一轮有 run.delivery_accepted /
 * _rejected 裁决。
 *
 * 父边只认现有读法的证明（continuationParentEdge）：子轮自己写的第一条
 * run.background_submitted continuation 事实 + 父转录可读 + 父轮谱系根一致。没有
 * 父边证据时不猜父轮——该谱系标 relationIncomplete 并单列（不进任何口径）。
 * 成员转录读不全（末尾半行/坏行）时读到多少用多少、成员留在谱系里，谱系标
 * transcriptIncomplete 并算未收口——绝不丢轮次让父轮裁决顶成最后一轮。
 *
 * 审查逼出的续修：某轮续修的父运行被某场 --reviewed-run 绑定它的会审判过 FIX_FIRST，
 * 且该判决时刻早于这轮的派发（先续修后开会、会开了但席位还没判出来都不算）。父运行
 * 的诊断类别属于额度/网络/停滞闭集（含诊断为 unknown 但有明确停滞收口证据的）时该轮
 * 标 infra（候选清单的排除面）。
 *
 * 规模档按整条谱系各轮交付改动文件的并集大小：父轮已收下后再续修时，子轮从那个
 * 提交起步、清单只有增量，单看最后一轮会把大谱系算小。
 *
 * @param {{runs: Record<string, object>, consults: Array<object>}} input
 * @returns {{lineages: Array<object>, relationIncomplete: number, transcriptIncomplete: number,
 *   unattached: number}}
 */
export function buildLineages({ runs, consults }) {
  const times = fixFirstVerdictTimes(consults);
  const consultsByReviewedRun = new Map();
  for (const consult of consults ?? []) {
    const reviewedRunId = consult?.reviewedRunId ?? null;
    if (typeof reviewedRunId !== "string" || reviewedRunId.length === 0) continue;
    let list = consultsByReviewedRun.get(reviewedRunId);
    if (list === undefined) {
      list = [];
      consultsByReviewedRun.set(reviewedRunId, list);
    }
    list.push(consult);
  }
  const groups = new Map();
  let relationIncomplete = 0;
  let transcriptIncomplete = 0;
  let unattached = 0;
  for (const run of Object.values(runs ?? {})) {
    if (!run || typeof run.runId !== "string") continue;
    if (typeof run.rootRunId !== "string" || run.rootRunId.length === 0) {
      unattached += 1; // 续修事实读不出根：归不了组，单列
      continue;
    }
    let list = groups.get(run.rootRunId);
    if (list === undefined) {
      list = [];
      groups.set(run.rootRunId, list);
    }
    list.push(run);
  }
  const lineages = [];
  for (const [rootRunId, members] of groups) {
    const root = runs?.[rootRunId];
    const ordered = [...members].sort(byDispatchThenId);
    const last = ordered[ordered.length - 1];
    const missingDispatch = ordered.some((r) => typeof r.dispatchAt !== "string");
    const unresolvedEdge = ordered.some((r) => r.parentEdge === "unresolved");
    const relationReadIncomplete = root === undefined || missingDispatch || unresolvedEdge;
    const transcriptReadIncomplete = ordered.some((r) => r.transcriptIncomplete === true);
    const settled = !relationReadIncomplete
      && !transcriptReadIncomplete
      && ordered.every((r) => r.terminal === true)
      && typeof last?.decision === "string";
    const accepted = settled && last.decision === "accepted";
    // 第 331b 批：worker 停手提问的轮次（终态 failed reason worker_question）单独计数：既不是
    // 失败轮、也不是审查逼出的续修轮；一次落地/验证的分母口径不变（提问轮没有交付记录，
    // 根轮为提问时本来就不进 rootWithDelivery）。
    const leadQuestionRounds = ordered.filter((r) => r.workerQuestion === true).length;
    const forcedRounds = [];
    const reReviewedBy = {};
    for (let i = 1; i < ordered.length; i += 1) {
      const round = ordered[i];
      if (round.workerQuestion === true) continue; // 提问轮自己不是续修轮；答复它的那一轮按有效父判
      const effective = acrossQuestionRounds(round, runs);
      if (effective === null || !isReviewForcedRound(effective, times)) continue;
      const parent = runs?.[effective.parentRunId];
      // 续修新增测试文件 = 父轮交付提交 → 子轮交付提交的 git 新增（A）清单里的测试
      // 文件；修改（M）与删除（D）不算。git 读不出（addedFiles=null）就不猜。
      const newTestFiles = Array.isArray(round.addedFiles)
        ? [...new Set(round.addedFiles.filter((p) => isTestFilePath(p)))].sort()
        : null;
      forcedRounds.push({
        runId: round.runId,
        parentRunId: effective.parentRunId,
        dispatchAt: round.dispatchAt,
        changedFiles: Array.isArray(round.changedFiles) ? round.changedFiles : null,
        newTestFiles,
        infra: INFRA_CONTINUATION_CATEGORIES.includes(parent?.diagnosis) || parent?.stallFailure === true,
      });
      // 复审仍 FIX_FIRST：分母只算审查逼出的续修轮，按做复审的席位车道分开计；
      // 同一车道对同一轮复审多次只算一轮（该车道在这轮里只要有一次判 FIX_FIRST 就算）。
      const reviewerVerdicts = new Map();
      for (const consult of consultsByReviewedRun.get(round.runId) ?? []) {
        for (const s of consult.seats ?? []) {
          if (typeof s?.q1 !== "string" || !Object.hasOwn(VERDICT_RANK, s.q1)) continue;
          reviewerVerdicts.set(s.lane, (reviewerVerdicts.get(s.lane) ?? false) || s.q1 === "FIX_FIRST");
        }
      }
      for (const [reviewerLane, fixFirst] of reviewerVerdicts) {
        const L = reReviewedBy[reviewerLane] ?? (reReviewedBy[reviewerLane] = { reviewed: 0, fixFirst: 0 });
        L.reviewed += 1;
        if (fixFirst) L.fixFirst += 1;
      }
    }
    // 审查覆盖：--reviewed-run 指向本谱系任一轮的绑定会审（全量记录、不受 --since 截断）；
    // 只要有绑定会审记录即计入覆盖分子，席位场次只累计其中有效席位（同场会审同一席位只算 1 场）。
    let reviewed = false;
    const reviewedBySeatMap = new Map();
    for (const round of ordered) {
      for (const consult of consultsByReviewedRun.get(round.runId) ?? []) {
        reviewed = true;
        const seatLanes = new Set();
        for (const s of consult.seats ?? []) {
          if (typeof s?.lane === "string" && s.lane.length > 0) seatLanes.add(s.lane);
        }
        for (const seatLane of seatLanes) tally(reviewedBySeatMap, seatLane);
      }
    }
    // 规模取各轮交付改动文件的并集大小（父轮已收下后的续修只带增量）。
    const changedUnion = new Set();
    let anyChangedList = false;
    for (const round of ordered) {
      if (!Array.isArray(round.changedFiles)) continue;
      anyChangedList = true;
      for (const path of round.changedFiles) changedUnion.add(path);
    }
    const unionChangedFileCount = anyChangedList ? changedUnion.size : null;
    let freshTotal = 0;
    let cachedTotal = 0;
    let missingUsage = false;
    let durationTotal = 0;
    let missingDuration = false;
    const roundFacts = ordered.map((r) => {
      const usageKnown = r.usageMissing !== true
        && typeof r.freshTokens === "number" && Number.isFinite(r.freshTokens)
        && typeof r.cachedTokens === "number" && Number.isFinite(r.cachedTokens);
      if (usageKnown) {
        freshTotal += r.freshTokens;
        cachedTotal += r.cachedTokens;
      } else {
        missingUsage = true;
      }
      const durationKnown = typeof r.durationMs === "number" && Number.isFinite(r.durationMs) && r.durationMs >= 0;
      if (durationKnown) {
        durationTotal += r.durationMs;
      } else {
        missingDuration = true;
      }
      return {
        runId: r.runId,
        dispatchAt: r.dispatchAt,
        terminalAt: r.terminalAt ?? null,
        durationMs: durationKnown ? r.durationMs : null,
        freshTokens: usageKnown ? r.freshTokens : null,
        cachedTokens: usageKnown ? r.cachedTokens : null,
        usageMissing: !usageKnown,
        parentRunId: r.parentRunId ?? null,
        terminal: r.terminal === true,
        decision: r.decision ?? null,
        decisionTs: r.decisionTs ?? null,
        verification: r.verification ?? null,
        hasDelivery: r.hasDelivery === true,
        changedFiles: Array.isArray(r.changedFiles) ? r.changedFiles : null,
        transcriptIncomplete: r.transcriptIncomplete === true,
      };
    });
    const lineage = {
      rootRunId,
      lane: typeof root?.lane === "string" && root.lane.length > 0 ? root.lane : null,
      dispatchAt: root?.dispatchAt ?? null,
      relationIncomplete: relationReadIncomplete,
      transcriptIncomplete: transcriptReadIncomplete,
      settled,
      accepted,
      firstRoundLanded: accepted && ordered.length === 1,
      rootHasDelivery: root?.hasDelivery === true,
      // 可比验证结果 = 执行过验证并留下 passed / failed。缺记录与明确声明
      // "没有可跑的验证"（unavailable）都不可比，单列、不进分母。
      rootHasComparableVerification: root?.verification === "passed" || root?.verification === "failed",
      firstPassVerified: root?.verification === "passed",
      unionChangedFileCount,
      freshTokens: missingUsage ? null : freshTotal,
      cachedTokens: missingUsage ? null : cachedTotal,
      missingUsage,
      durationMs: missingDuration ? null : durationTotal,
      rounds: roundFacts,
      forcedRounds,
      leadQuestionRounds,
      reReviewedBy,
      reviewed,
      reviewedBySeat: Object.fromEntries(reviewedBySeatMap),
    };
    if (relationReadIncomplete) relationIncomplete += 1;
    if (transcriptReadIncomplete) transcriptIncomplete += 1;
    lineages.push(lineage);
  }
  lineages.sort((a, b) => (a.rootRunId < b.rootRunId ? -1 : a.rootRunId > b.rootRunId ? 1 : 0));
  return { lineages, relationIncomplete, transcriptIncomplete, unattached };
}

/**
 * 车道统计第一段（纯函数）：把谱系事实汇总成 按车道 × 规模档 的计数。
 *
 * 只数已收口、谱系关系完整且转录读全的谱系（归属车道取根运行的车道）。
 * unsettledLineages 里含"未结束轮次"与"转录读不全"两类（后者另在渲染层单列，
 * 便于区分原因）。父边没证据的谱系不进车道桶；其中转录也读不全的仍先计入
 * 未收口（关系读不全另单列），避免它从两个口径里一起消失。
 * 每个计数桶：
 * lineages（谱系）、accepted（最终收下）、rootWithDelivery / firstRoundLanded
 * （一次落地：分母只算根轮有交付记录的）、rootWithComparableVerification /
 * firstPassVerified（首轮验证一次通过：分母只算根轮有可比验证结果 passed/failed 的）、
 * rootNoDelivery / rootNoComparableVerification（缺记录或明确没有可跑验证的谱系单列，
 * 不进对应分母）、forcedRounds（审查逼出的续修轮数）、forcedAverage、
 * forcedDistribution、reReviewedBy（复审席位车道 → {reviewed, fixFirst}，按轮去重）、
 * reviewedAccepted（已落地且至少有一轮被绑定审查的谱系数）、reviewedBySeat
 * （已落地谱系按席位车道分的绑定会审场次）。
 * 规模档按整条谱系各轮交付改动文件的并集大小。
 *
 * @param {Array<object>} lineages — buildLineages 的输出
 * @returns {{settledLineages: number, unsettledLineages: number,
 *   lanes: Record<string, Record<string, object>>}}
 */
function sortSeatCountEntries(entries) {
  return [...entries].sort(([laneA, countA], [laneB, countB]) => (
    countB !== countA ? countB - countA : (laneA < laneB ? -1 : laneA > laneB ? 1 : 0)
  ));
}

export function summarizeCodeLineages(lineages) {
  const tiers = [...SIZE_TIERS, "total"];
  const emptyTier = () => ({
    lineages: 0, accepted: 0, reviewedAccepted: 0, reviewedBySeat: new Map(),
    rootWithDelivery: 0, firstRoundLanded: 0,
    rootWithComparableVerification: 0, firstPassVerified: 0,
    rootNoDelivery: 0, rootNoComparableVerification: 0,
    forcedRounds: 0, leadQuestionRounds: 0, forcedDistribution: new Map(), reReviewedBy: new Map(),
    freshValues: [], cachedValues: [], missingUsage: 0,
    durationValues: [], missingDuration: 0,
  });
  const perLane = new Map();
  const lineageRows = [];
  let settled = 0;
  let unsettled = 0;
  for (const lineage of lineages ?? []) {
    if (!lineage) continue;
    // 关系读不全的谱系不进车道桶；但转录读不全的**先计入未收口**，再在跳过面
    // 单列"关系读不全"——否则两处都不算，这种谱系就从两个口径里一起消失了。
    if (lineage.relationIncomplete) {
      if (lineage.transcriptIncomplete) unsettled += 1;
      continue;
    }
    if (!lineage.settled) {
      // 未结束的轮次与"转录读不全"都算未收口（转录读不全另有单列，便于区分原因）。
      unsettled += 1;
      continue;
    }
    settled += 1;
    const tier = sizeTierOf(lineage.unionChangedFileCount);
    const hasUsage = lineage.missingUsage === false
      && typeof lineage.freshTokens === "number" && Number.isFinite(lineage.freshTokens)
      && typeof lineage.cachedTokens === "number" && Number.isFinite(lineage.cachedTokens);
    const hasDuration = typeof lineage.durationMs === "number" && Number.isFinite(lineage.durationMs) && lineage.durationMs >= 0;
    lineageRows.push({
      rootRunId: lineage.rootRunId,
      lane: lineage.lane ?? null,
      sizeTier: tier,
      accepted: lineage.accepted === true,
      rounds: Array.isArray(lineage.rounds) ? lineage.rounds.length : 0,
      freshTokens: hasUsage ? lineage.freshTokens : null,
      cachedTokens: hasUsage ? lineage.cachedTokens : null,
      missingUsage: !hasUsage,
      durationMs: hasDuration ? lineage.durationMs : null,
    });
    if (typeof lineage.lane !== "string" || lineage.lane.length === 0) continue; // 车道未知不猜
    let tiersOf = perLane.get(lineage.lane);
    if (tiersOf === undefined) {
      tiersOf = Object.fromEntries(tiers.map((t) => [t, emptyTier()]));
      perLane.set(lineage.lane, tiersOf);
    }
    for (const key of [tier, "total"]) {
      const c = tiersOf[key];
      c.lineages += 1;
      if (lineage.accepted) {
        c.accepted += 1;
        if (lineage.reviewed === true) {
          c.reviewedAccepted += 1;
          for (const [seatLane, count] of Object.entries(lineage.reviewedBySeat ?? {})) {
            if (typeof count === "number" && Number.isFinite(count) && count > 0) {
              c.reviewedBySeat.set(seatLane, (c.reviewedBySeat.get(seatLane) ?? 0) + count);
            }
          }
        }
        if (hasUsage) {
          c.freshValues.push(lineage.freshTokens);
          c.cachedValues.push(lineage.cachedTokens);
        } else {
          c.missingUsage += 1;
        }
        if (hasDuration) {
          c.durationValues.push(lineage.durationMs);
        } else {
          c.missingDuration += 1;
        }
      }
      if (lineage.rootHasDelivery) {
        c.rootWithDelivery += 1;
        if (lineage.firstRoundLanded) c.firstRoundLanded += 1;
      } else {
        c.rootNoDelivery += 1;
      }
      if (lineage.rootHasComparableVerification) {
        c.rootWithComparableVerification += 1;
        if (lineage.firstPassVerified) c.firstPassVerified += 1;
      } else {
        c.rootNoComparableVerification += 1;
      }
      c.forcedRounds += lineage.forcedRounds.length;
      c.leadQuestionRounds += lineage.leadQuestionRounds ?? 0;
      tally(c.forcedDistribution, String(lineage.forcedRounds.length));
      for (const [reviewerLane, counts] of Object.entries(lineage.reReviewedBy ?? {})) {
        const L = c.reReviewedBy.get(reviewerLane) ?? { reviewed: 0, fixFirst: 0 };
        L.reviewed += counts.reviewed;
        L.fixFirst += counts.fixFirst;
        c.reReviewedBy.set(reviewerLane, L);
      }
    }
  }
  const lanes = Object.fromEntries([...perLane].map(([id, tiersOf]) => [id, Object.fromEntries(
    Object.entries(tiersOf).map(([key, c]) => {
      const { freshValues, cachedValues, durationValues, ...rest } = c;
      return [key, {
        ...rest,
        reviewedBySeat: Object.fromEntries(sortSeatCountEntries(c.reviewedBySeat)),
        forcedAverage: c.lineages === 0 ? 0 : Math.round((c.forcedRounds / c.lineages) * 100) / 100,
        forcedDistribution: Object.fromEntries(c.forcedDistribution),
        reReviewedBy: Object.fromEntries(c.reReviewedBy),
        medianFreshTokens: medianOf(freshValues),
        medianCachedTokens: medianOf(cachedValues),
        usageSamples: freshValues.length,
        medianDurationMs: medianOf(durationValues),
        durationSamples: durationValues.length,
      }];
    }),
  )]));
  return { settledLineages: settled, unsettledLineages: unsettled, lanes, lineages: lineageRows };
}

/**
 * 候选考题·写代码（纯函数）：已收下的谱系里，排除额度/网络/停滞轮次后审查逼出的
 * 续修 ≥2 轮，且这些轮次的交付提交相对父轮交付提交真正新增（git A）过测试文件。
 * 列根运行 id、车道、轮数、续修新增测试文件数（修改 M、删除 D 不算）。
 *
 * 续修轮的新增清单读不出（记下的路径、最近的现存上级目录、回收存档三种取法都读不出）
 * 时该轮留 null：该谱系不猜候选资格，单独列进 uncomparable（"无法比较"）。不从远端或
 * 目标仓库按需取对象；取法 c 只从本地回收存档的 bundle fetch 到临时裸仓库。
 *
 * @param {Array<object>} lineages — buildLineages 的输出
 * @returns {{candidates: Array<{rootRunId: string, lane: string, rounds: number, newTestFiles: number}>,
 *   uncomparable: Array<{rootRunId: string, lane: string, rounds: number}>}}
 */
export function selectWriteCodeCandidates(lineages) {
  const candidates = [];
  const uncomparable = [];
  for (const lineage of lineages ?? []) {
    if (!lineage?.settled || !lineage.accepted || lineage.relationIncomplete || lineage.transcriptIncomplete) continue;
    const rounds = lineage.forcedRounds.filter((r) => r.infra !== true);
    if (rounds.length < 2) continue;
    if (rounds.some((round) => round.newTestFiles === null)) {
      // 三种取法都读不出：候选资格不猜，单列"无法比较"。
      uncomparable.push({ rootRunId: lineage.rootRunId, lane: lineage.lane, rounds: rounds.length });
      continue;
    }
    const newTests = new Set();
    for (const round of rounds) {
      for (const path of round.newTestFiles ?? []) newTests.add(path);
    }
    if (newTests.size === 0) continue;
    candidates.push({ rootRunId: lineage.rootRunId, lane: lineage.lane, rounds: rounds.length, newTestFiles: newTests.size });
  }
  const byRoot = (a, b) => (a.rootRunId < b.rootRunId ? -1 : a.rootRunId > b.rootRunId ? 1 : 0);
  return { candidates: candidates.sort(byRoot), uncomparable: uncomparable.sort(byRoot) };
}

/**
 * 会审席位第二项事实（纯函数）：两个对错代理，按席位车道计。
 *
 *   漏判（missedFixFirst）：会审同场有席位判 FIX_FIRST、有席位判 PASS/PASS_WITH_NOTES，
 *   且该会审的 FIX_FIRST 判决时刻早于某轮续修的派发（先续修后开会、判决时刻读不出
 *   都不算——归因必须先有后）。分母（splitLenientSeats）是同场有 FIX_FIRST 的会审里
 *   被审运行可读的全部放行席。
 *   未被采纳（fixFirstNotAdopted）：席判 FIX_FIRST，但被审交付已收下、且没有任何晚于
 *   **该席自己**判决时刻的续修（先续修后开会不算被采纳；不借用同场别席的时间）。
 *   该席没有判决时刻且有续修时顺序未知，不进计数（不猜）；一条续修都没有时顺序无关，
 *   照算。分母（fixFirstAcceptedSeats）是被审交付已收下且该席顺序可判的 FIX_FIRST 席。
 *
 * 只认被审运行可读且确实是交付运行（deliveryRun）的会审；方案会审与读不到的事实
 * 不进任何计数（不猜）。续修存在性由续修子运行自己写的父边回链。
 *
 * @param {{consults: Array<object>, runs: Record<string, object>}} input
 * @returns {Record<string, {splitLenientSeats: number, missedFixFirst: number,
 *   fixFirstAcceptedSeats: number, fixFirstNotAdopted: number}>}
 */
export function aggregateReviewProxies({ consults, runs }) {
  const children = childDispatches(runs);
  const ambiguous = ambiguousParentClaims(runs);
  const per = new Map();
  const lane = (id) => {
    let L = per.get(id);
    if (L === undefined) {
      L = { ...EMPTY_PROXY };
      per.set(id, L);
    }
    return L;
  };
  for (const consult of consults ?? []) {
    const reviewedRunId = consult?.reviewedRunId ?? null;
    if (typeof reviewedRunId !== "string" || reviewedRunId.length === 0) continue; // 方案会审
    const reviewed = runs?.[reviewedRunId];
    if (!reviewed || reviewed.deliveryRun !== true) continue;
    if (ambiguous.has(reviewedRunId)) continue; // 续修关系不明：不猜有没有续修
    const rated = (consult.seats ?? []).filter((s) => typeof s?.q1 === "string" && Object.hasOwn(VERDICT_RANK, s.q1));
    const fixFirstSeats = rated.filter((s) => s.q1 === "FIX_FIRST");
    const lenientSeats = rated.filter((s) => s.q1 === "PASS" || s.q1 === "PASS_WITH_NOTES");
    const split = fixFirstSeats.length > 0 && lenientSeats.length > 0;
    const childAt = children.get(reviewedRunId) ?? [];
    const strictVerdictTimes = fixFirstSeats.map((s) => s.at).filter((at) => typeof at === "string");
    // 只有晚于判决时刻的续修才是"这一场判决逼出的实修"（先续修后开会不算）。
    const fixFollowedTheVerdict = strictVerdictTimes.some((at) => childAt.some((dispatchAt) => at < dispatchAt));
    if (split) {
      for (const s of lenientSeats) {
        const L = lane(s.lane);
        L.splitLenientSeats += 1;
        if (fixFollowedTheVerdict) L.missedFixFirst += 1;
      }
    }
    if (reviewed.decision === "accepted") {
      // 每一席按**自己的**作答时刻判有没有被采纳（不借用同场别席的时间）：
      // 该席判决之后有续修 → 被采纳；一条续修都没有 → 顺序无关，算未被采纳；
      // 有续修但该席没有判决时刻 → 这一席顺序未知，不进计数（不猜）。
      for (const s of fixFirstSeats) {
        let adopted;
        if (typeof s.at === "string") adopted = childAt.some((dispatchAt) => s.at < dispatchAt);
        else if (childAt.length === 0) adopted = false;
        else continue;
        const L = lane(s.lane);
        L.fixFirstAcceptedSeats += 1;
        if (!adopted) L.fixFirstNotAdopted += 1;
      }
    }
  }
  return Object.fromEntries(per);
}

/**
 * 候选考题·会审"先修"（纯函数）：同场席位结论分歧（有放行也有 FIX_FIRST），且至少
 * 有一轮续修的派发晚于某个 FIX_FIRST 判决（先续修后开会不算）。
 * @param {{consults: Array<object>, runs: Record<string, object>}} input
 * @returns {Array<{consultId: string, reviewedRunId: string, seats: Array<{lane: string, q1: string}>}>}
 */
export function selectFirstFixCandidates({ consults, runs }) {
  const children = childDispatches(runs);
  const ambiguous = ambiguousParentClaims(runs);
  const out = [];
  for (const consult of consults ?? []) {
    const reviewedRunId = consult?.reviewedRunId ?? null;
    if (typeof reviewedRunId !== "string" || reviewedRunId.length === 0) continue;
    const reviewed = runs?.[reviewedRunId];
    if (!reviewed || reviewed.deliveryRun !== true) continue;
    if (ambiguous.has(reviewedRunId)) continue; // 续修关系不明：不猜之后有没有续修
    const rated = (consult.seats ?? []).filter((s) => typeof s?.q1 === "string" && Object.hasOwn(VERDICT_RANK, s.q1));
    const fixFirst = rated.filter((s) => s.q1 === "FIX_FIRST");
    const lenient = rated.filter((s) => s.q1 === "PASS" || s.q1 === "PASS_WITH_NOTES");
    if (fixFirst.length === 0 || lenient.length === 0) continue;
    const childAt = children.get(reviewedRunId) ?? [];
    const verdictTimes = fixFirst.map((s) => s.at).filter((at) => typeof at === "string");
    const fixesFollowedTheReview = verdictTimes.some((at) => childAt.some((dispatchAt) => at < dispatchAt));
    if (!fixesFollowedTheReview) continue;
    out.push({
      consultId: consult.consultId,
      reviewedRunId,
      seats: rated.map((s) => ({ lane: s.lane, q1: s.q1 })),
    });
  }
  return out.sort((a, b) => (a.consultId < b.consultId ? -1 : a.consultId > b.consultId ? 1 : 0));
}

/** 会审"放行"候选的静置期：收下距今 ≥14 天。 */
export const PASS_CANDIDATE_MIN_AGE_DAYS = 14;

/**
 * 候选考题·会审"放行"（纯函数）：各席都是 PASS / PASS_WITH_NOTES（有一席读不出
 * 结论就不算——不猜），被审交付已收下，且收下距今 ≥14 天。
 * @param {{consults: Array<object>, runs: Record<string, object>, nowMs: number}} input
 * @returns {Array<{consultId: string, reviewedRunId: string, acceptedAt: string,
 *   seats: Array<{lane: string, q1: string}>}>}
 */
export function selectPassCandidates({ consults, runs, nowMs }) {
  const cutoff = nowMs - PASS_CANDIDATE_MIN_AGE_DAYS * 24 * 60 * 60 * 1000;
  const out = [];
  for (const consult of consults ?? []) {
    const reviewedRunId = consult?.reviewedRunId ?? null;
    if (typeof reviewedRunId !== "string" || reviewedRunId.length === 0) continue;
    const reviewed = runs?.[reviewedRunId];
    if (!reviewed || reviewed.deliveryRun !== true) continue;
    if (reviewed.decision !== "accepted" || typeof reviewed.decisionTs !== "string") continue;
    const acceptedMs = Date.parse(reviewed.decisionTs);
    if (!Number.isFinite(acceptedMs) || acceptedMs > cutoff) continue;
    const seats = Array.isArray(consult.seats) ? consult.seats : [];
    if (seats.length === 0) continue;
    const allPass = seats.every((s) => s?.q1 === "PASS" || s?.q1 === "PASS_WITH_NOTES");
    if (!allPass) continue;
    out.push({
      consultId: consult.consultId,
      reviewedRunId,
      acceptedAt: reviewed.decisionTs,
      seats: seats.map((s) => ({ lane: s.lane, q1: s.q1 })),
    });
  }
  return out.sort((a, b) => (a.consultId < b.consultId ? -1 : a.consultId > b.consultId ? 1 : 0));
}

/** 一个运行的交付裁决事实（复用 validateDeliveryFacts 的 runId 绑定读法）。 */
function deliveryFactsFor(events, runId) {
  // allowVerificationPending：验证中的拒收也是合法裁决（pending reject 路径）。
  const facts = validateDeliveryFacts(events, { expectedRunId: runId, allowVerificationPending: true });
  const decisionEvent = facts?.decisionEvent ?? null;
  const decision = decisionEvent?.type === "run.delivery_accepted"
    ? "accepted"
    : decisionEvent?.type === "run.delivery_rejected" ? "rejected" : null;
  const changedFiles = Array.isArray(decisionEvent?.delivery?.changedFiles)
    ? decisionEvent.delivery.changedFiles
    : Array.isArray(facts?.createdRef?.changedFiles) ? facts.createdRef.changedFiles : null;
  return {
    verification: facts?.valid === true ? facts.verificationStatus : null,
    decision,
    decisionTs: typeof decisionEvent?.ts === "string" ? decisionEvent.ts : null,
    changedFiles,
    hasDelivery: facts?.createdRef !== null && facts?.createdRef !== undefined,
    // 交付提交：父轮/子轮两轮的提交用于 git diff 判"真正新增的文件"。
    deliveryCommit: typeof facts?.deliveryCommit === "string" ? facts.deliveryCommit : null,
  };
}

/**
 * 读到多少用多少的转录读取（只读）：先走整读（readTranscript）；整读拒绝（末尾半行、
 * 坏行）时退回逐行解析——坏行跳过、其余照用。谱系成员身份可以由已读出的事件证明，
 * 不能因为末尾半行让整轮从谱系消失。逐行解析复用 parseTranscriptText（解析 SSOT），
 * 失败即视为整份转录不完整。
 *
 * @returns {Promise<{events: object[], incomplete: boolean}|null>} null = 文件读不出
 */
async function readEventsTolerant(path, readTranscriptFn) {
  try {
    return { events: await readTranscriptFn(path), incomplete: false };
  } catch {
    let text;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      return null;
    }
    const events = [];
    for (const line of text.split(/\r?\n/)) {
      if (line.trim().length === 0) continue;
      try {
        events.push(...parseTranscriptText(line));
      } catch {
        // 坏行/半行：跳过，继续读后面的（通常是末尾那条没写完）
      }
    }
    if (events.length === 0) return null;
    return { events, incomplete: true }; // 整读被拒本身就说明不是完整转录
  }
}

const GIT_READ_TIMEOUT_MS = 10_000;
// 从 bundle 取一个 head 可能是整段历史：比只在本地查对象的 diff 宽得多。
const GIT_BUNDLE_FETCH_TIMEOUT_MS = 120_000;
// 取法 c 的临时裸仓库前缀（建在 os.tmpdir() 下，收集结束无论成败都删；测试也按它断言）。
export const BUNDLE_TEMP_PREFIX = "wao-lane-stats-bundle-";

/**
 * git 调用的固定形状：不进锁、路径不转义、不按需取对象（部分克隆）。环境用
 * gitProbeEnv——去掉 GIT_DIR 这类定位变量，否则带 GIT_DIR 的环境里取法 c 的
 * init/fetch 会写进那个仓库。对目标仓库只做只读调用；唯一的写落在 os.tmpdir()
 * 下的临时裸仓库。
 */
function gitRead({ cwd, args, timeout = GIT_READ_TIMEOUT_MS }) {
  return execFileSync("git", [
    "--no-optional-locks", "-c", "core.quotePath=false", "-C", cwd, ...args,
  ], {
    env: { ...gitProbeEnv(), GIT_NO_LAZY_FETCH: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout,
  }).toString("utf8");
}

/**
 * 解析 `git diff --name-status -z` 的 NUL 分隔输出（路径原样，不转义、不去引号）。
 * 逐条按 git 的状态判：A 才是新增；改名检测开着时 R 条目带两个路径（旧、新），
 * 整条跳过——改名不是新增（C 同理，不猜）。
 */
function parseNameStatusZ(out) {
  const fields = out.split("\0");
  const entries = [];
  for (let i = 0; i < fields.length; i += 1) {
    const status = fields[i];
    if (!/^[A-Z](?:\d+)?$/.test(status)) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      i += 2; // 两个路径：旧、新
      continue;
    }
    const path = fields[i + 1];
    if (typeof path === "string" && path.length > 0) entries.push({ status, path });
    i += 1;
  }
  return entries;
}

/**
 * 两个交付提交之间真正新增（git 状态 A）的文件（只读）。调用形状固定、与本机 git
 * 配置无关：--no-optional-locks、-c core.quotePath=false、--find-renames=100%、
 * --no-relative、--ignore-submodules=none、-z（NUL 切分），并设 GIT_NO_LAZY_FETCH=1
 * ——部分克隆也不会按需取对象、不往目标仓库写 .pack。
 * --no-relative 钉住路径基准：取法 b 的 cwd 可能是仓库里的子目录，用户全局配了
 * diff.relative=true 时 git 会把目录外的改动整段排除、输出干净的"空清单"（不报错），
 * 那条谱系就被误算成新增 0 个测试；--ignore-submodules=none 同理不让本机的
 * diff.ignoreSubmodules 静默吃掉子模块改动。
 * **只认内容完全相同的改名**（100% 阈值）：这类改名走 git 的精确（内容哈希）配对，
 * 实测不受本机 diff.renameLimit 影响（本机 git 2.50.1，上限压到 1 与默认结果一致），
 * 也不看相似度——"删一个旧测试、加一个开头相同的新测试"不会被当成改名少算，
 * 它仍是 D+A、新增照算。显式阈值让清单形状不随 diff.renames 配置变；R 条目不算
 * 新增，只有 A 算。三种取法都读不出（对象缺失）返回 null——调用方把那轮标"无法比较"，
 * 不报错、不从远端或目标仓库按需取对象。
 *
 * @param {{cwd: string, fromCommit: string, toCommit: string}} input
 * @returns {string[]|null}
 */
function gitAddedFiles({ cwd, fromCommit, toCommit }) {
  if (typeof cwd !== "string" || cwd.length === 0) return null;
  try {
    const entries = parseNameStatusZ(
      gitRead({
        cwd,
        args: [
          "diff", "--find-renames=100%", "--no-relative", "--ignore-submodules=none",
          "--name-status", "-z", fromCommit, toCommit,
        ],
      }),
    );
    return entries.filter((entry) => entry.status === "A").map((entry) => entry.path);
  } catch {
    return null;
  }
}

/** 最近的现存目录（候选路径本身是现存目录就用它；否则逐级往上；一级都不存在返回 null）。 */
function nearestExistingDir(path) {
  let dir = resolve(path);
  for (;;) {
    try {
      if (statSync(dir).isDirectory()) return dir;
    } catch { /* 不存在：继续往上找 */ }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** 回收存档根（`<runDir 的上级>/runs-archive`）下全部 *.bundle（递归；读不出的目录跳过；按路径排序）。 */
function listBundleFiles(runDir) {
  const root = join(dirname(String(runDir).replace(/[\\/]+$/, "")), "runs-archive");
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name.endsWith(".bundle")) out.push(path);
    }
  };
  walk(root);
  return out.sort();
}

/**
 * 回收存档的 head 索引：提交 → {bundle, ref}。只认 `git bundle list-heads` 列出的
 * ref（bundle 历史里有、但不是 head 的提交不算"找到"）；同一提交出现在多个 bundle
 * 里时按路径序取第一个。读不出的 bundle 跳过；没有 runs-archive 是空索引，不是错误。
 */
function buildBundleIndex(runDir) {
  const index = new Map();
  for (const bundle of listBundleFiles(runDir)) {
    let heads;
    try {
      heads = gitRead({ cwd: dirname(bundle), args: ["bundle", "list-heads", bundle] });
    } catch {
      continue;
    }
    for (const line of heads.split(/\r?\n/)) {
      const m = line.match(/^([0-9a-f]{40})\s+(\S+)$/);
      if (m === null) continue;
      const commit = m[1].toLowerCase();
      if (!index.has(commit)) index.set(commit, { bundle, ref: m[2] });
    }
  }
  return index;
}

/** 删临时裸仓库。超时杀掉 git 时 index-pack 之类的子进程可能还占着文件：重试几次再放弃。 */
function removeTempRepo(path) {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch { /* 删不掉也不影响结论：下次运行另建一个 */ }
}

/** 建一个临时裸仓库（os.tmpdir() 下）；建不起来就删掉半成品再抛。 */
function initTempRepo(gitFn) {
  const repo = mkdtempSync(join(tmpdir(), BUNDLE_TEMP_PREFIX));
  try {
    gitFn({ cwd: repo, args: ["init", "-q", "--bare"] });
    return repo;
  } catch (error) {
    removeTempRepo(repo);
    throw error;
  }
}

/**
 * 取法 c 的读取面：回收存档 head 索引 + 一个临时裸仓库，整个收集共用一个实例。
 *   - 索引：只在第一次真要用取法 c 时才建，一次收集最多建一次；
 *   - 临时裸仓库：只在两端都找到 bundle 后才建，所有取法 c 的 diff 都在它里面做；
 *   - 每张 bundle 只 fetch 一次（失败的下次还会重试），且用固定形状的通配 refspec
 *     `+refs/*:refs/wao-bundle/<序号>/*` 把它的全部 ref 取进一个按 bundle 命名的
 *     命名空间：参数长度不随 head 数变长（Windows 命令行约 32K 上限），取到的对象由
 *     refs 指着（gc.pruneExpire=now 也清不掉只有 FETCH_HEAD 指着的对象），后续比较
 *     换 head 也不必再 fetch；--no-auto-maintenance 不触发自动整理（整理会和收尾删除
 *     抢文件）；
 *   - 对目标仓库与 runs-archive 只读，唯一的写落在 os.tmpdir() 下的这个临时仓库；
 *     dispose 时删掉（收集结束时无论成败都调）。
 *
 * @param {{runDir: string, buildIndexFn: Function, gitFn: Function, diffAddedFilesFn: Function}} input
 *   gitFn 是取法 c 的 init/fetch 读法（测试缝；缺省 gitRead）
 */
function createBundleSession({ runDir, buildIndexFn, gitFn, diffAddedFilesFn }) {
  let index = null;
  let repo = null;
  let nextNamespace = 0;
  const fetchedBundles = new Set();
  const namespaces = new Map(); // bundle → 命名空间序号（重试沿用同一个）
  return {
    async addedFiles({ fromCommit, toCommit }) {
      try {
        index ??= buildIndexFn(runDir);
        const from = index.get(fromCommit.toLowerCase());
        const to = index.get(toCommit.toLowerCase());
        if (from === undefined || to === undefined) return null; // 只认两端都作为 head 列出的
        repo ??= initTempRepo(gitFn);
        for (const bundle of new Set([from.bundle, to.bundle])) {
          if (fetchedBundles.has(bundle)) continue;
          let namespace = namespaces.get(bundle);
          if (namespace === undefined) {
            namespace = nextNamespace;
            nextNamespace += 1;
            namespaces.set(bundle, namespace);
          }
          gitFn({
            cwd: repo,
            args: [
              "fetch", "--no-tags", "--no-auto-maintenance",
              bundle, `+refs/*:refs/wao-bundle/${namespace}/*`,
            ],
            timeout: GIT_BUNDLE_FETCH_TIMEOUT_MS,
          });
          fetchedBundles.add(bundle); // 只在 fetch 成功后记：失败的下次还会重试
        }
        const added = await diffAddedFilesFn({ cwd: repo, fromCommit, toCommit });
        return Array.isArray(added) ? added : null;
      } catch {
        return null;
      }
    },
    dispose() {
      if (repo === null) return;
      removeTempRepo(repo);
      repo = null;
    },
  };
}

/**
 * 父轮 → 子轮交付提交之间真正新增（A）的文件：在哪儿能读到这两个提交收成一个按顺序
 * 尝试的取法，任一读得出就用它、三种都读不出返回 null（调用方记"无法比较"，不猜）：
 *   a. 记下的工作树 / cwd（原样只读 diff）；
 *   b. 每个候选路径最近的现存上级目录——运行工作树多半已被回收删掉，上级目录往往
 *      还在仓库里；git 从那里解析不出仓库就算这个取法读不出；
 *   c. 回收存档的 bundle（两端都必须是某个 bundle 的 head；走整个收集共用的临时
 *      裸仓库，见 createBundleSession）。
 *
 * @param {{candidates: string[], fromCommit: string, toCommit: string,
 *   diffAddedFilesFn: Function, bundleRead: ({fromCommit: string, toCommit: string}) => Promise<string[]|null>}} input
 * @returns {Promise<string[]|null>}
 */
async function addedFilesBetweenCommits({ candidates, fromCommit, toCommit, diffAddedFilesFn, bundleRead }) {
  const tried = new Set();
  const attempt = async (cwd) => {
    const key = dirKey(cwd);
    if (tried.has(key)) return null; // 同一目录只试一次（取法 b 可能落回取法 a 的路径）
    tried.add(key);
    try {
      const added = await diffAddedFilesFn({ cwd, fromCommit, toCommit });
      return Array.isArray(added) ? added : null;
    } catch {
      return null; // git 读法抛错也按读不出处理，不猜
    }
  };
  for (const cwd of candidates) {
    const added = await attempt(cwd);
    if (added !== null) return added;
  }
  for (const cwd of candidates) {
    const ancestor = nearestExistingDir(cwd);
    if (ancestor === null) continue;
    const added = await attempt(ancestor);
    if (added !== null) return added;
  }
  return bundleRead({ fromCommit, toCommit });
}

/**
 * 收集运行事实（只读）：复用 lineageMemberFiles 的转录枚举面（runs/ 平铺 +
 * projects/* 桶 + runs-archive），每个转录读一次：
 *   - 谱系根：lineageRootFromEvents；父边：continuationFactCandidates +
 *     resolveContinuationParentEdge（现有证明读法，父转录从同一枚举面读）；
 *   - 转录读不全时读到多少用多少（readEventsTolerant），事实照收、run 记
 *     transcriptIncomplete，谱系据此标"转录读不全"并算未收口——不从谱系消失；
 *   - 交付裁决与改动清单：validateDeliveryFacts（runId 绑定）；交付提交留下判新增；
 *   - 收口状态与终态：boundReportScope + findState；派发时刻取第一条
 *     run.background_submitted 的 ts（续修/后台派发在 spawn 之前写），退 run.started；
 *   - 诊断：只有"续修父运行"才跑 diagnoseFailure，并记诊断证据里有没有停滞收口；
 *   - 续修新增文件：父轮交付提交 → 子轮交付提交的 git diff，只取 A（新增）。两个提交
 *     在哪儿能读到按顺序换三种取法（记下的路径 → 最近的现存上级目录 → 回收存档的
 *     bundle），三种都读不出留 null。
 * 文件读不出（不是坏行）计 unreadable，不猜它的谱系归属。
 *
 * @param {{runDir: string, readTranscriptFn?: Function, diffAddedFilesFn?: Function,
 *   bundleIndexFn?: Function, bundleGitFn?: Function,
 *   inWindowFn?: (rootDispatchAt: string|null) => boolean}} input — inWindowFn 按根运行的
 *   派发时刻判谱系进不进统计，窗外谱系的续修新增文件不比对、留 null；bundleIndexFn 建回收存档
 *   索引、bundleGitFn 跑取法 c 的 init/fetch（都是测试缝；缺省 buildBundleIndex /
 *   gitRead）。两者都只在整个收集真要用到取法 c 时才调用：索引最多一次、临时仓库最多
 *   一个、每张 bundle 最多 fetch 一次。
 * @returns {Promise<{runs: Record<string, object>, unreadable: number}>}
 */
export async function collectRunFacts({
  runDir, readTranscriptFn = readTranscript, diffAddedFilesFn = gitAddedFiles,
  bundleIndexFn = buildBundleIndex, bundleGitFn = gitRead, inWindowFn = () => true,
}) {
  const { files } = lineageMemberFiles(runDir);
  const pathByRunId = new Map();
  for (const file of files) {
    const fileRunId = file.name.replace(/\.jsonl$/, "");
    if (!pathByRunId.has(fileRunId)) pathByRunId.set(fileRunId, file.path); // 孪生转录：首个胜出
  }
  const partialEvents = new Map(); // 只缓存"读不全"的转录事件：父边/诊断复用，不重复读盘
  const runs = {};
  const parentIds = new Set();
  const usageFactsList = [];
  let unreadable = 0;
  for (const [runId, path] of pathByRunId) {
    const read = await readEventsTolerant(path, readTranscriptFn);
    if (read === null) {
      unreadable += 1;
      continue;
    }
    const { events, incomplete } = read;
    if (incomplete) partialEvents.set(runId, events);
    const started = findFirstBound(events, "run.started", runId) ?? null;
    const submitted = findFirstBound(events, "run.background_submitted", runId) ?? null;
    const continuationFacts = continuationFactCandidates(events, runId);
    const deliveryRun = (started?.delivery !== undefined && started?.delivery !== null)
      || continuationFacts.length > 0
      || (submitted !== null && submitted.deliveryRequested === true);
    if (!deliveryRun) continue; // 非交付运行不在谱系事实面上
    const scope = boundReportScope(events, runId) ?? events;
    const evidence = findStateEvidence(scope);
    const state = evidence.state;
    const terminal = TERMINAL_STATES.includes(state);
    const terminalEvent = terminal && evidence.index >= 0 ? scope[evidence.index] : null;
    const terminalAt = typeof terminalEvent?.ts === "string" ? terminalEvent.ts : null;
    const dispatchAt = typeof submitted?.ts === "string" ? submitted.ts
      : (typeof started?.ts === "string" ? started.ts : null);
    const dispatchMs = parseTimestampMs(dispatchAt);
    const terminalMs = parseTimestampMs(terminalAt);
    const durationMs = terminal && dispatchMs !== null && terminalMs !== null
      ? Math.max(0, terminalMs - dispatchMs)
      : null;
    const lane = typeof started?.laneId === "string" && started.laneId.length > 0
      ? started.laneId
      : (typeof started?.agentId === "string" && started.agentId.length > 0 ? started.agentId : null);
    let delivery;
    try {
      delivery = deliveryFactsFor(events, runId);
    } catch {
      unreadable += 1; // 读得出行、算不出交付事实：同样按不可读处理，不猜
      continue;
    }
    const usageFacts = runUsageFacts(events, runId);
    usageFacts.index = usageFactsList.length;
    usageFactsList.push(usageFacts);
    const facts = {
      runId,
      path,
      lane,
      dispatchAt,
      terminalAt,
      durationMs,
      state,
      terminal,
      // 第 331b 批：终态为 worker_question（失败原因闭集）的轮次，不是失败轮。
      workerQuestion: isWorkerQuestionTerminal(events, runId),
      deliveryRun: true,
      transcriptIncomplete: incomplete,
      cwd: typeof started?.cwd === "string" && started.cwd.length > 0 ? started.cwd : null,
      worktreePath: typeof started?.worktreePath === "string" && started.worktreePath.length > 0
        ? started.worktreePath
        : null,
      ...delivery,
      freshTokens: null,
      cachedTokens: null,
      usageMissing: true,
      rootRunId: null,
      parentRunId: null,
      // 父边没有证据时，子轮自己声明过的父运行只留作"关系不明"的标记（不参与任何
      // 计数，也不拿来猜父轮）。
      claimedParentRunId: null,
      parentEdge: null,
      diagnosis: null,
      stallFailure: false,
      addedFiles: null,
    };
    if (continuationFacts.length > 0) {
      try {
        const edge = await resolveContinuationParentEdge({
          runId,
          events,
          runDir,
          readParentEventsFn: async (_runDir, parentRunId) => {
            const cached = partialEvents.get(parentRunId);
            if (cached !== undefined) return cached;
            const parentPath = pathByRunId.get(parentRunId);
            if (parentPath === undefined) throw new Error("parent transcript missing");
            const parentRead = await readEventsTolerant(parentPath, readTranscriptFn);
            if (parentRead === null) throw new Error("parent transcript unreadable");
            if (parentRead.incomplete) partialEvents.set(parentRunId, parentRead.events);
            return parentRead.events;
          },
        });
        facts.parentEdge = "proven";
        facts.parentRunId = edge.parentRunId;
        facts.rootRunId = edge.rootRunId;
        parentIds.add(edge.parentRunId);
      } catch {
        // 父边没有证据：不猜父轮，只保留子轮自己的谱系根（现有读法）用于单列归组；
        // 子轮自己声明的父运行只记成"关系不明"标记，供会审代理避开不猜。
        facts.parentEdge = "unresolved";
        facts.rootRunId = lineageRootFromEvents(events, runId);
        facts.claimedParentRunId = continuationFacts.length === 1
          && typeof continuationFacts[0].parentRunId === "string"
          ? continuationFacts[0].parentRunId
          : null;
      }
    } else {
      const rootRunId = lineageRootFromEvents(events, runId);
      facts.rootRunId = rootRunId ?? runId;
      facts.parentEdge = facts.rootRunId === runId ? "root" : "unresolved";
    }
    runs[runId] = facts;
  }
  // 自身用量（复用 src/metrics.js）：续接轮只算本轮新增，不重复算会话累计；口径按各后端类声明。
  const selfResults = selfUsages(usageFactsList);
  for (let i = 0; i < usageFactsList.length; i += 1) {
    const runId = usageFactsList[i].runId;
    if (typeof runId !== "string" || runs[runId] === undefined) continue;
    Object.assign(runs[runId], roundUsageFromSelf(selfResults[i]));
  }
  // 只有续修父运行才需要诊断类别与停滞证据（候选清单的排除面）。读不全的父转录
  // 用已读出的事件判（读到多少用多少）。
  for (const parentId of parentIds) {
    const parent = runs[parentId];
    if (parent === undefined) continue;
    const read = partialEvents.get(parentId) !== undefined
      ? { events: partialEvents.get(parentId), incomplete: true }
      : await readEventsTolerant(parent.path, readTranscriptFn);
    if (read === null) continue;
    try {
      const diagnosis = diagnoseFailure(read.events, parentId);
      parent.diagnosis = diagnosis?.category ?? null;
      parent.stallFailure = (diagnosis?.evidence ?? [])
        .some((e) => typeof e?.fact === "string" && STALL_FACT_MARKER.test(e.fact));
    } catch {
      parent.diagnosis = null;
      parent.stallFailure = false;
    }
  }
  // 续修新增文件：父轮交付提交 → 子轮交付提交的 git 新增清单。在哪儿能读到这两个提交
  // 按顺序换三种取法（记下的路径 → 最近的现存上级目录 → 回收存档的 bundle），见
  // addedFilesBetweenCommits；工作树通常已被回收删掉。三种都读不出就留 null（候选不猜）。
  // 取法 c 的索引与临时裸仓库都是惰性的，整个收集共用一个会话；收集结束无论成败都删
  // 临时仓库（没用取法 c 就一个都没建）。
  const bundleSession = createBundleSession({
    runDir, buildIndexFn: bundleIndexFn, gitFn: bundleGitFn, diffAddedFilesFn,
  });
  try {
    for (const run of Object.values(runs)) {
      const parent = runs[acrossQuestionRounds(run, runs)?.parentRunId]; // 提问轮没有交付提交：越过它
      if (parent === undefined) continue;
      if (!inWindowFn(runs[run.rootRunId]?.dispatchAt ?? null)) continue; // 窗外谱系不进统计：不花 git 比对
      if (typeof parent.deliveryCommit !== "string" || typeof run.deliveryCommit !== "string") continue;
      const candidates = [...new Set([
        run.worktreePath, run.cwd, parent.worktreePath, parent.cwd,
      ].filter((p) => typeof p === "string" && p.length > 0))];
      run.addedFiles = await addedFilesBetweenCommits({
        candidates,
        fromCommit: parent.deliveryCommit,
        toCommit: run.deliveryCommit,
        diffAddedFilesFn,
        bundleRead: bundleSession.addedFiles,
      });
    }
  } finally {
    bundleSession.dispose();
  }
  return { runs, unreadable };
}

/** 候选清单每类在文本里的上限：其余折叠成一行"另有 N 条（--json 看全表）"。 */
export const CANDIDATE_TEXT_LIMIT = 2;

/** 序号倒序（runId / consultId 里带时刻：字符串倒序 = 越新越前）。 */
function newestFirst(a, b) {
  return a < b ? 1 : a > b ? -1 : 0;
}

/**
 * 写代码候选的挑选顺序：先按难度带（审查逼出的续修 2 轮 → 3 轮 → 更多轮），同档越新
 * 越前（根 runId 倒序）。
 */
function writeCodePickOrder(a, b) {
  const band = (row) => (row.rounds <= 2 ? 0 : row.rounds === 3 ? 1 : 2);
  const byBand = band(a) - band(b);
  return byBand !== 0 ? byBand : newestFirst(a.rootRunId, b.rootRunId);
}

/** 会审候选的挑选顺序：越新越前（consultId 倒序）。 */
function consultPickOrder(a, b) {
  return newestFirst(a.consultId, b.consultId);
}

/**
 * 三段纯文本报告（只列事实，不给建议星级、不排名、不推荐）。
 *
 * 候选考题三类（写代码 / 会审先修 / 会审放行）的文本每类最多列 CANDIDATE_TEXT_LIMIT 条：
 * 按挑选顺序（写代码按难度带、同档根 runId 倒序；两类会审按 consultId 倒序）取前几条，
 * 超出的写一行"另有 N 条（--json 看全表）"。"写代码·无法比较"照旧全列（给 Lead 查数据
 * 缺口用）；--json 输出不经过这里，始终是全表。
 *
 * @param {object} input
 * @param {object} input.codeStats — summarizeCodeLineages 的输出
 * @param {{relationIncomplete?: number, transcriptIncomplete?: number, unreadable?: number}} [input.skipped]
 * @param {Array<object>} input.consults
 * @param {Array<object>} [input.standaloneReviews]
 * @param {Record<string, object>} input.lanes — aggregateSeatVerdicts 的输出
 * @param {Record<string, object>} [input.proxies] — aggregateReviewProxies 的输出
 * @param {{writeCode: Array<object>, writeCodeUncomparable: Array<object>, firstFix: Array<object>, pass: Array<object>}} input.candidates
 */
export function renderLaneStats({
  codeStats, skipped = {}, consults, standaloneReviews = [], lanes, proxies = {}, candidates,
}) {
  const ratio = (n, d) => `${n}/${d}`;
  const average = (n, d) => (d === 0 ? "-" : (Math.round((n / d) * 100) / 100).toFixed(2));
  const distribution = (dist) => {
    const keys = Object.keys(dist ?? {}).sort((a, b) => Number(a) - Number(b));
    return keys.length === 0 ? "-" : keys.map((k) => `${k}:${dist[k]}`).join(" ");
  };
  const reviewers = (map) => {
    const entries = Object.entries(map ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return entries.length === 0 ? "-" : entries.map(([id, c]) => `${id} ${c.fixFirst}/${c.reviewed}`).join(" ");
  };
  const withSampleAndMissing = (label, n, valueText, missingLabel, missing) => {
    const base = `${label}（n=${n}）${valueText}`;
    return missing > 0 ? `${base}；${missingLabel} ${missing}` : base;
  };
  const costText = (t) => {
    const n = t.usageSamples ?? 0;
    const hasMedian = n > 0 && t.medianFreshTokens !== null && t.medianFreshTokens !== undefined
      && t.medianCachedTokens !== null && t.medianCachedTokens !== undefined;
    const valueText = hasMedian
      ? `新 ${formatTokensShort(t.medianFreshTokens)} · 缓存 ${formatTokensShort(t.medianCachedTokens)}`
      : "-";
    return withSampleAndMissing("落地花费中位", hasMedian ? n : 0, valueText, "缺用量", t.missingUsage ?? 0);
  };
  const durationText = (t) => {
    const n = t.durationSamples ?? 0;
    const hasMedian = n > 0 && t.medianDurationMs !== null && t.medianDurationMs !== undefined;
    const valueText = hasMedian ? formatDurationShort(t.medianDurationMs) : "-";
    return withSampleAndMissing("用时中位", hasMedian ? n : 0, valueText, "缺用时", t.missingDuration ?? 0);
  };
  const reviewCoverageText = (t) => {
    const reviewed = t.reviewedAccepted ?? 0;
    const accepted = t.accepted ?? 0;
    const base = `审查覆盖 ${ratio(reviewed, accepted)}`;
    const seatEntries = sortSeatCountEntries(
      Object.entries(t.reviewedBySeat ?? {}).filter(([, count]) => typeof count === "number" && count > 0),
    );
    if (seatEntries.length === 0) return base;
    return `${base}（${seatEntries.map(([id, count]) => `${id} ${count}`).join(" · ")}）`;
  };
  const questionText = (t) => ((t.leadQuestionRounds ?? 0) > 0 ? `，worker 提问 ${t.leadQuestionRounds} 轮` : "");
  const metricsText = (t) => `谱系 ${t.lineages}，落地 ${ratio(t.accepted, t.lineages)}，一次落地 ${ratio(t.firstRoundLanded, t.rootWithDelivery)}，首轮验证一次通过 ${ratio(t.firstPassVerified, t.rootWithComparableVerification)}，审查逼出续修平均 ${average(t.forcedRounds, t.lineages)} 轮（分布 ${distribution(t.forcedDistribution)}），复审仍 FIX_FIRST：${reviewers(t.reReviewedBy)}，${reviewCoverageText(t)}，${costText(t)}，${durationText(t)}${questionText(t)}`;
  const lines = ["写代码（按谱系；归属于根运行的车道；审查覆盖斜杠两边是谱系数，括号内是各车道参与的会审场次，同场同车道算一次）"];
  const laneIds = Object.keys(codeStats?.lanes ?? {}).sort();
  if ((codeStats?.settledLineages ?? 0) === 0) {
    lines.push("（没有已收口的交付谱系）");
  } else {
    for (const lane of laneIds) {
      lines.push(lane);
      const tiers = codeStats.lanes[lane];
      for (const [key, label] of [
        ["small", "小（1–3 文件）"], ["medium", "中（4–10 文件）"], ["large", "大（>10 文件）"], ["unknown", "规模未知"],
      ]) {
        if (key === "unknown" && (tiers.unknown?.lineages ?? 0) === 0) continue; // 未知档只在有时单独显示
        lines.push(`  ${label}：${metricsText(tiers[key])}`);
      }
      const total = tiers.total;
      lines.push(`  合计：${metricsText(total)}`);
      if (total.rootNoDelivery > 0 || total.rootNoComparableVerification > 0) {
        lines.push(`  根轮无交付记录 ${total.rootNoDelivery}，根轮无可比验证 ${total.rootNoComparableVerification}（无可比验证 = 根轮没交付、没有验证结果，或明确声明没有可跑的验证；都不计入分母）`);
      }
    }
  }
  if ((codeStats?.unsettledLineages ?? 0) > 0) {
    lines.push(`另有 ${codeStats.unsettledLineages} 条谱系未收口（含未结束轮次；转录读不全的也计入），未计入`);
  }
  if ((skipped.relationIncomplete ?? 0) > 0) {
    lines.push(`另有 ${skipped.relationIncomplete} 条谱系关系读不全（父边没有证据），未计入`);
  }
  if ((skipped.transcriptIncomplete ?? 0) > 0) {
    lines.push(`另有 ${skipped.transcriptIncomplete} 条谱系转录读不全（读到多少用多少），按未收口处理、未计入`);
  }
  if ((skipped.unreadable ?? 0) > 0) {
    lines.push(`另有 ${skipped.unreadable} 条转录读不出，未计入`);
  }
  lines.push("会审席位");
  lines.push(renderSeatStats({ consults, standaloneReviews, lanes, proxies }));
  lines.push("候选考题（只列事实；选题归 Lead）");
  const listSection = (title, rows, formatter, pickOrder = null) => {
    lines.push(title);
    if (rows.length === 0) {
      lines.push("（无）");
      return;
    }
    // 三类候选文本各自最多 CANDIDATE_TEXT_LIMIT 条（--json 保持全表）：按挑选顺序取
    // 前几条，超出的折叠成一行；"无法比较"不截（给 Lead 查数据缺口用）。
    const shown = pickOrder === null ? rows : [...rows].sort(pickOrder).slice(0, CANDIDATE_TEXT_LIMIT);
    for (const row of shown) lines.push(`  - ${formatter(row)}`);
    if (rows.length > shown.length) lines.push(`  另有 ${rows.length - shown.length} 条（--json 看全表）`);
  };
  const seatText = (seats) => seats.map((s) => `${s.lane}=${s.q1 ?? "-"}`).join(" ");
  listSection(
    "写代码（已收下、审查逼出的续修 ≥2 轮、续修新增测试文件 >0；已排除额度/网络/停滞轮次）",
    candidates?.writeCode ?? [],
    (c) => `${c.rootRunId}：车道 ${c.lane}，审查逼出续修 ${c.rounds} 轮，续修新增测试文件 ${c.newTestFiles}`,
    writeCodePickOrder,
  );
  listSection(
    "写代码·无法比较（记下的路径、上级目录、回收存档都读不出；未按需取对象；候选资格不猜，单列）",
    candidates?.writeCodeUncomparable ?? [],
    (c) => `${c.rootRunId}：车道 ${c.lane}，审查逼出续修 ${c.rounds} 轮，续修新增测试文件无法比较`,
  );
  listSection(
    "会审先修（同场结论分歧、判决早于续修、之后确有续修）",
    candidates?.firstFix ?? [],
    (c) => `${c.consultId}：被审 ${c.reviewedRunId}，席位 ${seatText(c.seats)}`,
    consultPickOrder,
  );
  listSection(
    "会审放行（各席放行、被审交付已收下、收下距今 ≥14 天）",
    candidates?.pass ?? [],
    (c) => `${c.consultId}：被审 ${c.reviewedRunId}，席位 ${seatText(c.seats)}，收下 ${c.acceptedAt}`,
    consultPickOrder,
  );
  return lines.join("\n");
}
