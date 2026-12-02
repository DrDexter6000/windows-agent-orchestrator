// src/gitLocalExclude.js
//
// M11-1B (reframed): Runtime-neutral WAO worktree checkout hygiene.
//
// `ensureWaoWorktreeExclude` is a SHORT transaction that ensures the
// repository-local .git/info/exclude contains exactly one effective root rule
// `/.wao-worktrees/`. The cross-process lock covers ONLY the exclude
// read/normalize/write/read-back verify. After the lock is released, the
// caller (src/isolation.js) runs `git worktree add` WITHOUT holding the lock.
//
// Per CTO reframe (M11-1B round 2): `/.wao-worktrees/` is a STABLE repository-
// local hygiene rule. It is NOT removed when a worktree is removed, and it is
// NOT rolled back when `git worktree add` fails. Folding worktree-add into the
// exclude transaction was an over-design that produced a long lock and
// fragile re-ensure branches; it is removed.
//
// Architectural contract:
//   - Runtime-neutral: no Codex/OpenCode/MCP host dependency.
//   - Does NOT import src/commands/*, src/mcp/*, src/application/*, or any host
//     adapter module. No MCP SDK or zod.
//   - Uses Node built-ins and structured `execFileSync` Git calls only.
//   - Never shell-builds a Git command string.
//   - Never edits the tracked `.gitignore`. Only the repository-local
//     `.git/info/exclude` (which is not tracked by Git).
//
// Lock contract (TD-398: named-pipe exclusive lock; no lock files, no age lease):
//   - Mutual exclusion is a Windows named-pipe exclusive lock derived from the
//     repository's common git dir + the exclude file's own relative path
//     (src/exclusiveLock.js). While the holder is alive nobody else can listen
//     on the same pipe name; the OS releases it when the holder exits or is
//     killed — there is no "stale after N ms" takeover and no lock file to
//     recover.
//   - Different spellings of the same repository path (drive-letter case,
//     separators, junction aliases) resolve to one lock: exclusiveLockName
//     realpaths + case-folds the base dir on Windows.
//   - Waiting is bounded by LOCK_TIMEOUT_MS; exhausting it throws the fixed
//     "Timed out waiting for WAO exclude lock" error (the exclude file path is
//     named, no transient state is written by the waiter).
//   - Old on-disk `exclude.wao-lock` files are not read and not cleaned up.

import { execFileSync } from "node:child_process";
import {
  existsSync, readFileSync, mkdirSync, statSync,
} from "node:fs";
import { join, resolve, isAbsolute, dirname } from "node:path";
import { atomicWriteFileSync, removeFileSync } from "./atomicWriteSync.js";
import { ExclusiveLockTimeoutError, acquireExclusiveLock, exclusiveLockName } from "./exclusiveLock.js";

/** The single exact root rule WAO owns in .git/info/exclude. */
export const WAO_WORKTREE_EXCLUDE_RULE = "/.wao-worktrees/";

const LOCK_TIMEOUT_MS = 10000;   // how long to wait to acquire the lock
// 命名管道独占锁的用途前缀 + 锁键（排除文件的仓库内相对路径；Windows 按文件名
// 大小写不敏感折叠，与 transcript.js 的 appendLockName 同一口径）。
const EXCLUDE_LOCK_PURPOSE = "wao-worktree-exclude";
const EXCLUDE_LOCK_KEY = "info/exclude";

/**
 * 排除锁的锁名：仓库公共 git 目录的真实路径（不同写法折叠成一把）+ 排除文件的相对
 * 路径。基目录必须存在（exclusiveLockName 要对它做 realpath）——调用方刚用
 * `rev-parse --git-common-dir` 拿到它。
 *
 * @param {string} commonGitDir
 * @returns {string} 命名管道锁名
 */
export function excludeLockName(commonGitDir) {
  const key = process.platform === "win32" ? EXCLUDE_LOCK_KEY.toLowerCase() : EXCLUDE_LOCK_KEY;
  return exclusiveLockName(EXCLUDE_LOCK_PURPOSE, commonGitDir, key);
}

// ── Git dir resolution ───────────────────────────────────────────────────────

/**
 * Resolve the repository's effective shared/common Git directory for a source
 * checkout. Uses `--git-common-dir` so linked-worktree sources land the rule
 * in the shared common dir (where info/exclude is read for all linked worktrees).
 *
 * @param {string} sourceCwd
 * @param {Function} [gitExec] - injectable (args, opts) => stdout string
 * @returns {string} absolute common git dir path
 */
export function resolveCommonGitDir(sourceCwd, gitExec) {
  const git = gitExec ?? defaultGitExec;
  let raw = git(["rev-parse", "--git-common-dir"], { cwd: sourceCwd, encoding: "utf8" });
  raw = String(raw).trim();
  if (!isAbsolute(raw)) raw = resolve(sourceCwd, raw);
  return raw;
}

// ── Pure byte helpers ────────────────────────────────────────────────────────

function detectNewline(content) {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

/**
 * Count lines that are exactly the rule. A rule on the first line preceded by
 * a UTF-8 BOM counts (the BOM is an encoding marker, not part of the rule).
 */
export function countExactRule(content, rule = WAO_WORKTREE_EXCLUDE_RULE) {
  if (!content) return 0;
  const stripped = content.startsWith("\uFEFF") ? content.slice(1) : content;
  return stripped.split(/\r?\n/).filter((l) => l === rule).length;
}

function defaultGitExec(args, opts) {
  return execFileSync("git", args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, ...opts });
}

function defaultWriteExclude(excludeFilePath, content) {
  const infoDir = dirname(excludeFilePath);
  if (!existsSync(infoDir)) mkdirSync(infoDir, { recursive: true });
  atomicWriteFileSync(excludeFilePath, content);
}

function defaultReadExclude(filePath) {
  if (!existsSync(filePath)) return null;
  return readFileSync(filePath, "utf8");
}

/**
 * Compute new exclude content that converges the WAO rule to exactly one
 * occurrence while preserving every non-WAO line byte-for-byte (BOM, CRLF/LF,
 * user rules, comment lines). Keeps the first exact-rule occurrence; drops
 * subsequent duplicate exact-rule lines. Appends one rule if none exists.
 *
 * @param {string} content - current exclude content (may be null/empty)
 * @returns {{ content: string, mutated: boolean }}
 */
function prepareExcludedContent(content) {
  const rule = WAO_WORKTREE_EXCLUDE_RULE;
  const hadContent = content && content.length > 0;

  if (!hadContent) {
    return { content: rule + "\n", mutated: true };
  }

  const nl = detectNewline(content);
  const lines = content.split(/(\r?\n)/); // [line, sep, line, sep, ...]
  let seenRule = false;
  const out = [];
  let removedDup = false;
  const stripBom = (s) => (s.startsWith("\uFEFF") ? s.slice(1) : s);
  for (let i = 0; i < lines.length; i += 1) {
    const seg = lines[i];
    const isLineText = (i % 2 === 0);
    if (isLineText && stripBom(seg) === rule) {
      if (!seenRule) {
        seenRule = true;
        out.push(seg); // keep first occurrence (preserve any BOM prefix)
      } else {
        removedDup = true;
        if (i + 1 < lines.length && /^\r?\n$/.test(lines[i + 1])) i += 1; // drop separator too
      }
    } else {
      out.push(seg);
    }
  }
  let newContent = out.join("");
  if (seenRule) return { content: newContent, mutated: removedDup };

  // No exact rule → append, preserving BOM at start.
  const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = bom ? content.slice(1) : content;
  const needsSep = body.length > 0 && !body.endsWith("\n") && !body.endsWith("\r\n");
  const sep = needsSep ? nl : "";
  newContent = bom + body + sep + rule + nl;
  return { content: newContent, mutated: true };
}

function restoreSnapshot(excludeFile, snapExists, snapBytes, writeExclude) {
  if (!snapExists) {
    removeFileSync(excludeFile);
    return;
  }
  writeExclude(excludeFile, snapBytes.toString("utf8"));
}

function tryRestore(excludeFile, snapExists, snapBytes, writeExclude) {
  try {
    restoreSnapshot(excludeFile, snapExists, snapBytes, writeExclude);
    return null;
  } catch (err) {
    return err;
  }
}

// ── Cross-process lock (named-pipe exclusive) ────────────────────────────────

/**
 * Acquire the cross-process lock for one repository's exclude transaction.
 * Returns the release function of the named-pipe lock (see src/exclusiveLock.js);
 * the OS frees the pipe when the holder exits or is killed, so there is nothing
 * to recover and no lock file to leave behind.
 *
 * Waiting is bounded by LOCK_TIMEOUT_MS; exhaustion throws the fixed timeout
 * error naming the exclude file (the historical lock path is gone).
 *
 * @param {{commonGitDir:string, excludeFile:string}} target
 * @returns {Promise<() => Promise<void>>}
 */
async function acquireExcludeLock({ commonGitDir, excludeFile }) {
  try {
    return await acquireExclusiveLock(excludeLockName(commonGitDir), { timeoutMs: LOCK_TIMEOUT_MS });
  } catch (error) {
    if (error instanceof ExclusiveLockTimeoutError) {
      throw new Error(`Timed out waiting for WAO exclude lock: ${excludeFile}`, { cause: error });
    }
    throw error;
  }
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Ensure the repository-local exclude contains exactly one WAO worktree rule.
 * SHORT transaction: acquires the cross-process lock, reads the current
 * exclude, normalizes it (exact-one convergence), writes atomically, read-back
 * verifies, releases the lock. On any read/write/verify failure, restores the
 * locked-time bytes/absence and surfaces the error (original + cleanup if
 * restore also fails).
 *
 * This does NOT run `git worktree add`. The caller runs that AFTER this
 * returns, without holding the exclude lock. The rule is STABLE: a failed
 * `git worktree add` does NOT roll it back.
 *
 * @param {string} sourceCwd
 * @param {object} [opts]
 * @param {Function} [opts.gitExec]
 * @param {Function} [opts.writeExclude] - (filePath, content) => void
 * @param {Function} [opts.readExclude] - (filePath) => string|null
 * @returns {Promise<{added: boolean, repaired: boolean, alreadyPresent: boolean}>}
 */
export async function ensureWaoWorktreeExclude(sourceCwd, opts = {}) {
  const {
    gitExec,
    writeExclude = defaultWriteExclude,
    readExclude = defaultReadExclude,
  } = opts;
  const git = gitExec ?? defaultGitExec;
  const commonDir = resolveCommonGitDir(sourceCwd, git);
  const excludeFile = join(commonDir, "info", "exclude");

  const release = await acquireExcludeLock({ commonGitDir: commonDir, excludeFile });
  try {
    // Snapshot the LOCKED-TIME state (rollback target for exclude-internal failures).
    const snapExists = existsSync(excludeFile);
    const snapBytes = snapExists ? readFileSync(excludeFile) : null;
    const currentContent = snapExists ? snapBytes.toString("utf8") : "";

    const wasPresent = countExactRule(currentContent) >= 1;
    const prepared = prepareExcludedContent(currentContent);

    if (prepared.mutated) {
      try {
        writeExclude(excludeFile, prepared.content);
      } catch (writeErr) {
        const restoreErr = tryRestore(excludeFile, snapExists, snapBytes, writeExclude);
        if (restoreErr) {
          throw new Error(
            `exclude write failure: ${writeErr.message} — AND restore failed: ${restoreErr.message} (manual cleanup required)`,
          );
        }
        throw new Error(`exclude write failure: ${writeErr.message}`);
      }
      let verifyContent;
      try {
        verifyContent = readExclude(excludeFile);
      } catch (readErr) {
        const restoreErr = tryRestore(excludeFile, snapExists, snapBytes, writeExclude);
        if (restoreErr) {
          throw new Error(
            `exclude read-back failure: ${readErr.message} — AND restore failed: ${restoreErr.message} (manual cleanup required)`,
          );
        }
        throw new Error(`exclude read-back failure: ${readErr.message}`);
      }
      if (verifyContent === null || countExactRule(verifyContent) !== 1) {
        const restoreErr = tryRestore(excludeFile, snapExists, snapBytes, writeExclude);
        if (restoreErr) {
          throw new Error(
            `exclude verify failed: rule not exactly one — AND restore failed: ${restoreErr.message} (manual cleanup required)`,
          );
        }
        throw new Error("exclude verify failed: rule not present exactly once after write");
      }
    }

    return {
      added: !wasPresent && prepared.mutated,
      repaired: wasPresent && prepared.mutated,
      alreadyPresent: wasPresent && !prepared.mutated,
    };
  } finally {
    await release();
  }
}
