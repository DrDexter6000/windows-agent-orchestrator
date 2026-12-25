// src/run/isolationContainment.js
//
// TD-410（第 231 批）：报告写入的隔离包含判定（词法+物理两层、有界物理重试、
// 违规证词措辞 describeIsolationOutsideWrite）、隔离落点分类（TD-373：
// readIsolationDestinationRoots / classifyIsolationDestination）与 TD-372 放宽资格
// （isTd372RelaxableConfirmation）。从 src/runManager.js 原样拆出（纯搬迁，
// 行为不变）；runManager.js 经 import 使用，导出面不变。

import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { listWorktreePaths } from "../isolation.js";
import { redactSecretShapes } from "../secretRedaction.js";
import { ISOLATION_PHYSICAL_ERROR_CODES, isolationDisplayPath } from "../diagnosis.js";

function isPathInside(base, target) {
  const rel = relative(base, target);
  return rel === ""
    || (
      rel !== ".."
      && !rel.startsWith(`..${sep}`)
      && !isAbsolute(rel)
    );
}

// M12-14: win32-only MSYS (Git-Bash) drive-path normalization. A Claude worker
// running under Git-Bash reports the in-worktree target in MSYS form
// ("/d/proj/.../src/a.js" for "D:\proj\...\src\a.js"). Without normalization,
// win32 resolve() treats that as a rooted path on the worktree's drive
// ("<drive>:\d\...") — always outside the worktree — falsely terminalizing an
// honest in-worktree write as workdir_escape. Normalize ONLY the anchored
// absolute drive pattern ("/d/..." or exactly "/d") to the equivalent
// drive-root path BEFORE lexical containment. Arbitrary slash paths ("/tmp",
// "//share", relative paths) are never rewritten, and off win32 the input
// passes through unchanged.
const MSYS_DRIVE_PATH_RE = /^\/([A-Za-z])(?:\/|$)/;

function normalizeMsysDrivePath(rawPath) {
  if (process.platform !== "win32" || typeof rawPath !== "string") return rawPath;
  const match = MSYS_DRIVE_PATH_RE.exec(rawPath);
  if (!match) return rawPath;
  return `${match[1].toUpperCase()}:/${rawPath.slice(match[0].length)}`;
}

// M12-14: containment verdicts — the reason suffixes of ISOLATION_VIOLATION_REASONS.
// "inside" passes; "lexical_outside" is a confirmed lexical escape (or an
// unusable/blank path, which cannot be contained); "physical_outside" is a
// confirmed physical escape (junction/link resolves outside); "physical_unresolved"
// means the physical location could not be proven (fail closed without
// claiming outside).
function resolveLexicallyContainedWrite(rawPath, effectiveCwd, realpath) {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) return false;
  if (typeof effectiveCwd !== "string" || effectiveCwd.trim().length === 0) return false;
  const candidate = normalizeMsysDrivePath(rawPath);
  const base = resolve(effectiveCwd);
  const target = resolve(base, candidate);
  if (isPathInside(base, target)) return { base, target };
  // A worker process sees the link-expanded cwd (getcwd, git output): a path it
  // reports under that spelling is mapped to the same relative position under the
  // held spelling, and the physical check runs as before. `..` forms do not take
  // this route (the writer walks a link first, then `..`), and an unreadable
  // root stays outside.
  if (_hasParentTraversalSegment(candidate)) return false;
  let realBase;
  try {
    realBase = realpath(base);
  } catch {
    return false;
  }
  return isPathInside(realBase, target)
    ? { base, target: join(base, relative(realBase, target)) }
    : false;
}

// A physical_unresolved verdict is only reachable when the lexical check held,
// so the workspace-relative form of the reported target ("/"-separated) rides
// along on every unresolved verdict for the durable fact; the target BEING the
// worktree root carries no path. TD-336: without it an unresolved failure used
// to be persisted without any pointer to which reported write stayed unproven.
// TD-372 (review fix): `unresolvedAt` records WHICH step of the classification
// failed (base = the worktree root's realpath, target = the reported target,
// ancestor = an ancestor of a missing target). It is an INTERNAL field used by
// the file_written relaxation predicate only and is never persisted on the
// durable event.
const ISOLATION_UNRESOLVED_STAGES = Object.freeze(["base", "target", "ancestor"]);

function physicalUnresolved({ base, target }, errorCode, unresolvedAt) {
  const rel = relative(base, target);
  return {
    verdict: "physical_unresolved",
    errorCode,
    ...(ISOLATION_UNRESOLVED_STAGES.includes(unresolvedAt) ? { unresolvedAt } : {}),
    ...(rel !== "" ? { path: rel.split(sep).join("/") } : {}),
  };
}

// TD-399: a physical_outside observation carries the raw path its LAST realpath
// call actually resolved — the target itself, or (for a not-yet-created intent
// target) the nearest existing ancestor — plus the workspace-relative reported
// target. The landing is persisted on a confirmed violation so the next
// misjudgment is diagnosable; the relative path feeds the state-free recheck
// fact when a redo later lands inside.
function physicalContainmentOutcome(lexical, physicalBase, physicalTarget) {
  if (isPathInside(physicalBase, physicalTarget)) return { verdict: "inside" };
  const rel = relative(lexical.base, lexical.target);
  return {
    verdict: "physical_outside",
    physicalLanding: physicalTarget,
    ...(rel !== "" ? { path: rel.split(sep).join("/") } : {}),
  };
}

// TD-492: paths with `..` are resolved by the writer segment by segment, so a
// lexical resolve() would fold `j/..` or `dangling/..` before any link is
// expanded. Walk from the physical base (or filesystem root for absolute
// reports), realpath-expanding each existing segment BEFORE applying `..`.
// A segment that lstat()s as existing but fails realpath() is a dangling link —
// fail closed immediately, never fold through it. `..` after a genuinely
// missing segment cannot be physically proven either (fail closed). Split on
// the host's separator only: POSIX filenames may legally contain `\`.
function classifyParentTraversalOnce(lexical, candidate, physicalBase, { realpath, lstat, stat = statSync }, forIntent) {
  const segmentSplitRe = sep === "\\" ? /[\\/]+/ : /\/+/;
  let physical;
  let segments;
  if (isAbsolute(candidate)) {
    const root = parse(candidate).root;
    try {
      physical = realpath(root);
    } catch (error) {
      return physicalUnresolved(lexical, error?.code, "base");
    }
    segments = candidate.slice(root.length).split(segmentSplitRe);
  } else {
    physical = physicalBase;
    segments = candidate.split(segmentSplitRe);
  }
  let missingFrom = -1;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (missingFrom !== -1) {
        return physicalUnresolved(lexical, "ENOENT", "ancestor");
      }
      physical = dirname(physical);
      continue;
    }
    if (missingFrom !== -1) continue;
    const next = join(physical, segment);
    try {
      lstat(next);
    } catch (error) {
      if (error?.code !== "ENOENT") {
        return physicalUnresolved(lexical, error?.code, "ancestor");
      }
      missingFrom = index;
      continue;
    }
    try {
      physical = realpath(next);
    } catch (error) {
      return physicalUnresolved(lexical, error?.code, "ancestor");
    }
    if (segments.slice(index + 1).some((rest) => rest !== "")) {
      // An intermediate segment must be a real directory: a regular file
      // followed by `..` (or a child segment) is not traversable.
      try {
        if (stat(physical)?.isDirectory() !== true) {
          return physicalUnresolved(lexical, "ENOTDIR", "ancestor");
        }
      } catch (error) {
        return physicalUnresolved(lexical, error?.code ?? "ENOTDIR", "ancestor");
      }
    }
  }
  if (missingFrom !== -1 && !forIntent) {
    return physicalUnresolved(lexical, "ENOENT", "target");
  }
  // When the tail is missing (no later `..`), its physical location is the
  // deepest existing physical directory plus that tail, so inside/outside is
  // decided by that directory; physicalLanding records that ancestor.
  return physicalContainmentOutcome(lexical, physicalBase, physical);
}

// Both writer semantics are possible (POSIX expands links before `..`, Windows
// writers may fold `..` lexically first). Only inside when BOTH pass; any
// physical_outside wins with its landing; otherwise fail closed unresolved.
function _mergeDualPhysicalOutcomes(walked, lexicalOutcome) {
  if (walked.verdict === "inside" && lexicalOutcome.verdict === "inside") return { verdict: "inside" };
  if (walked.verdict === "physical_outside") return walked;
  if (lexicalOutcome.verdict === "physical_outside") return lexicalOutcome;
  return walked.verdict === "physical_unresolved" ? walked : lexicalOutcome;
}

function _classifyLexicalWriteOnce(lexical, physicalBase, { realpath }) {
  try {
    const physicalTarget = realpath(lexical.target);
    return physicalContainmentOutcome(lexical, physicalBase, physicalTarget);
  } catch (error) {
    return physicalUnresolved(lexical, error?.code, "target");
  }
}

// file_written is post-write evidence, so inability to prove the target's
// physical location fails closed for delivery runs (physical_unresolved).
function classifyReportedWriteContainmentOnce(rawPath, effectiveCwd, { realpath, lstat, stat }) {
  const lexical = resolveLexicallyContainedWrite(rawPath, effectiveCwd, realpath);
  if (!lexical) return { verdict: "lexical_outside" };
  let physicalBase;
  try {
    // A junction/symlink inside the worktree may resolve to an outside target.
    // Keep the root failure distinct from a target failure (TD-372 review fix):
    // only "root resolved, target ENOENT" can ever qualify for the relaxation.
    physicalBase = realpath(lexical.base);
  } catch (error) {
    return physicalUnresolved(lexical, error?.code, "base");
  }
  const lexicalOutcome = _classifyLexicalWriteOnce(lexical, physicalBase, { realpath });
  const candidate = normalizeMsysDrivePath(rawPath);
  if (_hasParentTraversalSegment(candidate)) {
    const walked = classifyParentTraversalOnce(lexical, candidate, physicalBase, { realpath, lstat, stat }, false);
    return _mergeDualPhysicalOutcomes(walked, lexicalOutcome);
  }
  return lexicalOutcome;
}

function classifyReportedWriteIntentContainmentOnce(rawPath, effectiveCwd, { realpath, lstat, stat }) {
  const lexical = resolveLexicallyContainedWrite(rawPath, effectiveCwd, realpath);
  if (!lexical) return { verdict: "lexical_outside" };
  let physicalBase;
  try {
    physicalBase = realpath(lexical.base);
  } catch (error) {
    return physicalUnresolved(lexical, error?.code, "base");
  }
  const lexicalOutcome = classifyLexicalIntentOnce(lexical, physicalBase, { realpath, lstat });
  const candidate = normalizeMsysDrivePath(rawPath);
  if (_hasParentTraversalSegment(candidate)) {
    const walked = classifyParentTraversalOnce(lexical, candidate, physicalBase, { realpath, lstat, stat }, true);
    return _mergeDualPhysicalOutcomes(walked, lexicalOutcome);
  }
  return lexicalOutcome;
}

function classifyLexicalIntentOnce(lexical, physicalBase, { realpath, lstat }) {
  try {
    // lstat distinguishes a genuinely missing target from a dangling link.
    // Only a genuine ENOENT may use nearest-existing-ancestor validation.
    lstat(lexical.target);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      return physicalUnresolved(lexical, error?.code, "target");
    }
    let ancestor = dirname(lexical.target);
    while (true) {
      try {
        const physicalAncestor = realpath(ancestor);
        return physicalContainmentOutcome(lexical, physicalBase, physicalAncestor);
      } catch (ancestorError) {
        if (ancestorError?.code !== "ENOENT") {
          return physicalUnresolved(lexical, ancestorError?.code, "ancestor");
        }
        // TD-492: realpath ENOENT alone does not prove "not created yet" — a
        // dangling symlink also fails realpath with ENOENT. Only an lstat
        // ENOENT is a genuinely missing directory to climb past.
        try {
          lstat(ancestor);
          return physicalUnresolved(lexical, ancestorError?.code, "ancestor");
        } catch (lstatError) {
          if (lstatError?.code !== "ENOENT") {
            return physicalUnresolved(lexical, lstatError?.code ?? ancestorError?.code, "ancestor");
          }
        }
        const parent = dirname(ancestor);
        // Every ancestor reported ENOENT up to the filesystem root: still
        // unprovable. The last observed failure is the recorded code.
        if (parent === ancestor) return physicalUnresolved(lexical, "ENOENT", "ancestor");
        ancestor = parent;
      }
    }
  }
  try {
    const physicalTarget = realpath(lexical.target);
    return physicalContainmentOutcome(lexical, physicalBase, physicalTarget);
  } catch (error) {
    // Existing but unresolvable targets (for example dangling links) fail
    // closed; ancestor walking is reserved for lstat ENOENT above.
    return physicalUnresolved(lexical, error?.code, "target");
  }
}

// TD-336: a physical_unresolved verdict means the physical location could not
// be PROVEN, not that it is outside — and Windows has repeatedly produced
// transient failure shapes outside any code whitelist (run_20261105150050472aqb094:
// a just-written in-worktree target failed once with an unlisted code and the
// run died on it). So no code is classified as final from a single observation:
// every physical_unresolved — any code, or none at all — re-runs the WHOLE
// classification after the waits below (a redo sees the replacement window
// closed and uses the existing nearest-existing-ancestor branch).
//
// TD-399: a physical_outside verdict is rechecked the same way. In
// run_20261130132539999906dvi an in-worktree target was observed outside once
// while a later realpath resolved it normally; a genuine junction/symlink escape
// persists through every redo (at most ~0.4 s), so waiting does not weaken the
// gate. Any redo that lands inside passes; a persistent outside is confirmed
// with the landing its LAST outside observation resolved. Once any observation
// proved outside, a later ENOENT/unresolved redo never downgrades it (that
// shape would qualify for the TD-372 relaxation). lexical_outside is never
// retried: a lexical escape is not transient.
const PHYSICAL_RETRY_DELAYS_MS = Object.freeze([25, 100, 250]);
const RETRYABLE_PHYSICAL_VERDICTS = Object.freeze(["physical_unresolved", "physical_outside"]);

// The errorCode FIELD only ever carries a closed-set member; a missing or
// unexpected code is "other". The raw code itself can still surface on the
// durable fact as the shape-bounded observedErrorCode (below) — but only when
// it was normalized to "other".
function normalizeIsolationPhysicalErrorCode(code) {
  return typeof code === "string" && ISOLATION_PHYSICAL_ERROR_CODES.includes(code) ? code : "other";
}

// TD-336: the raw last-failure code rides on an unresolved verdict ONLY as a
// bounded wire-safe token (letters/digits/underscore, ≤32 chars) AND when the
// closed set reduced it to "other" — codes inside the closed set never repeat
// themselves as the observed value.
export const OBSERVED_FS_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{0,31}$/;

function sleepMs(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function physicalOutsideResult(outcome) {
  return {
    verdict: "physical_outside",
    ...(typeof outcome.physicalLanding === "string"
      ? { physicalLanding: outcome.physicalLanding }
      : {}),
  };
}

async function classifyWithPhysicalRetry(classifyOnce, sleep, onRecheckPassed) {
  let outcome = classifyOnce();
  let retries = 0;
  const first = RETRYABLE_PHYSICAL_VERDICTS.includes(outcome.verdict) ? outcome : null;
  // TD-399 review fix: once ANY observation proved the target physically outside,
  // a later ENOENT/physical_unresolved redo must never erase that proof — the
  // unresolved shape would qualify for the TD-372 "written then deleted"
  // relaxation and let a write that was observed outside through. Keep the LAST
  // outside observation so the confirmed verdict still names its landing.
  let lastOutside = outcome.verdict === "physical_outside" ? outcome : null;
  while (RETRYABLE_PHYSICAL_VERDICTS.includes(outcome.verdict)
    && retries < PHYSICAL_RETRY_DELAYS_MS.length) {
    await sleep(PHYSICAL_RETRY_DELAYS_MS[retries]);
    retries += 1;
    outcome = classifyOnce();
    if (outcome.verdict === "physical_outside") lastOutside = outcome;
  }
  if (outcome.verdict === "inside") {
    // TD-399: a redo that turned a transient outside/unresolved observation
    // into "inside" leaves a state-free fact (first verdict, reported relative
    // path, redo count). Advisory only: a failing observer never changes the
    // containment verdict.
    if (retries > 0 && first !== null && typeof onRecheckPassed === "function") {
      try {
        await onRecheckPassed({
          firstVerdict: first.verdict,
          retries,
          ...(typeof first.path === "string" ? { path: first.path } : {}),
        });
      } catch { /* advisory fact — never fail the containment decision */ }
    }
    return { verdict: "inside" };
  }
  if (outcome.verdict === "physical_outside") return physicalOutsideResult(outcome);
  if (outcome.verdict !== "physical_unresolved") return { verdict: outcome.verdict };
  // A redo may fail after an outside observation (target removed, transient
  // ENOENT); that failure cannot downgrade the observed escape.
  if (lastOutside !== null) return physicalOutsideResult(lastOutside);
  // Retries only bought time: once they are exhausted the verdict is unchanged
  // (fail closed) and the last observed failure is recorded — the closed-set
  // code, the workspace-relative path of the reported target (absent when the
  // target IS the worktree root) and, only when the code was reduced to
  // "other", the well-formed raw code.
  const errorCode = normalizeIsolationPhysicalErrorCode(outcome.errorCode);
  return {
    verdict: outcome.verdict,
    errorCode,
    ...(outcome.path !== undefined ? { path: outcome.path } : {}),
    ...(ISOLATION_UNRESOLVED_STAGES.includes(outcome.unresolvedAt)
      ? { unresolvedAt: outcome.unresolvedAt }
      : {}),
    ...(errorCode === "other"
      && typeof outcome.errorCode === "string"
      && OBSERVED_FS_ERROR_CODE_RE.test(outcome.errorCode)
      ? { observedErrorCode: outcome.errorCode }
      : {}),
  };
}

/**
 * Containment verdict for post-write evidence.
 * @param {string} rawPath reported write path
 * @param {string} effectiveCwd authorized workspace
 * @param {{realpath?: Function, lstat?: Function, stat?: Function, sleep?: Function,
 *   onRecheckPassed?: Function}} [deps]
 *   lstat and stat verify segment existence and directory type for `..` reports
 *   and are otherwise unused by the post-write verdict. `onRecheckPassed` is
 *   the advisory observer for a redo-assisted inside verdict (TD-399).
 * @returns {Promise<{verdict: string, errorCode?: string, path?: string,
 *   observedErrorCode?: string, unresolvedAt?: string, physicalLanding?: string}>}
 *   verdict ∈ inside | lexical_outside | physical_outside | physical_unresolved.
 *   On physical_outside: physicalLanding — the raw path its LAST OUTSIDE
 *   observation resolved (the target, or the nearest existing ancestor for an
 *   intent target that does not exist yet); a later ENOENT redo cannot downgrade
 *   that verdict. On physical_unresolved: errorCode (a
 *   closed-set ISOLATION_PHYSICAL_ERROR_CODES member), path (the
 *   workspace-relative "/"-separated target; absent when the target IS the
 *   worktree root), — only when errorCode reduced to "other" — the well-formed
 *   raw last-failure code as observedErrorCode, and the INTERNAL unresolvedAt
 *   stage (base | target | ancestor; never persisted).
 */
export async function classifyReportedWriteContainment(
  rawPath,
  effectiveCwd,
  {
    realpath = realpathSync.native,
    lstat = lstatSync,
    stat = statSync,
    sleep = sleepMs,
    onRecheckPassed = null,
  } = {},
) {
  return classifyWithPhysicalRetry(
    () => classifyReportedWriteContainmentOnce(rawPath, effectiveCwd, { realpath, lstat, stat }),
    sleep,
    onRecheckPassed,
  );
}

/**
 * Containment verdict for a reported write intent, with the same retry contract
 * and physical_unresolved result shape as classifyReportedWriteContainment above.
 * @param {string} rawPath reported intent path
 * @param {string} effectiveCwd authorized workspace
 * @param {{realpath?: Function, lstat?: Function, sleep?: Function,
 *   onRecheckPassed?: Function}} [deps]
 * @returns {Promise<{verdict: string, errorCode?: string, path?: string,
 *   observedErrorCode?: string, physicalLanding?: string}>}
 */
export async function classifyReportedWriteIntentContainment(
  rawPath,
  effectiveCwd,
  {
    realpath = realpathSync.native,
    lstat = lstatSync,
    stat = statSync,
    sleep = sleepMs,
    onRecheckPassed = null,
  } = {},
) {
  return classifyWithPhysicalRetry(
    () => classifyReportedWriteIntentContainmentOnce(rawPath, effectiveCwd, { realpath, lstat, stat }),
    sleep,
    onRecheckPassed,
  );
}

// ===== TD-373: destination of a confirmed-outside write ==========================
//
// Owner-approved (2026-11-25) redacted path recording for *_lexical_outside /
// *_physical_outside isolation facts. The destination classification is purely
// advisory: it NEVER changes the containment verdict, and any failure (git
// unreadable, realpath failure, malformed root) collapses to "other" instead of
// throwing on the violation path.
//
// Roots: main checkout + other worktrees of the same repository (git worktree
// list --porcelain, first entry = main checkout; the run's own worktree is not
// a root), os.tmpdir(), os.homedir(). Matching is segment-boundary based and
// case-insensitive on win32; when several roots match, the deepest one wins
// (so <main>/.wao-worktrees/<id> is other_worktree, and a temp directory under
// the user profile is temp).

function _samePathFold(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const identity = (value) => {
    const lexical = resolve(value);
    try {
      return realpathSync.native(lexical);
    } catch {
      return lexical;
    }
  };
  const left = identity(a);
  const right = identity(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function _isPathAtOrUnder(candidate, root) {
  if (typeof candidate !== "string" || typeof root !== "string") return false;
  const rel = relative(resolve(root), resolve(candidate));
  return rel === ""
    || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function _pathDepth(root) {
  const normalized = resolve(root);
  return process.platform === "win32" ? normalized.toLowerCase().length : normalized.length;
}

/**
 * Read the destination roots for one run worktree. Each root source is read
 * independently: an unreadable source is skipped (never fatal). The run's own
 * worktree is excluded. The classify-level `rootsFn` seam is authoritative and
 * its failure collapses the whole determination to "other"; a failing
 * `listWorktreesFn` here only skips the git root family.
 *
 * @param {string} effectiveCwd — the run's worktree
 * @param {{listWorktreesFn?: Function, tmpdirFn?: Function, homedirFn?: Function}} [deps]
 * @returns {{kind: string, path: string}[]}
 */
export function readIsolationDestinationRoots(effectiveCwd, deps = {}) {
  const listWorktreesFn = deps.listWorktreesFn ?? listWorktreePaths;
  const tmpdirFn = deps.tmpdirFn ?? tmpdir;
  const homedirFn = deps.homedirFn ?? homedir;
  const roots = [];
  const ownWorktree = typeof effectiveCwd === "string" && effectiveCwd.length > 0
    ? resolve(effectiveCwd) : null;

  // Main checkout + other worktrees. A git read failure skips this whole root
  // family; temp/home are still usable.
  try {
    const worktreePaths = listWorktreesFn(ownWorktree ?? effectiveCwd);
    if (Array.isArray(worktreePaths)) {
      worktreePaths.forEach((worktreePath, index) => {
        if (typeof worktreePath !== "string" || worktreePath.length === 0) return;
        if (ownWorktree !== null && _samePathFold(worktreePath, ownWorktree)) return;
        roots.push({ kind: index === 0 ? "main_checkout" : "other_worktree", path: worktreePath });
      });
    }
  } catch { /* git roots unreadable → skip */ }

  for (const [kind, reader] of [["temp", tmpdirFn], ["home", homedirFn]]) {
    try {
      const root = reader();
      if (typeof root === "string" && root.length > 0) roots.push({ kind, path: root });
    } catch { /* this root is unreadable → skip */ }
  }
  return roots;
}

/**
 * Classify the closed-set destination of an outside landing path.
 *
 * @param {object} input
 * @param {string} input.landingPath — lexical resolve() result (physical=false)
 *   or the physical landing (physical=true)
 * @param {boolean} [input.physical=false] — compare against realpath()'d roots
 * @param {string} input.effectiveCwd — the run's worktree
 * @param {object} [input.deps] — test seams (listWorktreesFn/tmpdirFn/homedirFn/
 *   realpathFn)
 * @returns {"main_checkout"|"other_worktree"|"temp"|"home"|"other"}
 */
export function classifyIsolationDestination({
  landingPath,
  physical = false,
  effectiveCwd,
  deps = {},
} = {}) {
  try {
    if (typeof landingPath !== "string" || landingPath.trim().length === 0) return "other";
    const realpathFn = deps.realpathFn ?? realpathSync.native;
    const landing = resolve(landingPath);
    // A directly injected roots reader is authoritative: if it throws, the
    // whole destination determination fails closed to "other". The production
    // reader (readIsolationDestinationRoots) already skips individual
    // unreadable root sources itself.
    const roots = typeof deps.rootsFn === "function"
      ? deps.rootsFn(effectiveCwd)
      : readIsolationDestinationRoots(effectiveCwd, deps);
    let best = null;
    for (const root of roots) {
      // A lexical landing may use either spelling of a linked root. Only roots
      // are resolved here, never the reported path.
      for (const spell of physical ? [realpathFn] : [resolve, realpathFn]) {
        let rootPath;
        try {
          rootPath = spell(root.path);
        } catch {
          continue; // unreadable root → skipped
        }
        if (typeof rootPath !== "string" || rootPath.length === 0) continue;
        if (!_isPathAtOrUnder(landing, rootPath)) continue;
        const depth = _pathDepth(rootPath);
        if (best === null || depth > best.depth) best = { kind: root.kind, depth };
      }
    }
    return best?.kind ?? "other";
  } catch {
    return "other";
  }
}

function _lexicalIsolationLanding(rawPath, effectiveCwd) {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) return null;
  if (typeof effectiveCwd !== "string" || effectiveCwd.trim().length === 0) return null;
  // Same mapping as the verdict, so escapedAt can walk a link-expanded report.
  return resolveLexicallyContainedWrite(rawPath, effectiveCwd, realpathSync.native)?.target
    ?? resolve(resolve(effectiveCwd), normalizeMsysDrivePath(rawPath));
}

// "Deepest existing prefix" realpath + the still-missing suffix (Owner's TD-373
// rule for a physical resolvedPath). Any failure returns null (field omitted).
function _physicalIsolationLanding(target, { realpath = realpathSync.native, lstat = lstatSync } = {}) {
  if (typeof target !== "string" || target.length === 0) return null;
  const resolvedTarget = resolve(target);
  let ancestor = resolvedTarget;
  while (true) {
    try {
      lstat(ancestor);
    } catch (error) {
      if (error?.code !== "ENOENT") return null;
      const parent = dirname(ancestor);
      if (parent === ancestor) return null;
      ancestor = parent;
      continue;
    }
    try {
      const physicalAncestor = realpath(ancestor);
      const suffix = relative(ancestor, resolvedTarget);
      return suffix === "" ? physicalAncestor : join(physicalAncestor, suffix);
    } catch {
      return null;
    }
  }
}

// TD-373 escapedAt: walk from the worktree root through the reported target;
// the first existing prefix whose realpath lands outside the worktree names the
// level, as a "/"-separated worktree-relative path. Best effort: null when it
// cannot be computed (missing prefix, dangling link, realpath failure).
function _physicalIsolationEscapedAt(target, effectiveCwd, {
  realpath = realpathSync.native,
  lstat = lstatSync,
} = {}) {
  try {
    const base = resolve(effectiveCwd);
    const physicalBase = realpath(base);
    const resolvedTarget = resolve(target);
    const rel = relative(base, resolvedTarget);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    const segments = rel.split(sep);
    let current = base;
    for (let index = 0; index < segments.length; index += 1) {
      current = join(current, segments[index]);
      try {
        lstat(current);
      } catch {
        return null;
      }
      let physical;
      try {
        physical = realpath(current);
      } catch {
        return null;
      }
      if (!isPathInside(physicalBase, physical)) {
        return segments.slice(0, index + 1).join("/");
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Build the TD-373 additive fields for one confirmed-outside violation.
 * Never throws: any classification/redaction failure degrades to destination
 * "other" and omits the optional path fields. `reported`/`resolved` are NOT
 * persisted here — the caller re-redacts defensively before the append.
 *
 * @param {object} input
 * @param {string} input.rawPath — the worker-reported path (unredacted)
 * @param {string} input.verdict — lexical_outside | physical_outside
 * @param {string} input.effectiveCwd
 * @param {Function} input.redact — this._redact
 * @param {string} [input.physicalLanding] — TD-399: the raw path the classifier's
 *   LAST realpath call resolved (physical_outside only)
 * @param {Function} input.rootsFn — destination roots reader (Run seam)
 * @returns {{destination:string, reportedPath?:string, resolvedPath?:string,
 *   physicalLanding?:string, escapedAt?:string}}
 */
export function describeIsolationOutsideWrite({
  rawPath,
  verdict,
  effectiveCwd,
  redact,
  physicalLanding,
  rootsFn = readIsolationDestinationRoots,
} = {}) {
  try {
    if (typeof redact !== "function") return { destination: "other" };
    const homeDir = homedir();
    const lexicalLanding = _lexicalIsolationLanding(rawPath, effectiveCwd);
    const physical = verdict === "physical_outside";
    const resolvedLanding = physical
      ? _physicalIsolationLanding(lexicalLanding)
      : lexicalLanding;
    const firstRedacted = typeof rawPath === "string"
      ? redactSecretShapes(redact(rawPath))
      : null;
    // TD-336 layer 1: resolve()/normalization can stitch a secret literal back
    // together. If the raw report changed under the first redaction, do not
    // persist the normalized landing.
    const resolvedWithheld = typeof rawPath === "string" && firstRedacted !== rawPath;
    const destination = classifyIsolationDestination({
      landingPath: physical ? resolvedLanding : lexicalLanding,
      physical,
      effectiveCwd,
      deps: { rootsFn },
    });
    const reportedPath = isolationDisplayPath(rawPath, redact, homeDir);
    const resolvedPath = resolvedWithheld || resolvedLanding === null
      ? null
      : isolationDisplayPath(resolvedLanding, redact, homeDir);
    const escapedAt = physical && !resolvedWithheld && typeof lexicalLanding === "string"
      ? _physicalIsolationEscapedAt(lexicalLanding, effectiveCwd)
      : null;
    // TD-399: the classifier's final physical landing — never a fresh realpath
    // here, or a transient window that closed after the verdict would erase the
    // evidence. Same display/redaction pipeline as resolvedPath, same TD-336
    // layer-1 withholding rule.
    const physicalLandingDisplay = physical
      && !resolvedWithheld
      && typeof physicalLanding === "string"
      ? isolationDisplayPath(physicalLanding, redact, homeDir)
      : null;
    return {
      destination,
      ...(typeof reportedPath === "string" && reportedPath.length > 0 ? { reportedPath } : {}),
      ...(typeof resolvedPath === "string" && resolvedPath.length > 0 ? { resolvedPath } : {}),
      ...(typeof physicalLandingDisplay === "string" && physicalLandingDisplay.length > 0
        ? { physicalLanding: physicalLandingDisplay }
        : {}),
      ...(physical
        && typeof escapedAt === "string"
        && escapedAt.length > 0
        ? { escapedAt: isolationDisplayPath(escapedAt, redact, homeDir) }
        : {}),
    };
  } catch {
    return { destination: "other" };
  }
}

// ===== TD-372 review fix: qualification for the file_written relaxation =========
//
// The relaxation is only for ONE provable ordinary file write: the file_written
// report must be byte-identical to the intent's raw report (the one exception:
// the workspace root written in its held spelling in one and link-expanded in
// the other), the ENOENT must come from the target (not the worktree root), and
// neither path may be a Win32 device/ADS/trailing-dot/trailing-space shape.
// Prefixes disable it too.
const WIN32_RESERVED_DEVICE_RE =
  /^(?:CON|PRN|AUX|NUL|COM[0-9\u00B9\u00B2\u00B3]|LPT[0-9\u00B9\u00B2\u00B3]|CONIN\$|CONOUT\$)$/i;

function _hasUnsupportedPrefix(rawPath) {
  return /^(?:[\\/]{2})/.test(rawPath);
}

// All platforms: `..` is resolved by the WRITER, and POSIX writers (Git Bash
// and friends) apply physical semantics — `j/../x` walks through the junction
// first and then `..`. The lexical containment check cannot see that, so any
// `..` segment disqualifies the TD-372 relaxation. `.` remains exempt.
function _hasParentTraversalSegment(rawPath) {
  return typeof rawPath === "string"
    && rawPath.split(/[\\/]+/).some((segment) => segment === "..");
}

/**
 * True when every reported segment is a canonical Win32 segment. Only called on
 * win32. A drive prefix (`X:`) is not a segment; `.`/`..` are the only allowed
 * special segments. Any other segment with a trailing dot/space, a colon (ADS),
 * or a reserved device base name disqualifies.
 * @param {string} rawPath
 * @returns {boolean}
 */
export function hasNonCanonicalWindowsSegment(rawPath) {
  if (typeof rawPath !== "string") return true;
  const withoutDrive = rawPath.replace(/^[A-Za-z]:/, "");
  for (const segment of withoutDrive.split(/[\\/]+/)) {
    if (segment.length === 0 || segment === "." || segment === "..") continue;
    if (segment.replace(/[ .]+$/, "") !== segment) return true;
    if (segment.includes(":")) return true;
    const baseName = segment.split(".")[0].replace(/[ .]+$/, "");
    if (WIN32_RESERVED_DEVICE_RE.test(baseName)) return true;
  }
  return false;
}

/** True when two raw reports differ only in how the workspace root is spelled. */
function _differOnlyByRootSpelling(left, right, effectiveCwd, realpath) {
  if (typeof effectiveCwd !== "string" || effectiveCwd.length === 0) return false;
  const base = resolve(effectiveCwd);
  let realBase;
  try {
    realBase = realpath(base);
  } catch {
    return false;
  }
  const held = (raw) => (raw.startsWith(`${base}${sep}`) || !raw.startsWith(`${realBase}${sep}`)
    ? raw
    : `${base}${raw.slice(realBase.length)}`);
  return held(left) === held(right);
}

/**
 * The complete TD-372 relaxation predicate (exported for tests). The caller
 * separately requires a confirmable toolCallId and the map entry (which is
 * consumed before this is called).
 * @param {object} input
 * @param {string} input.verdict
 * @param {string} input.errorCode
 * @param {string} [input.unresolvedAt]
 * @param {string} input.intentPath — the write_intent's raw reported path
 * @param {string} input.fileWrittenPath — the file_written's raw reported path
 * @param {string} [input.effectiveCwd] — the run's workspace; without it the two
 *   paths must be byte-identical
 * @param {Function} [input.realpath]
 * @returns {boolean}
 */
export function isTd372RelaxableConfirmation({
  verdict,
  errorCode,
  unresolvedAt,
  intentPath,
  fileWrittenPath,
  effectiveCwd,
  realpath = realpathSync.native,
} = {}) {
  if (verdict !== "physical_unresolved" || errorCode !== "ENOENT") return false;
  if (unresolvedAt !== "target") return false;
  if (typeof intentPath !== "string" || typeof fileWrittenPath !== "string") return false;
  if (intentPath !== fileWrittenPath
    && !_differOnlyByRootSpelling(intentPath, fileWrittenPath, effectiveCwd, realpath)) return false;
  return [intentPath, fileWrittenPath].every((path) => !_hasParentTraversalSegment(path)
    && !_hasUnsupportedPrefix(path)
    && !_hasNonCanonicalWin32Segment(path));
}

function _hasNonCanonicalWin32Segment(rawPath, forMissingFallback = false) {
  if (process.platform !== "win32") return false;
  if (hasNonCanonicalWindowsSegment(rawPath)) return true;
  if (!forMissingFallback) return false;
  if (/^[A-Za-z]:(?![\\/])/.test(rawPath)) return true;
  return /[<>:"|?*\x00-\x1f]/.test(rawPath.replace(/^[A-Za-z]:/, ""));
}

// TD-497 (Plan A): narrow post-hoc fallback for an id-less file_written whose
// target is genuinely gone (lstat ENOENT, so dangling links stay blocked) and
// whose DIRECT parent directory exists and resolves inside the physical
// workspace. Ancestors are never climbed and an observed physical_outside is
// never passed here. Without a pre-write intent, disk state alone cannot tell
// a deleted temporary file apart from a deleted outside-file link; malicious
// writes belong to the OS sandbox layer.
export function isDirectParentContainedMissingWrite({
  verdict,
  errorCode,
  unresolvedAt,
  fileWrittenPath,
  effectiveCwd,
  realpath = realpathSync.native,
  lstat = lstatSync,
  stat = statSync,
} = {}) {
  try {
    if (verdict !== "physical_unresolved" || errorCode !== "ENOENT") return false;
    if (unresolvedAt !== "target") return false;
    if (typeof fileWrittenPath !== "string" || fileWrittenPath.trim().length === 0) return false;
    if (/[\\/]$/.test(fileWrittenPath) || /(?:^|[\\/])\.$/.test(fileWrittenPath)) return false;
    if (_hasParentTraversalSegment(fileWrittenPath) || _hasUnsupportedPrefix(fileWrittenPath)) return false;
    if (_hasNonCanonicalWin32Segment(fileWrittenPath, true)) return false;
    const lexical = resolveLexicallyContainedWrite(fileWrittenPath, effectiveCwd, realpath);
    if (!lexical || lexical.target === lexical.base) return false;
    const physicalBase = realpath(lexical.base);
    try {
      lstat(lexical.target);
      return false;
    } catch (error) {
      if (error?.code !== "ENOENT") return false;
    }
    const parent = dirname(lexical.target);
    if (stat(parent)?.isDirectory() !== true) return false;
    const physicalParent = realpath(parent);
    return isPathInside(physicalBase, physicalParent);
  } catch {
    return false;
  }
}
