// src/application/runAttention.js
//
// 第 164 批（TD-139 / TD-395）：运行中的事实摘要 + 可数苗头。
//
// 同一份**原始**转录快照上只扫一遍：计数用原始值，只有要进摘要的文字
//（recent / 相对路径）才过既有的 headOfRedactedText / tailOfRedactedText 脱敏
// 管道。这里不调用整页 projectRunActivity，也不按运行时分支：命令-结果关联与
// 退出状态分类复用 runActivityProjection.js 的内部导出（projectRunActivity 也
// 调用同一份），只用于 recent 里的命令 exit 展示，不再按命令重复叫醒。
//
// WAO 只报事实：summary 是少量可机读事实；attention 是 summary.signals 里第一条
// 未被确认（acknowledgedAttentionIds）的信号，或 null。是否纠偏归 Lead。
//
// 旧快照（没有任何带 runId 信封的事件）不报错：summary 与 attention 都是 null。
//
// Architectural contract:
//   - PURE application projection: no I/O, no MCP/zod/commands imports, no
//     process spawn, no runtime-name branching.
//   - The command inference gate is the SAME backend fact runActivity.js reads
//     (LAST bound session.created backend) and the SAME proven-backend set in
//     scorecard.js — no second inference rule.
//   - Git-ignored filtering is NOT done here: callers pass the ignored relative
//     paths they observed (readRunIgnoredPaths). The projector stays pure.

import { createHash } from "node:crypto";

import { createSecretRedactor } from "../secretRedaction.js";
import { RUN_EVENT_KINDS, isOwnerOnlyTelemetryEvent } from "../runEvent.js";
import { isPathAllowed } from "../delivery.js";
import { foldAbsolutePaths } from "./ownerReadModel.js";
import { secondsSinceLastEffect } from "./runQuietAdvisory.js";
import { projectReadOnlyObservation } from "./runReadOnlyObservation.js";
import {
  boundWorktreePath,
  deriveRelativePath,
  projectScopeObservation,
} from "./runScopeObservation.js";
import {
  buildCommandToolResultIndex,
  commandExitFact,
  headOfRedactedText,
  safeSliceUtf16,
} from "./runActivityProjection.js";

// ===== Closed set =====
//
// Wake reasons across the CLI/MCP waiting surfaces. `check_in_due` is synthesized
// by the CLI timer (not emitted as a snapshot signal); the two snapshot-backed
// signals are declared separately for the wire signal schema.
export const RUN_ATTENTION_REASONS = Object.freeze([
  "read_only_write_observed",
  "outside_declared_paths",
  "check_in_due",
]);

export const RUN_ATTENTION_SIGNAL_REASONS = Object.freeze([
  "read_only_write_observed",
  "outside_declared_paths",
]);

export const RUN_ATTENTION_SUMMARY_MAX_BYTES = 2048;
export const RUN_ATTENTION_RECENT_LIMIT = 3;
export const RUN_ATTENTION_TEXT_CAP = 160;
export const RUN_ATTENTION_RECENT_DEGRADED_CAP = 80;
export const RUN_ATTENTION_PATH_CAP = 256;
export const RUN_ATTENTION_SIGNAL_PATHS_CAP = 3;
export const RUN_ATTENTION_COUNT_WINDOW_MS = 10 * 60 * 1000;

export const ATTENTION_ID_PREFIX = "att_";
export const ATTENTION_ID_PATTERN = /^att_[0-9a-f]{16}$/;
export const MAX_ACKNOWLEDGED_ATTENTION_IDS = 32;

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * attentionId = "att_" + sha256(runId | reason | anchorSeq) 的前 16 位十六进制。
 * 两个 snapshot 信号都以第一次观察到的事实事件 seq 为锚点。
 *
 * @param {object} input
 * @param {string} input.runId
 * @param {string} input.reason
 * @param {number} input.anchorSeq
 * @returns {string}
 */
export function makeAttentionId({ runId, reason, anchorSeq }) {
  return `${ATTENTION_ID_PREFIX}${sha256Hex(`${runId}|${reason}|${anchorSeq}`).slice(0, 16)}`;
}

/**
 * `--check-in-minutes` 的合成 attentionId：sha256("check_in" | 本次截止时刻 ISO)
 * 的前 16 位十六进制——没有证据 seq。
 *
 * @param {string} dueAtIso
 * @returns {string}
 */
export function makeCheckInAttentionId(dueAtIso) {
  return `${ATTENTION_ID_PREFIX}${sha256Hex(`check_in|${dueAtIso}`).slice(0, 16)}`;
}

function isPlainObject(e) {
  return e !== null && typeof e === "object" && !Array.isArray(e);
}

function eventSeq(event, ordinal) {
  return Number.isInteger(event?.seq) && event.seq >= 0 ? event.seq : ordinal;
}

function tsMs(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function bounded(redactor, raw, cap, foldPaths = foldAbsolutePaths) {
  return headOfRedactedText(typeof raw === "string" ? raw : "", redactor, cap, foldPaths).text;
}

/**
 * The outside-declared-path candidates from ONE snapshot: exactly the evaluable
 * file_written events whose derived relative path is not in the persisted
 * delivery.allowedPaths. Pure; no git. Callers feed the returned relative paths
 * to readRunIgnoredPaths, then pass the ignored set back to projectRunAttention.
 *
 * @param {object[]} events
 * @param {{runId: string}} opts
 * @returns {{root: string|null, writes: Array<{seq: number, path: string}>}}
 */
export function outsideDeclaredPathCandidates(events, { runId } = {}) {
  if (!Array.isArray(events) || typeof runId !== "string" || runId.length === 0) {
    return { root: null, writes: [] };
  }
  const bound = events.filter((e) => isPlainObject(e) && e.runId === runId);
  const root = boundWorktreePath(bound, runId);
  if (root === null) return { root: null, writes: [] };
  const started = bound.find((e) => e.type === "run.started" && e.runId === runId);
  const allowedPaths = Array.isArray(started?.delivery?.allowedPaths)
    ? started.delivery.allowedPaths
      .filter((p) => typeof p === "string")
      .map((p) => p.replace(/\\/g, "/"))
    : null;
  if (allowedPaths === null || allowedPaths.length === 0) return { root, writes: [] };
  const writes = [];
  for (let i = 0; i < bound.length; i += 1) {
    const event = bound[i];
    if (event.type !== "run.event" || event.kind !== "file_written"
      || typeof event.path !== "string") continue;
    const rel = deriveRelativePath(event.path, root);
    if (rel === null || isPathAllowed(rel, allowedPaths)) continue;
    writes.push({ seq: eventSeq(event, i + 1), path: rel });
  }
  return { root, writes };
}

/** Drop file_written events whose path cannot be derived under the worktree.
 *  Both write-signal projectors are mounted on this filtered prefix so one
 *  out-of-worktree write cannot silence the evaluable writes. */
function dropUnevaluableFileWrites(events, runId) {
  const root = boundWorktreePath(events, runId);
  if (root === null) return events;
  return events.filter((event) => {
    if (event?.type !== "run.event" || event.kind !== "file_written") return true;
    if (typeof event.path !== "string") return false;
    return deriveRelativePath(event.path, root) !== null;
  });
}

const SHELL_TOOL_NAMES = new Set([
  "bash", "sh", "shell", "powershell", "pwsh", "cmd", "command",
  "run_command", "exec", "terminal", "spawn",
]);

function isShellToolUse(event) {
  const input = event.input;
  if (isPlainObject(input) && typeof input.command === "string") return true;
  const tool = typeof event.tool === "string" ? event.tool.trim().toLowerCase() : "";
  const base = tool.split(/[\\/]/).pop();
  return SHELL_TOOL_NAMES.has(tool) || SHELL_TOOL_NAMES.has(base);
}

function messageText(event) {
  const parts = Array.isArray(event.parts) ? event.parts : [];
  return parts
    .filter((p) => isPlainObject(p) && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

/** A contentful recent row, or null for content-free / duplicate activity. */
function recentRow(event, kind, redactor, executionRoot, commandTexts) {
  switch (kind) {
    case "command": {
      const text = bounded(redactor, event.command, RUN_ATTENTION_TEXT_CAP);
      return text.length > 0 ? { kind, text } : null;
    }
    case "file_written": {
      if (typeof event.path !== "string" || executionRoot === null) return null;
      const rel = deriveRelativePath(event.path, executionRoot);
      if (rel === null) return null;
      return { kind, text: bounded(redactor, rel, RUN_ATTENTION_TEXT_CAP) };
    }
    case "message": {
      if (event.role !== "assistant") return null;
      const text = bounded(redactor, messageText(event), RUN_ATTENTION_TEXT_CAP);
      return text.length > 0 ? { kind, text } : null;
    }
    case "tool_use": {
      if (isShellToolUse(event)) return null;
      const input = event.input;
      if (!isPlainObject(input)) return null;
      if (typeof input.command === "string" && commandTexts.has(input.command)) return null;
      const rawPath = input.file_path ?? input.path;
      if (typeof rawPath !== "string" || rawPath.length === 0) return null;
      const tool = typeof event.tool === "string" && event.tool.length > 0 ? event.tool : "tool";
      // Same pipeline as command text: redact + fold the ORIGINAL string first.
      // Only then may an in-worktree path be replaced by its relative form.
      const safeRaw = bounded(redactor, `${tool} ${rawPath}`, RUN_ATTENTION_TEXT_CAP);
      // A URL is not a filesystem path: deriveRelativePath would collapse `://`
      // to `/` and the later redaction/folding would see a different string.
      const urlLike = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(rawPath);
      const rel = executionRoot === null || urlLike ? null : deriveRelativePath(rawPath, executionRoot);
      return {
        kind,
        text: rel === null ? safeRaw : bounded(redactor, `${tool} ${rel}`, RUN_ATTENTION_TEXT_CAP),
      };
    }
    // thinking (even with bounded text since batch 311) does not enter the
    // attention summary; nor do tool_result / runtime_activity / metrics / done.
    // A command's starting tool_use is skipped above.
    default:
      return null;
  }
}

/**
 * Compute the compact fact summary + the first unacknowledged attention signal.
 *
 * @param {object[]} events — raw transcript snapshot (untrusted)
 * @param {object} options
 * @param {string} options.runId
 * @param {number} [options.nowMs]
 * @param {Iterable<string>} [options.acknowledgedAttentionIds]
 * @param {Set<string>|string[]|null} [options.ignoredPaths] — relative paths
 *   proven git-ignored by the caller. `null`/undefined means the git probe was
 *   unavailable: the outside-declared signal stays silent (facts still count).
 * @param {object} [options.env] — redactor env (tests)
 * @returns {{summary: object|null, attention: object|null}}
 */
export function projectRunAttention(events, {
  runId, nowMs = Date.now(), acknowledgedAttentionIds = [], ignoredPaths = null, env,
} = {}) {
  if (!Array.isArray(events) || typeof runId !== "string" || runId.length === 0) {
    return { summary: null, attention: null };
  }
  const bound = events.filter((e) => isPlainObject(e) && e.runId === runId);
  // Pre-envelope legacy snapshot: run_status tolerates it, run_activity rejects
  // it. Attention facts are only meaningful on the bound shape — stay silent.
  if (bound.length === 0) return { summary: null, attention: null };
  if (!Number.isFinite(nowMs)) nowMs = Date.now();

  const redactor = createSecretRedactor(env ?? process.env);
  const commandTexts = new Set(
    bound
      .filter((e) => e.type === "run.event" && e.kind === "command" && typeof e.command === "string")
      .map((e) => e.command),
  );
  const backend = [...bound].reverse().find((e) => e.type === "session.created")?.backend;
  const toolResultsById = buildCommandToolResultIndex(bound, backend);
  const started = bound.find((e) => e.type === "run.started");
  const executionRoot = typeof started?.worktreePath === "string"
    ? started.worktreePath
    : (typeof started?.cwd === "string" ? started.cwd : null);

  let observedSeq = 0;
  let firstTs = null;
  let startedTs = null;
  let submittedTs = null;
  let commandsCount = 0;
  let toolErrorResults = 0;
  let providerRetries = 0;
  const fileWrites = [];
  const activityLog = [];
  const uniqueWrittenPaths = new Set();
  const filesWrittenPaths = [];
  const filesWrittenPathSet = new Set();

  for (let i = 0; i < bound.length; i += 1) {
    const event = bound[i];
    const seq = eventSeq(event, i + 1);
    if (seq > observedSeq) observedSeq = seq;
    const ts = tsMs(event.ts);
    if (ts !== null) {
      if (firstTs === null) firstTs = ts;
      if (event.type === "run.started" && startedTs === null) startedTs = ts;
      if (event.type === "run.submitted" && submittedTs === null) submittedTs = ts;
    }

    if (event.type !== "run.event") continue;
    const kind = RUN_EVENT_KINDS.includes(event.kind) ? event.kind : "other";
    // 第 312 批：模型请求计时/用量事实不进 attention 的近况/计数。
    if (isOwnerOnlyTelemetryEvent(event)) continue;

    if (kind === "command") {
      commandsCount += 1;
    } else if (kind === "tool_result" && event.isError === true && ts !== null) {
      const age = nowMs - ts;
      if (age >= 0 && age <= RUN_ATTENTION_COUNT_WINDOW_MS) toolErrorResults += 1;
    } else if (kind === "runtime_activity" && event.status === "provider_retry" && ts !== null) {
      const age = nowMs - ts;
      if (age >= 0 && age <= RUN_ATTENTION_COUNT_WINDOW_MS) providerRetries += 1;
    }

    if (kind === "file_written" && typeof event.path === "string" && event.path.length > 0) {
      uniqueWrittenPaths.add(event.path);
      let rel = executionRoot === null ? null : deriveRelativePath(event.path, executionRoot);
      if (rel !== null) {
        // Only a relative path may cross the summary boundary.
        rel = bounded(redactor, rel, RUN_ATTENTION_PATH_CAP);
        if (!filesWrittenPathSet.has(rel) && filesWrittenPaths.length < RUN_ATTENTION_SIGNAL_PATHS_CAP) {
          filesWrittenPathSet.add(rel);
          filesWrittenPaths.push(rel);
        }
      }
      fileWrites.push({ seq, ts, path: event.path, rel });
    }

    const row = recentRow(event, kind, redactor, executionRoot, commandTexts);
    if (row !== null) {
      if (kind === "command") row.exit = commandExitFact(event, toolResultsById).status;
      activityLog.push(row);
    }
  }

  // ===== Advisory write signals (same projectors as run_activity) =====
  const writeSignals = [];
  // `null` = git probe unavailable (signal must stay silent); a Set (including
  // the empty set) = the caller proved which outside paths are git-ignored.
  const ignoredSet = ignoredPaths === null || ignoredPaths === undefined
    ? null
    : (ignoredPaths instanceof Set ? ignoredPaths : new Set(ignoredPaths));
  const evaluableBound = dropUnevaluableFileWrites(bound, runId);
  const evaluableWrites = fileWrites.filter((write) => write.rel !== null);
  let readOnlyObservation = null;
  let scopeObservation = null;
  try {
    readOnlyObservation = projectReadOnlyObservation(evaluableBound, { runId, terminal: false, env });
  } catch { readOnlyObservation = null; }
  if (readOnlyObservation?.status === "writes_observed") {
    const firstWrite = evaluableWrites[0];
    const lastWrite = evaluableWrites.at(-1);
    const safePaths = [];
    const seen = new Set();
    for (const write of evaluableWrites) {
      const safe = bounded(redactor, write.rel, RUN_ATTENTION_PATH_CAP);
      if (!seen.has(safe)) {
        seen.add(safe);
        safePaths.push(safe);
      }
      if (safePaths.length >= RUN_ATTENTION_SIGNAL_PATHS_CAP) break;
    }
    writeSignals.push({
      reason: "read_only_write_observed",
      attentionId: makeAttentionId({
        runId, reason: "read_only_write_observed", anchorSeq: firstWrite?.seq ?? 0,
      }),
      anchorSeq: firstWrite?.seq ?? 0,
      lastSeq: lastWrite?.seq ?? firstWrite?.seq ?? 0,
      count: readOnlyObservation.writtenPathCount,
      paths: safePaths,
    });
  }
  try {
    scopeObservation = projectScopeObservation(evaluableBound, { runId, terminal: false, env });
  } catch { scopeObservation = null; }
  if (scopeObservation?.status === "outside_declared_paths" && ignoredSet !== null) {
    const candidates = outsideDeclaredPathCandidates(bound, { runId });
    const relevant = candidates.writes.filter((write) => !ignoredSet.has(write.path));
    if (relevant.length > 0) {
      const safePaths = [];
      const seen = new Set();
      for (const write of relevant) {
        const safe = bounded(redactor, write.path, RUN_ATTENTION_PATH_CAP);
        if (!seen.has(safe)) {
          seen.add(safe);
          safePaths.push(safe);
        }
        if (safePaths.length >= RUN_ATTENTION_SIGNAL_PATHS_CAP) break;
      }
      writeSignals.push({
        reason: "outside_declared_paths",
        attentionId: makeAttentionId({
          runId, reason: "outside_declared_paths", anchorSeq: relevant[0].seq,
        }),
        anchorSeq: relevant[0].seq,
        lastSeq: relevant.at(-1).seq,
        count: new Set(relevant.map((write) => write.path)).size,
        paths: safePaths,
      });
    }
  }

  const signals = writeSignals;

  const startBase = startedTs ?? submittedTs ?? firstTs;
  const elapsedSeconds = startBase === null ? 0 : Math.max(0, Math.floor((nowMs - startBase) / 1000));
  const quiet = secondsSinceLastEffect(bound, nowMs);
  const recent = activityLog.slice(-RUN_ATTENTION_RECENT_LIMIT).reverse();
  const summary = {
    observedSeq,
    elapsedSeconds,
    quietSeconds: quiet === null ? null : Math.max(0, quiet),
    counts: {
      commands: commandsCount,
      toolErrorResults,
      providerRetries,
      filesWritten: uniqueWrittenPaths.size,
    },
    ...(filesWrittenPaths.length > 0 ? { filesWrittenPaths } : {}),
    recent,
    signals,
    truncated: false,
  };

  degradeSummary(summary);
  const ack = new Set(
    Array.isArray(acknowledgedAttentionIds) ? acknowledgedAttentionIds : [...(acknowledgedAttentionIds ?? [])],
  );
  const attention = summary.signals.find((s) => !ack.has(s.attentionId)) ?? null;
  return { summary, attention };
}

/** Serialized UTF-8 byte length of a summary object (schema/test parity). */
export function summarySerializedBytes(summary) {
  return Buffer.byteLength(JSON.stringify(summary), "utf8");
}

function summaryFits(summary) {
  return summarySerializedBytes(summary) <= RUN_ATTENTION_SUMMARY_MAX_BYTES;
}

function shortenText(text, cap) {
  return typeof text === "string" && text.length > cap ? safeSliceUtf16(text, 0, cap) : text;
}

/**
 * Fixed-order degradation. `signals` entries themselves are never removed; each
 * step only shortens already-redacted text.
 */
function degradeSummary(summary) {
  let changed = false;
  const steps = [
    () => {
      for (const row of summary.recent) row.text = shortenText(row.text, RUN_ATTENTION_RECENT_DEGRADED_CAP);
    },
    () => {
      summary.recent = summary.recent.slice(0, 1);
    },
    () => {
      delete summary.filesWrittenPaths;
    },
    () => {
      for (const signal of summary.signals) {
        if (!Array.isArray(signal.paths)) continue;
        signal.paths = signal.paths.map((path) => shortenText(path, RUN_ATTENTION_RECENT_DEGRADED_CAP));
      }
    },
    () => {
      // Keep every signal and its count; drop only the display path list.
      for (const signal of summary.signals) {
        if (Array.isArray(signal.paths)) signal.paths = [];
      }
    },
  ];
  for (const step of steps) {
    if (summaryFits(summary)) break;
    step();
    changed = true;
  }
  if (!summaryFits(summary)) {
    // Last resort for pathological recent text; signals are never deleted.
    for (const row of summary.recent) row.text = "";
    changed = true;
  }
  summary.truncated = changed;
}
