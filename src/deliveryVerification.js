import { spawn } from "node:child_process";
// TD-230：worker 血统标记名复用 0047 SSOT 常量（单一真相，不手抄字符串）。
import { NESTED_DISPATCH_ENV_MARKER as NESTED_WORKER_MARKER_ENV } from "./nestedDispatchGuard.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertCommittedDeliveryRef, DeliveryError } from "./delivery.js";
// 安装根提示的 env 名（bin/wao.js → CLI 子进程）；验证环境剥离它时不另抄字符串。
import { INSTALL_ROOT_ENV } from "./installRoot.js";
// R23-F/B Round B（TD-130）：同机验证串行化闸的 env 标记名 SSOT。verifyDelivery
// 自身不进闸——只提供 opts.gate 缝与 HELD 注入；是否创建闸由调用方裁决
// （createCallerGate）。
import { VERIFICATION_GATE_HELD_ENV, createVerificationGate, gateEngaged } from "./verificationGate.js";
import { holdAwake } from "./keepAwake.js";
import { killProcessTree } from "./platform/processTree.js";

/**
 * Delivery Verification Kernel (Phase 3B).
 *
 * Executes Lead-authored verification commands against an exact delivery commit
 * in its persistent linked worktree. Does NOT use agent backends. This is a
 * tool-domain local command runner.
 *
 * Lifecycle:
 *   worker/backend + scorecard + package
 *     -> run.delivery_created (verification.status: "pending")
 *     -> run.completed
 *     -> run.state_change completed
 *     -> delivery verification runs
 *     -> run.delivery_verification_passed | failed | unavailable
 *     -> Lead acceptance remains pending
 *
 * Run terminal and delivery verification are separate state dimensions.
 * A failed verification produces completed:true + verification.status:"failed".
 *
 * Trust boundary: the one intentional shell boundary is `spawn(command, {shell:true})`.
 * This is isolated in this module. Command strings come from the Lead-authored
 * delivery request persisted before worker spawn — never from worker output.
 */

// ===== Constants =====

const DEFAULT_TIMEOUT_MS = 300_000;

// TD-130 (R17) W1: per-side diagnostic tail cap, in BYTES of raw subprocess
// output. Bounded memory (the accumulators never hold more than this) AND a
// bounded persisted footprint — a delivery_verification_* event carries at
// most one non-empty tail pair (verification is fail-fast: every command
// before the failing one exited 0, and green output is byte-counted only).
// The truncation marker (`…[truncated N bytes]`, N = dropped byte count) sits
// ON TOP of this cap, not inside it.
const TAIL_MAX_BYTES = 8192;

// TD-490: TAP 失败摘要抽取的容量闭包（全部导出供纯函数单测钉住真实值）。
// 失败输出滚出尾窗后，前部的 `not ok` 块（含缩进 YAML 诊断）原本完全不可见
// （实例：150 条 TAP 第 12/19 条红，尾窗只剩绿色行）。摘要块文本总和受
// FAILURE_EXCERPT_MAX_BYTES 严格封顶（截断提示行算在预算内），块数、每块
// 行数、单行保留字节各有上限；标题行与省略提示行在预算之上（与
// `…[truncated N bytes]` 标记在 TAIL_MAX_BYTES 之上同一约定）。
export const FAILURE_EXCERPT_MAX_BYTES = 8192;
export const FAILURE_EXCERPT_MAX_BLOCKS = 20;
export const TAP_EXCERPT_LINE_MAX_BYTES = 2048;
export const TAP_EXCERPT_BLOCK_MAX_LINES = 20;

// ===== Public API: runVerificationCommand =====

/**
 * Run a single verification command asynchronously.
 *
 * Uses `spawn(command, {shell:true})` — the one intentional shell boundary.
 * stdout/stderr are piped and drained; byte counts are always kept, and on a
 * NON-SUCCESS outcome (non-zero exit, timeout, or launch error) a bounded
 * tail of each stream is retained for failure diagnosis (TD-130: five
 * harness-side `npm test` exit-1 events left only a stderr byte count — the
 * content needed to diagnose them was dropped). Green output stays
 * byte-counted only: passing commands contribute no output body to any
 * persisted result, keeping delivery events small and the long-standing
 * "success results carry no output body" contract (3B-07/3B-25) intact.
 *
 * Content class & bound of the tails: subprocess test output (repo-generated
 * content), capped at TAIL_MAX_BYTES per side plus a short truncation marker.
 * TD-490: 当失败输出发生截断且流中存在起始偏移落在被截断区段的 `not ok` 行时，
 * 其失败块（含缩进 YAML 诊断）被有界抽取并拼在截断标记之前（见
 * createTapFailureExtractor 的容量闭包；成功命令的尾窗仍为空串，green-no-tail
 * 契约不变）。 They ride the existing credential discipline for free — every
 * transcript persistence path (append / tryAppendReverifyOutcome /
 * tryAppendRepackageVerification) runs the whole delivery payload through the
 * exact-secret redactor (secretRedaction.js), which rewrites any literal
 * secret value inside the tails. No keyword filtering is applied (it would
 * mangle TAP output); the MCP run_delivery boundary stays content-free.
 *
 * The subprocess runs with `opts.env` (a full environment) so the caller can
 * inject a unique per-attempt TMP/TEMP/TMPDIR. When omitted, process.env is
 * used (zero drift for existing callers).
 *
 * @param {string} command — shell command string (Lead-authored)
 * @param {string} cwd — worktree path (exact delivery commit worktree)
 * @param {{timeoutMs?: number, env?: object}|number} [opts] — options, or a
 *   legacy positive-integer timeout (back-compat for direct numeric callers)
 * @returns {Promise<{command, exitCode, signal, timedOut, durationMs, stdoutBytes, stderrBytes, stdoutTail, stderrTail, launchError?}>}
 */
export async function runVerificationCommand(command, cwd, opts = DEFAULT_TIMEOUT_MS) {
  // Back-compat: a bare number is the legacy timeout form.
  const timeoutMs = typeof opts === "number" ? opts : (opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const env = (opts && typeof opts === "object" && !Array.isArray(opts)) ? (opts.env ?? process.env) : process.env;
  // 决定 0093：验证命令跑着就保持唤醒（交付验证、复验、重打包、verify-commit 都走这里）。
  const awake = holdAwake();
  return new Promise((resolve) => {
    const startTime = Date.now();
    let stdoutBytes = 0;
    let stderrBytes = 0;
    // TD-130 (R17): rolling last-TAIL_MAX_BYTES-bytes window per stream.
    // Memory is bounded regardless of output volume; the exact dropped count
    // is derivable at the end (total bytes minus retained bytes).
    let stdoutTailBuf = Buffer.alloc(0);
    let stderrTailBuf = Buffer.alloc(0);
    // TD-490: 与滚动尾窗并行的每流 TAP 失败摘要抽取器（容量有界）。抽取
    // 永不破坏命令结果本身——push 抛错时降级为纯尾窗（与改前行为一致）。
    const stdoutTap = createTapFailureExtractor();
    const stderrTap = createTapFailureExtractor();
    let timedOut = false;
    let resolved = false;

    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      _killProcessTree(child.pid);
    }, timeoutMs);

    child.stdout?.on("data", (chunk) => {
      stdoutBytes += chunk.length;
      stdoutTailBuf = _appendTail(stdoutTailBuf, chunk);
      try { stdoutTap.push(chunk); } catch { /* 摘要抽取降级为纯尾窗 */ }
    });
    child.stderr?.on("data", (chunk) => {
      stderrBytes += chunk.length;
      stderrTailBuf = _appendTail(stderrTailBuf, chunk);
      try { stderrTap.push(chunk); } catch { /* 摘要抽取降级为纯尾窗 */ }
    });

    child.on("close", (code, signal) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      stdoutTap.finish();
      stderrTap.finish();
      // Tails are a FAILURE-diagnostic: only a non-success outcome carries
      // output content. Success keeps the byte-count-only contract.
      const failed = timedOut || code !== 0;
      resolve({
        command,
        exitCode: timedOut ? null : code,
        signal: timedOut ? null : signal,
        timedOut,
        durationMs: Date.now() - startTime,
        stdoutBytes,
        stderrBytes,
        stdoutTail: failed ? _tailString(stdoutTailBuf, stdoutBytes, stdoutTap) : "",
        stderrTail: failed ? _tailString(stderrTailBuf, stderrBytes, stderrTap) : "",
      });
    });

    child.on("error", (err) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      stdoutTap.finish();
      stderrTap.finish();
      resolve({
        command,
        exitCode: null,
        signal: null,
        timedOut: false,
        durationMs: Date.now() - startTime,
        stdoutBytes,
        stderrBytes,
        stdoutTail: _tailString(stdoutTailBuf, stdoutBytes, stdoutTap),
        stderrTail: _tailString(stderrTailBuf, stderrBytes, stderrTap),
        launchError: true,
      });
    });
  }).finally(() => awake.release());
}

// ===== TD-130 (R17) W1: bounded output-tail helpers =====

/**
 * Append a chunk to the rolling tail window, keeping at most TAIL_MAX_BYTES.
 * Pure buffer arithmetic — no decoding until the final _tailString call.
 */
function _appendTail(tail, chunk) {
  if (!chunk || chunk.length === 0) return tail;
  const merged = tail.length === 0 ? chunk : Buffer.concat([tail, chunk]);
  if (merged.length <= TAIL_MAX_BYTES) return merged;
  return merged.subarray(merged.length - TAIL_MAX_BYTES);
}

/**
 * Render the retained window as a diagnostic string. When output was dropped,
 * prefix an explicit marker with the exact dropped byte count so the reader
 * can see the truncation and its size. The cap slices at a byte boundary, so
 * a multi-byte UTF-8 sequence split at the head edge may decode to a
 * replacement character — acceptable for a diagnostic tail (the marker makes
 * the head edge visible).
 *
 * TD-490: 若传入抽取器且确有 `not ok` 块落在被截断区段（起始字节偏移
 * < dropped；完整落在尾窗内的不重复前置），把失败摘要拼在截断标记之前，
 * 让滚出尾窗的红行仍可诊断。三个前置条件由调用结构保证：本函数只在
 * 非成功路径被调用，且 dropped > 0 才会走到摘要分支。
 */
function _tailString(tail, totalBytes, extractor) {
  if (tail.length === 0) return "";
  const dropped = Math.max(0, totalBytes - tail.length);
  const body = tail.toString("utf8");
  if (dropped > 0 && extractor) {
    const excerpt = extractor.renderBeforeTail(dropped);
    if (excerpt) return `${excerpt}…[truncated ${dropped} bytes]\n${body}`;
  }
  return dropped > 0 ? `…[truncated ${dropped} bytes]\n${body}` : body;
}

// ===== TD-490: streaming TAP failure-excerpt extractor =====
//
// 与 _appendTail 并行消费同一原始字节流的小型状态机，全部容量严格有界：
//   · 单行保留 ≤ TAP_EXCERPT_LINE_MAX_BYTES 字节，超出部分只计数不保留
//     （防无换行大流撑爆内存；被截断行保留头 2048 字节 + 丢弃计数提示）；
//   · 每块 ≤ TAP_EXCERPT_BLOCK_MAX_LINES 行（含 not ok 行本身）；
//   · 汇总块文本 ≤ FAILURE_EXCERPT_MAX_BYTES 字节（放不下的块按剩余预算
//     码点截断并附提示，之后封闭预算）；
//   · 块数 ≤ FAILURE_EXCERPT_MAX_BLOCKS，超限块计入 omitted 计数。
// 字节偏移始终在未 decode 的 Buffer 上按 UTF-8 字节精确推进（CRLF 的 \r 计
// 入行内容，换行计 1 字节 \n），因此渲染时能准确区分哪些 not ok 块落在被
// 截断区段。worst-case 内存：已闭块总和 ≤ 8 KiB + 一个开块 ≤ 20×2048 字节。

const TAP_NOT_OK_RE = /^\s*not ok\b/;
const TAP_YAML_END_RE = /^\s*\.\.\.\s*$/;
// 诊断块的终止/切断行：缩进 YAML 的结束行、下一条结果行（ok/not ok）、
// node:test 的子测试标题行。
const TAP_BLOCK_BREAK_RE = /^\s*(?:ok\b|not ok\b|# Subtest:)/;
const TAP_EXCERPT_HEADER = "[TAP failures truncated before tail]";
const TAP_EXCERPT_CLIP_NOTE = "\n…[excerpt truncated]";
const TAP_LINE_DROP_NOTE = " …[+";

/**
 * Create a per-stream TAP failure-excerpt extractor.
 *
 * @returns {{push(chunk: Buffer|string): void, finish(): void,
 *   renderBeforeTail(dropped: number): string|null}}
 *   - push: 按到达顺序喂入原始输出 chunk（与 child.stdout/stderr "data" 并行）；
 *   - finish: 冲刷无换行的残余行并闭合成块；幂等；
 *   - renderBeforeTail: 渲染起始偏移落在被截断区段（byteOffset < dropped）的
 *     块为 `[TAP failures truncated before tail]\n<blocks>\n[…[more failures
 *     omitted: N]\n]`，无命中块时返回 null（调用方按原样渲染尾窗）。
 */
export function createTapFailureExtractor() {
  let lineStart = 0;             // 下一行的起始字节偏移（UTF-8 字节）
  let lineBuf = Buffer.alloc(0); // 当前行已保留的字节（≤ TAP_EXCERPT_LINE_MAX_BYTES）
  let lineDropped = 0;           // 当前行因单行上限被丢弃的字节数
  let blocks = [];               // 已收集 { byteOffset, text }
  let excerptBytes = 0;          // 已收集块文本的 UTF-8 字节数（含块间 1 字节换行）
  let omitted = 0;               // 因容量上限被丢弃的块数
  let budgetExhausted = false;   // 总字节预算用尽 → 之后的块全部计入 omitted
  let capturing = null;          // null | { byteOffset, lines: string[] }
  let finished = false;

  function absorb(bytes) {
    const room = TAP_EXCERPT_LINE_MAX_BYTES - lineBuf.length;
    if (room <= 0) {
      lineDropped += bytes.length;
    } else if (bytes.length <= room) {
      lineBuf = lineBuf.length === 0 ? Buffer.from(bytes) : Buffer.concat([lineBuf, bytes]);
    } else {
      lineBuf = Buffer.concat([lineBuf, bytes.subarray(0, room)]);
      lineDropped += bytes.length - room;
    }
  }

  // 冲刷当前待定行。行字节计数 = 已丢弃 + 已保留 + 终止符（\n 计 1；无终止
  // 符的残余行计 0），保证后续行偏移精确——被截断的长行也不例外。
  function flushLine(hasTerminator) {
    let text = lineBuf.toString("utf8");
    if (text.endsWith("\r")) text = text.slice(0, -1); // CRLF 归一为 LF 文本
    if (lineDropped > 0) text += `${TAP_LINE_DROP_NOTE}${lineDropped} bytes]`;
    handleLine(text, lineStart);
    lineStart += lineDropped + lineBuf.length + (hasTerminator ? 1 : 0);
    lineBuf = Buffer.alloc(0);
    lineDropped = 0;
  }

  function handleLine(text, offset) {
    if (capturing) {
      if (TAP_YAML_END_RE.test(text)) {
        capturing.lines.push(text);
        closeBlock();
        return;
      }
      if (TAP_BLOCK_BREAK_RE.test(text) || capturing.lines.length >= TAP_EXCERPT_BLOCK_MAX_LINES) {
        closeBlock();
        // 落到下方：本行可能是下一条 not ok 的起始。
      } else {
        capturing.lines.push(text);
        return;
      }
    }
    if (TAP_NOT_OK_RE.test(text)) {
      if (budgetExhausted || blocks.length >= FAILURE_EXCERPT_MAX_BLOCKS) {
        omitted += 1;
      } else {
        capturing = { byteOffset: offset, lines: [text] };
      }
    }
  }

  function closeBlock() {
    const block = capturing;
    capturing = null;
    if (!block) return;
    if (budgetExhausted || blocks.length >= FAILURE_EXCERPT_MAX_BLOCKS) {
      omitted += 1;
      return;
    }
    const text = block.lines.join("\n");
    const textBytes = Buffer.byteLength(text, "utf8");
    const remaining = FAILURE_EXCERPT_MAX_BYTES - excerptBytes;
    if (remaining <= 0) {
      budgetExhausted = true;
      omitted += 1;
      return;
    }
    if (textBytes <= remaining) {
      blocks.push({ byteOffset: block.byteOffset, text });
      excerptBytes += textBytes + 1; // +1：渲染时块间的换行
      if (excerptBytes >= FAILURE_EXCERPT_MAX_BYTES) budgetExhausted = true;
    } else {
      // 预算放不下整块：按剩余预算码点截断本块文本（提示行算在预算内），
      // 并封闭预算——之后的块全部计入 omitted。
      const room = remaining - Buffer.byteLength(TAP_EXCERPT_CLIP_NOTE, "utf8");
      blocks.push({ byteOffset: block.byteOffset, text: _clipUtf8(text, Math.max(0, room)) + TAP_EXCERPT_CLIP_NOTE });
      excerptBytes = FAILURE_EXCERPT_MAX_BYTES;
      budgetExhausted = true;
    }
  }

  return {
    push(chunk) {
      if (finished || chunk == null) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      let i = 0;
      while (i < buf.length) {
        const nl = buf.indexOf(10, i); // "\n"
        if (nl === -1) {
          absorb(buf.subarray(i, buf.length));
          i = buf.length;
        } else {
          if (nl > i) absorb(buf.subarray(i, nl));
          flushLine(true);
          i = nl + 1;
        }
      }
    },
    finish() {
      if (finished) return;
      finished = true;
      if (lineBuf.length > 0 || lineDropped > 0) flushLine(false);
      closeBlock();
    },
    renderBeforeTail(dropped) {
      const kept = blocks.filter((b) => b.byteOffset < dropped);
      if (kept.length === 0) return null;
      const parts = [TAP_EXCERPT_HEADER, ...kept.map((b) => b.text)];
      if (omitted > 0) parts.push(`…[more failures omitted: ${omitted}]`);
      return `${parts.join("\n")}\n`;
    },
  };
}

/** 按码点截断到 ≤ maxBytes UTF-8 字节（不劈开多字节序列；仅用于有界诊断文本）。 */
function _clipUtf8(text, maxBytes) {
  let out = "";
  let bytes = 0;
  for (const ch of text) {
    const width = Buffer.byteLength(ch, "utf8");
    if (bytes + width > maxBytes) break;
    out += ch;
    bytes += width;
  }
  return out;
}

// ===== Process tree kill =====

// Best-effort (never throws) — the process may have already exited.
function _killProcessTree(pid) {
  killProcessTree(pid, { pidFlag: "/PID", spawnOptions: { stdio: "ignore", windowsHide: true }, ownChild: true });
}

// ===== Timeout validation =====

function _validateTimeout(timeoutMs) {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new DeliveryError("execution_error", "timeoutMs must be a positive finite number");
  }
}

// ===== M12-6 (FR-05/FR-06): per-attempt temp isolation =====

/**
 * Build a unique per-attempt temp dir under the OS temp root and a full
 * subprocess environment pointing TMP/TEMP (Windows) and TMPDIR (POSIX) at it.
 * Each verification command (setup OR assertion) is its own attempt — two
 * attempts never share a temp dir, and none reuses a worker temp.
 *
 * On mkdtemp failure (rare OS/tooling error) the environment degrades honestly:
 * the OS temp root is still injected so subprocesses resolve a TMP/TEMP, but
 * `isolated` is false so the persisted environment fact records the degradation
 * rather than lying. This never aborts a run on a transient temp-dir failure.
 *
 * TD-240（2026-10-08，裁定⑤）：导出为共享函数（原模块私有 `_prepareAttemptEnv`
 * 纯改名+导出，行为零变化）——`runs verify-commit`（src/application/
 * runVerifyCommit.js）复用同一 env 确定性钉（TD-230 钉/剥 WAO_IN_WORKER/0047
 * 豁免/逐次 TMP 隔离），不复制第二份 env 构造。
 *
 * @param {boolean} [gateHeld=false] — 本进程持闸时，每个 attempt env 追加
 *     WAO_VERIFICATION_GATE_HELD=1（env 第一跳：验证子进程见即跳过再认领）。
 * @returns {Promise<{env: object, tempDir: string|null, isolated: boolean}>}
 */
export async function prepareAttemptEnv(gateHeld = false) {
  // 防自锁标记只在本进程真正持闸时注入；无闸/fail-open 绝不谎报。
  
// 0047（补席审计缺口）：验证命令由控制面在交付 worktree 内执行——cwd 命中
// 防向下派发门。这是 Lead 授权场景（验证即 Lead 行为），注入豁免；worker
// 自发 shell 不经此 env，门对其仍然有效。
const held = gateHeld ? { [VERIFICATION_GATE_HELD_ENV]: "1" } : {};
  // TD-230（2026-10-08，本批两例实证）：verifier 环境确定性钉。①部署级认证
  // 门禁 WAO_MCP_REQUIRE_CERTIFIED（User 作用域 setx）会随 process.env 渗入
  // 验证子进程——派发族测试在 verifier 里必假红（TD-227 交付实战：worker 自跑
  // 4 红 + Lead 干净 shell 同红，门禁归零后同一提交 60/60）。该门禁是 MCP 边界
  // 的派发策略，验证子进程不是生产派发；canonical 套件对测试子进程已同钉
  // （buildCanonicalChildEnv），verifier 对齐。②剥 WAO_IN_WORKER 血统标记
  // （纵深防御：现消费方 nestedDispatchGuard 认 WAO_ALLOW_NESTED_DISPATCH
  // 逃生口，但未来新增消费方未必——verifier 是控制面工具，其测试子进程不该
  // 被当 worker 对待）。
  // ③剥 WAO_INSTALL_ROOT 安装根提示。经全局 `wao` 派发的运行
  // 会把它一路带进验证命令的环境；验证命令里起的 CLI 会因此读主检出的配置，
  // 而不是交付工作树的。验证在 worktree 里跑，必须按 worktree 解析。
  const {
    [NESTED_WORKER_MARKER_ENV]: _strippedWorkerMarker,
    [INSTALL_ROOT_ENV]: _strippedInstallRoot,
    ...envBase
  } = process.env;
  const deterministicEnv = {
    ...envBase,
    WAO_MCP_REQUIRE_CERTIFIED: "0",
  };
  try {
    const dir = await mkdtemp(join(tmpdir(), "wao-verify-"));
    return { env: { ...deterministicEnv, TMP: dir, TEMP: dir, TMPDIR: dir, ...held, WAO_ALLOW_NESTED_DISPATCH: "1" }, tempDir: dir, isolated: true };
  } catch {
    const fallback = tmpdir();
    return {
      env: { ...deterministicEnv, TMP: fallback, TEMP: fallback, TMPDIR: fallback, ...held, WAO_ALLOW_NESTED_DISPATCH: "1" },
      tempDir: null,
      isolated: false,
    };
  }
}

/** Best-effort cleanup of a per-attempt temp dir. Never throws.
 * TD-240（裁定⑤）：随 prepareAttemptEnv 一同导出（纯改名+导出，行为零变化）
 * ——runs verify-commit 的逐命令 attempt 清理复用同一实现。 */
export async function cleanupAttemptEnv(attempt) {
  if (!attempt || !attempt.tempDir) return;
  try {
    await rm(attempt.tempDir, { recursive: true, force: true });
  } catch {
    // Best-effort — the OS temp dir is reaped independently.
  }
}

/**
 * Record a single command outcome. Carries the Lead-authored command string
 * itself, safe byte-counted facts, and — TD-130 (R17) — additive bounded
 * `stdoutTail`/`stderrTail` strings for FAILURE diagnosis only. Content class:
 * subprocess test output (repo-generated), ≤ TAIL_MAX_BYTES per side plus a
 * short truncation marker, riding the existing repo-wide no-credential
 * discipline (every transcript persistence path exact-secret-redacts the whole
 * delivery payload). The recorder ENFORCES the green-no-tail contract
 * structurally: a success-shaped result (exit 0, no timeout, no launch error)
 * records empty tails even if a custom runner reported content, and a runner
 * that returns no tail fields at all (legacy injected fakes) normalizes to ""
 * so every recorded result has the same shape.
 */
function _recordResult(index, command, result) {
  const green = result.exitCode === 0 && !result.timedOut && !result.launchError;
  return {
    index,
    command,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    stdoutBytes: result.stdoutBytes,
    stderrBytes: result.stderrBytes,
    stdoutTail: green || typeof result.stdoutTail !== "string" ? "" : result.stdoutTail,
    stderrTail: green || typeof result.stderrTail !== "string" ? "" : result.stderrTail,
  };
}

/**
 * Safe environment facts persisted on the DeliveryRef. Boolean scalars only —
 * the per-attempt temp dir PATH is never persisted (no absolute path leakage).
 */
function _envFacts(isolationFullyHeld) {
  return { tempPerAttempt: Boolean(isolationFullyHeld) };
}

// ===== Public API: verifyDelivery =====

/**
 * Verify a delivery commit by running Lead-authored commands against it.
 *
 * Steps:
 * 1. Validate input and timeout.
 * 2. If no commands and unavailableReason present → return unavailable.
 * 3. If no commands and no unavailableReason → fail closed (execution_error).
 * 4. Prove exact committed DeliveryRef (assertCommittedDeliveryRef).
 * 5. Execute commands sequentially, re-checking artifact integrity after each.
 * 6. Return updated DeliveryRef with verification status + results.
 *
 * @param {object} deliveryRef — committed DeliveryRef v1 (verification.status: "pending")
 * @param {{ timeoutMs?: number, runCommand?: Function,
 *           gate?: {acquire: Function}|null }} [opts] — gate 是 R23-F/B 的同机
 *     串行化闸缝（默认关）：传入时 acquire 先于首条命令、finally 恰好释放一次、
 *     持闸期间 attempt env 注入 WAO_VERIFICATION_GATE_HELD=1；fail-open 不改语义。
 * @returns {Promise<{ delivery: object, outcome: string, failureCode?: string }>}
 */
export async function verifyDelivery(deliveryRef, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const runCommand = opts.runCommand ?? runVerificationCommand;

  // Pre-check: deliveryRef must be an object with schema
  if (!deliveryRef || typeof deliveryRef !== "object") {
    throw new DeliveryError("artifact_mismatch", "deliveryRef must be an object");
  }
  if (deliveryRef.schemaVersion !== 1 || deliveryRef.kind !== "git_commit") {
    throw new DeliveryError("artifact_mismatch", "deliveryRef must be schemaVersion 1, kind git_commit");
  }

  // Validate timeout before any command execution
  _validateTimeout(timeoutMs);

  // Determine verification commands from the deliveryRef. assertion commands
  // (`commands`) remain the verification authority; `setupCommands` are the
  // optional Lead-authored environment preparation that runs BEFORE assertions.
  const commands = deliveryRef?.verification?.commands ?? [];
  const setupCommands = deliveryRef?.verification?.setupCommands ?? [];
  const unavailableReason = deliveryRef?.verification?.unavailableReason;

  // No assertion commands → unavailable / fail-closed. Setup does NOT run when
  // there are no assertions to prepare for (contract #3: setup precedes
  // assertions; M12-6 #19 — declared setup with no assertions is a no-op).
  // CTO RED #1 fix: must prove exact committed DeliveryRef BEFORE returning
  // unavailable.
  if (commands.length === 0) {
    if (typeof unavailableReason === "string" && unavailableReason.trim().length > 0) {
      // Exact proof before declaring unavailable — a forged/dirty ref must fail here.
      assertCommittedDeliveryRef(deliveryRef);
      return {
        delivery: _buildUpdatedRef(deliveryRef, {
          status: "unavailable",
          commands: [],
          unavailableReason,
          verifiedCommit: deliveryRef.deliveryCommit,
          results: [],
        }),
        outcome: "unavailable",
      };
    }
    // No commands and no reason → fail closed
    throw new DeliveryError("execution_error", "deliveryRef has no verification commands and no unavailableReason");
  }

  // Pre-execution exact proof
  assertCommittedDeliveryRef(deliveryRef);

  /**
   * The whole command sequence (setup + assertion), parameterized by whether
   * this process holds the machine lease. Extracted verbatim so the gate seam
   * below can wrap it in acquire/try-finally-release WITHOUT touching the
   * phase logic — every return path inside is covered by exactly one release.
   *
   * @param {boolean} gateHeld
   */
  const runPhases = async (gateHeld) => {
    // Per-attempt temp isolation is tracked across all commands (setup + assertion).
    const isolation = { fullyHeld: true };

    // ===== SETUP PHASE (contract #3): sequential, before assertions =====
    // Setup failure is a closed, actionable, safe set (setup_failed /
    // setup_timeout / setup_environment_error) — NEVER disguised as assertion
    // command_failed. Each setup step is followed by an exact delivery-commit /
    // tracked-artifact proof; tracked-artifact or lockfile drift is
    // artifact_mutated and assertions do NOT run.
    const setupResults = [];
    for (let i = 0; i < setupCommands.length; i++) {
      const r = await _runOneCommand(
        runCommand, setupCommands[i], deliveryRef.worktreePath, timeoutMs, deliveryRef, isolation, SETUP_CODES, gateHeld,
      );
      setupResults.push(_recordResult(i, setupCommands[i], r.result));

      if (r.outcome === "mutated") {
        return _failDelivery(deliveryRef, {
          setupCommands, commands, setupResults, results: [],
          failureCode: "artifact_mutated", failedPhase: "setup", failedCommandIndex: i,
          failureDetail: r.failureDetail,
          verifiedCommit: deliveryRef.deliveryCommit, timeoutMs, isolation,
        });
      }
      if (r.outcome === "failed") {
        return _failDelivery(deliveryRef, {
          setupCommands, commands, setupResults, results: [],
          failureCode: r.failureCode, failedPhase: "setup", failedCommandIndex: i,
          failureDetail: r.failureDetail,
          verifiedCommit: deliveryRef.deliveryCommit, timeoutMs, isolation,
        });
      }
    }

    // ===== ASSERTION PHASE (existing authority; zero drift on codes) =====
    const results = [];
    for (let i = 0; i < commands.length; i++) {
      const r = await _runOneCommand(
        runCommand, commands[i], deliveryRef.worktreePath, timeoutMs, deliveryRef, isolation, ASSERT_CODES, gateHeld,
      );
      results.push(_recordResult(i, commands[i], r.result));

      if (r.outcome === "mutated") {
        return _failDelivery(deliveryRef, {
          setupCommands, commands, setupResults, results,
          failureCode: "artifact_mutated", failedPhase: "assertion", failedCommandIndex: i,
          failureDetail: r.failureDetail,
          verifiedCommit: deliveryRef.deliveryCommit, timeoutMs, isolation,
        });
      }
      if (r.outcome === "failed") {
        return _failDelivery(deliveryRef, {
          setupCommands, commands, setupResults, results,
          failureCode: r.failureCode, failedPhase: "assertion", failedCommandIndex: i,
          failureDetail: r.failureDetail,
          verifiedCommit: deliveryRef.deliveryCommit, timeoutMs, isolation,
        });
      }
    }

    // All commands passed + final proof still holds (checked after last command)
    return {
      delivery: _buildUpdatedRef(deliveryRef, {
        status: "passed",
        commands,
        // setup contract is an append-only extension: persist ONLY when declared,
        // so deliveries without setup stay byte-identical (zero drift).
        ...(setupCommands.length > 0 ? { setupCommands, setupResults } : {}),
        verifiedCommit: deliveryRef.deliveryCommit,
        timeoutMs,
        results,
        environment: _envFacts(isolation.fullyHeld),
      }),
      outcome: "passed",
    };
  };

  // ===== R23-F/B Round B (TD-130): machine-level serialization gate seam =====
  //
  // 默认关：opts.gate 缺席 ⇒ 行为与历史版本逐字节一致（33 处注入式测试与单文件
  // 跑零漂移）。开启时（run 内验证、reverify、repackage、verify-commit 四条生产路径经 createCallerGate 显式传入）：
  //   · acquire 先于第一条命令——排队等待发生在任何 spawn 之前，而 per-command
  //     计时器在 spawn 时才武装，因此排队绝不消耗 verificationTimeoutMs；
  //   · 持闸期间每个 attempt env 注入 WAO_VERIFICATION_GATE_HELD=1（子进程见即
  //     跳过再认领——防自锁）；
  //   · fail-open：acquire ⇒ null（基础设施故障，闸已向 sink 打 WARNING）时无闸
  //     继续跑、不注入 HELD、不调用 release；
  //   · try/finally：passed / failed / 抛错都恰好释放一次；闸的争用与降级永不
  //     改变任何失败码语义（红线）。
  const gate = opts.gate && typeof opts.gate.acquire === "function" ? opts.gate : null;
  if (!gate) return runPhases(false);

  const handle = await gate.acquire();
  if (!handle) return runPhases(false); // fail-open（WARNING 已由闸写入 sink）
  try {
    return await runPhases(true);
  } finally {
    await handle.release();
  }
}

/**
 * R23-F/B Round B (TD-130)：生产路径入闸判定的单一工厂。
 *
 * 只有同时满足两个条件才创建闸对象：
 *   1. 调用方依赖默认验证器（usesDefaultVerifier）——注入了自定义
 *      verifyDeliveryFn 的调用方（全部既有测试、内部复用）一律不入闸，
 *      否则 npm test 的并发验证会真实争抢机器租约；
 *   2. gateEngaged(env)：kill switch 未关 且 本进程未持闸（防自锁）。
 *
 * 返回的闸对象交给 verifyDelivery 的 opts.gate 缝；acquire/release 生命周期
 * 由缝负责，调用方无需管理。
 *
 * @param {{usesDefaultVerifier: boolean, identity?: object, env?: NodeJS.ProcessEnv}} args
 * @returns {object|null} createVerificationGate 实例，或 null（不入闸）
 */
export function createCallerGate({ usesDefaultVerifier, identity = {}, env = process.env }) {
  if (!usesDefaultVerifier) return null;
  if (!gateEngaged(env)) return null;
  return createVerificationGate({ identity });
}

// ===== M12-6 (FR-05/FR-06): per-command runner + phase failure codes =====

// Closed-set failure code per phase. artifact_mutated is phase-agnostic (it
// takes priority over any command code) and is tagged with failedPhase by the
// caller. These are the ONLY setup-vs-assertion-distinct codes; setup failures
// never surface as assertion command_failed (contract #3).
const SETUP_CODES = { launch: "setup_environment_error", timeout: "setup_timeout", nonzero: "setup_failed" };
const ASSERT_CODES = { launch: "execution_error", timeout: "command_timeout", nonzero: "command_failed" };

// 第 249 批（12-08 第 242a 批第 3 轮复验）：事后核对遇到"读不出"（git 进程本身
// 失败，而不是读出来与交付不一致）时的有界重试。Windows 上文件被占用/对象暂时
// 打不开时 git 以 128 退出，和"真不是仓库/真不存在"同码，所以读失败比最初估计
// 的常见；间隔放宽到 500ms / 1500ms（总等待约 2 秒），仍然不改变验证语义。
const ARTIFACT_RECHECK_RETRY_DELAYS_MS = Object.freeze([500, 1500]);
// verification.failureDetail 的持久化上限（字符）：简短、单行、可诊断。
const FAILURE_DETAIL_MAX_CHARS = 200;

/**
 * 第 249 批：一次事后核对的结果分类，严格区分两类失败。
 *   - ok：核对通过；
 *   - mismatch：git 读取成功但结果与交付不一致（确定不一致）→ 仍判
 *     artifact_mutated；
 *   - unreadable：git 进程本身失败（读不出；异常不是比较抛出的 DeliveryError）
 *     → 先重试，三次都读不出判执行/环境错误（命令自己已失败时保留命令码）。
 * @param {object} deliveryRef
 * @returns {{kind:"ok"}|{kind:"mismatch",step:string,detail:string}|{kind:"unreadable",step:string,detail:string}}
 */
function _probeCommittedDeliveryRef(deliveryRef) {
  try {
    assertCommittedDeliveryRef(deliveryRef);
    return { kind: "ok" };
  } catch (err) {
    if (err instanceof DeliveryError) {
      return {
        kind: "mismatch",
        step: typeof err.failureStep === "string" ? err.failureStep : "commit",
        detail: _sanitizeFailureDetail(_errorSummary(err), deliveryRef?.worktreePath),
      };
    }
    return {
      kind: "unreadable",
      step: typeof err?.readStep === "string" ? err.readStep : "git",
      detail: _sanitizeFailureDetail(_errorSummary(err), deliveryRef?.worktreePath),
    };
  }
}

/**
 * 第 249 批：带重试的事后核对。读不出时按固定小间隔重试（最多 2 次）；只要
 * 有一次读成功，就按读到的结果（ok / mismatch）判定；三次都读不出返回
 * unreadable 及其尝试次数。
 * @param {object} deliveryRef
 */
async function _recheckCommittedDeliveryRef(deliveryRef) {
  const maxAttempts = ARTIFACT_RECHECK_RETRY_DELAYS_MS.length + 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const probe = _probeCommittedDeliveryRef(deliveryRef);
    if (probe.kind !== "unreadable" || attempt === maxAttempts) {
      return { ...probe, attempts: attempt };
    }
    await new Promise((resolve) => {
      setTimeout(resolve, ARTIFACT_RECHECK_RETRY_DELAYS_MS[attempt - 1]);
    });
  }
  // 不可达（循环必返回）；保持返回形状完整。
  return { kind: "unreadable", step: "git", detail: "artifact check unreadable", attempts: maxAttempts };
}

/** 单行错误摘要。只用于诊断；不写环境变量、不写凭据。 */
function _errorSummary(error) {
  const raw = error && typeof error.message === "string" ? error.message : String(error);
  return raw.replace(/\s+/g, " ").trim();
}

/**
 * 第 249 批第 2 轮：failureDetail 不带绝对路径。把 worktree 路径的各种形态
 * （原样 / 正斜杠 / 反斜杠 / resolve 后）替换成 `<worktree>` 占位。
 * @param {string} text
 * @param {unknown} worktreePath
 * @returns {string}
 */
function _sanitizeFailureDetail(text, worktreePath) {
  if (typeof worktreePath !== "string" || worktreePath.length === 0) return text;
  const resolved = resolve(worktreePath);
  const variants = [...new Set([
    worktreePath,
    worktreePath.replace(/\\/g, "/"),
    worktreePath.replace(/\//g, "\\"),
    resolved,
    resolved.replace(/\\/g, "/"),
  ])].filter((variant) => variant.length > 0).sort((a, b) => b.length - a.length);
  let out = text;
  for (const variant of variants) {
    out = out.split(variant).join("<worktree>");
  }
  return out;
}

/** 写进 verification.failureDetail 的有界单行说明：哪一步 + 具体不一致或读失败摘要。 */
function _failureDetailOf(probe) {
  const text = (probe.kind === "mismatch"
    ? `artifact mismatch at ${probe.step}: ${probe.detail}`
    : `artifact check unreadable at ${probe.step} after ${probe.attempts} attempts: ${probe.detail}`)
    .replace(/\s+/g, " ").trim();
  return text.length <= FAILURE_DETAIL_MAX_CHARS
    ? text
    : `${text.slice(0, FAILURE_DETAIL_MAX_CHARS - 1)}…`;
}

/**
 * Run one verification command (setup or assertion) with per-attempt temp
 * isolation, then re-prove the exact delivery commit / tracked artifacts.
 *
 * @param {Function} runCommand — command runner (real or fake)
 * @param {string} command — Lead-authored command string
 * @param {string} cwd — exact delivery commit worktree
 * @param {number} timeoutMs
 * @param {object} deliveryRef — for the post-command exact proof
 * @param {{fullyHeld: boolean}} isolation — shared flag flipped false on degradation
 * @param {{launch:string,timeout:string,nonzero:string}} codes — phase failure codes
 * @param {boolean} [gateHeld=false] — 持闸标记，透传给 attempt env 注入（env 第一跳）
 * @returns {Promise<{outcome:"ok"|"mutated"|"failed", failureCode?:string,
 *   failureDetail?:string, result:object}>}
 */
async function _runOneCommand(runCommand, command, cwd, timeoutMs, deliveryRef, isolation, codes, gateHeld = false) {
  const attempt = await prepareAttemptEnv(gateHeld);
  if (!attempt.isolated) isolation.fullyHeld = false;
  let result;
  try {
    result = await runCommand(command, cwd, { timeoutMs, env: attempt.env });
  } finally {
    await cleanupAttemptEnv(attempt);
  }

  // CTO RED #2 fix: re-run exact proof after EVERY command outcome (exit 0,
  // non-zero, timeout, launch-error). 第 249 批：确定不一致照旧 artifact_mutated
  // （优先于命令自己的码）；"读不出"先重试，三次都读不出时——
  //   · 命令自己成功（exit 0）→ 环境类码（assertion=execution_error /
  //     setup=setup_environment_error，都在可复验闭集里）；
  //   · 命令自己已失败（非零/超时/起不来）→ 保留它自己的码，别让"执行错误"
  //     盖掉 command_failed/command_timeout（MCP 摘要里 exitCode=1 + 执行错误
  //     会把主控误导向环境问题）；failureDetail 仍写明核对读不出。
  // 两种都不判不可复验的 artifact_mutated。
  const proof = await _recheckCommittedDeliveryRef(deliveryRef);
  if (proof.kind === "mismatch") {
    return { outcome: "mutated", failureDetail: _failureDetailOf(proof), result };
  }
  if (proof.kind === "unreadable") {
    const commandFailureCode = result.launchError
      ? codes.launch
      : result.timedOut
        ? codes.timeout
        : result.exitCode !== 0
          ? codes.nonzero
          : codes.launch;
    return {
      outcome: "failed",
      failureCode: commandFailureCode,
      failureDetail: _failureDetailOf(proof),
      result,
    };
  }

  // Artifact intact — classify the command's own outcome into the phase codes.
  if (result.launchError) return { outcome: "failed", failureCode: codes.launch, result };
  if (result.timedOut) return { outcome: "failed", failureCode: codes.timeout, result };
  if (result.exitCode !== 0) return { outcome: "failed", failureCode: codes.nonzero, result };
  return { outcome: "ok", result };
}

/**
 * Build a failed-verification result. Persists the setup/assertion command
 * contract, the phase that failed, and safe environment facts — all bound to
 * the exact deliveryCommit. Never mutates the input ref.
 */
function _failDelivery(originalRef, f) {
  const hasSetup = Array.isArray(f.setupCommands) && f.setupCommands.length > 0;
  const delivery = _buildUpdatedRef(originalRef, {
    status: "failed",
    commands: f.commands,
    // setup contract persisted ONLY when declared (zero drift for no-setup runs).
    ...(hasSetup ? { setupCommands: f.setupCommands, setupResults: f.setupResults } : {}),
    results: f.results,
    verifiedCommit: f.verifiedCommit,
    timeoutMs: f.timeoutMs,
    failureCode: f.failureCode,
    failedPhase: f.failedPhase,
    failedCommandIndex: f.failedCommandIndex,
    // 第 249 批：事后核对失败的有界单行原因（哪一步 + 确定不一致内容或 git
    // 读失败摘要）。只在 artifact 核对失败时出现；命令自身的失败不带该字段。
    ...(typeof f.failureDetail === "string" && f.failureDetail.length > 0
      ? { failureDetail: f.failureDetail }
      : {}),
    environment: _envFacts(f.isolation.fullyHeld),
  });
  return { delivery, outcome: "failed", failureCode: f.failureCode };
}

// ===== Helper: build updated DeliveryRef =====

/**
 * Build a new DeliveryRef with updated verification object.
 * Never mutates the input ref. Preserves all other fields byte-for-byte.
 */
function _buildUpdatedRef(originalRef, verificationFields) {
  return {
    ...originalRef,
    verification: {
      ...verificationFields,
    },
    // Preserve acceptance and integration unchanged
    acceptance: { ...originalRef.acceptance },
    integration: { ...originalRef.integration },
  };
}
