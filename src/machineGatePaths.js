// src/machineGatePaths.js
//
// R23-F/A (TD-130): machine-level SSOT for the paths WAO's suite-gate machinery
// writes OUTSIDE every repo checkout — the advisory canonical-suite inflight
// marker today, the verification lease in Round B.
//
// Problem this closes: the inflight marker lived at os.tmpdir()/
// "wao-canonical-test.inflight". os.tmpdir() resolves through TMP/TEMP/TMPDIR,
// and the delivery harness injects a FRESH per-attempt temp dir into exactly
// those variables of every verification subprocess (src/deliveryVerification.js
// prepareAttemptEnv — 原 _prepareAttemptEnv，TD-240 导出). Two channels that both derived "the" marker path from
// os.tmpdir() therefore resolved two different files and could never see each
// other — the advisory WARNING was structurally blind precisely in the harness
// context it exists for. These paths must instead derive from machine-global
// state that no attempt injects: %LOCALAPPDATA%\wao on Windows, with
// ~/.wao-machine as the fallback when LOCALAPPDATA is unset (and as the
// convention on non-Windows hosts). Nothing in this module ever reads
// TMP/TEMP/TMPDIR — that env immunity is its reason to exist.
//
// Shape: top-level named functions, zero relative out-edges (node:path /
// node:os / node:fs only). Env is read at CALL time (nothing cached at import)
// so overrides are observed live.
//
// PURITY (第 255 批续修): the GATE's default path resolution is PURE —
// `waoMachineStateDir()` / `verificationLeasePath()` / `gateLogPath()` never
// create a directory or file. Reading the gate (`runs gate`, the Owner
// dashboard, `runs wait`) must not leave machine state behind. Directory
// creation belongs to the writers only: the lease claim's ensureParentDir
// (src/verificationGate.js defaultLeaseFs) and the log-write path (the gate's
// default sink). Creation there is best-effort: an unwritable machine-state
// dir must not add a new failure surface — callers already degrade gently
// under the marker's advisory discipline (never block, never fail the suite).
//
// One documented exception: the advisory INFLIGHT MARKER path keeps its
// original "resolve means prepare" behavior (`inflightMarkerPath()` ensures
// the dir). Its claim lives in scripts/canonical-test.mjs, which creates the
// marker with a bare `writeFileSync`; that module is outside this batch's
// change surface, and the marker is not on the gate's read path.

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Marker filename under the machine state dir. Single-sourced here;
 * scripts/canonical-test.mjs re-exports this constant so its pinned public
 * surface stays byte-stable.
 */
export const INFLIGHT_MARKER_FILENAME = "wao-canonical-test.inflight";

/**
 * Verification-lease filename under the same dir. Defined this round so the
 * directory contract is complete; its consumer (the Round B gate) lands later.
 */
export const VERIFICATION_LEASE_FILENAME = "verification.lease";

/**
 * Waiter-marker filename prefix (第 255 批续修 2). While a verification really
 * waits for the machine lease, the gate drops one small marker per waiting run
 * (`{schemaVersion, runId, startedAt, heartbeatAt}`) next to the lease; readers
 * treat a fresh marker as the evidence that THIS run is waiting. Not a lock:
 * readers never trust it alone (the lease + liveness judgment come first).
 */
export const VERIFICATION_WAITER_FILENAME_PREFIX = "verification-waiter-";

// Conservative runId allowlist — same family as delivery.js isValidRunId (the
// SSOT). Duplicated on purpose: this module has zero relative out-edges (it is
// imported by scripts/canonical-test.mjs, which must stay light).
const WAITER_RUN_ID_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Waiter-marker file name for one run, or null when the runId is not a shape
 * this module is willing to put in a path (`[A-Za-z0-9_-]+`, no leading dot or
 * dash). PURE.
 *
 * @param {unknown} runId
 * @returns {string|null}
 */
export function verificationWaiterFileName(runId) {
  if (typeof runId !== "string" || runId.length === 0) return null;
  if (!WAITER_RUN_ID_RE.test(runId) || /^[.-]/.test(runId)) return null;
  return `${VERIFICATION_WAITER_FILENAME_PREFIX}${runId}.json`;
}

/**
 * Full path of a run's waiter marker under the machine state dir (PURE; null
 * for an unusable runId). The WRITE side lives in src/verificationGate.js and
 * puts the marker next to its lease file (same directory in production).
 *
 * @param {unknown} runId
 * @returns {string|null}
 */
export function verificationWaiterMarkerPath(runId) {
  const name = verificationWaiterFileName(runId);
  return name === null ? null : join(waoMachineStateDir(), name);
}

/**
 * Machine-global WAO state directory (PURE — never creates it): win32 →
 * join(env.LOCALAPPDATA, "wao") with join(homedir(), ".wao-machine") as the
 * LOCALAPPDATA-missing fallback; elsewhere → join(homedir(), ".wao-machine").
 * This module never derives it from TMP/TEMP/TMPDIR; a caller that wants a
 * different Windows base when LOCALAPPDATA is missing passes windowsFallback.
 *
 * @param {{platform?: string, env?: Record<string,string|undefined>, windowsFallback?: string}} [opts]
 * @returns {string} absolute directory path (not necessarily existing)
 */
export function waoMachineStateDir({ platform = process.platform, env = process.env, windowsFallback } = {}) {
  const base = env.LOCALAPPDATA || windowsFallback;
  return platform === "win32" && base ? join(base, "wao") : join(homedir(), ".wao-machine");
}

/**
 * Full path of the advisory canonical-suite inflight marker — machine-global,
 * outside every repo checkout (a repo-local marker would be entangled with
 * runs-guard / gitignore state; see the R22 W1 note in canonical-test.mjs).
 * Resolving it also prepares the machine state dir (BEST-EFFORT): the marker's
 * claim in scripts/canonical-test.mjs writes the file without creating the
 * dir, and that module is outside this batch's change surface. This resolver
 * is not on the gate's read path — the gate's own paths stay pure.
 *
 * @returns {string} absolute marker file path
 */
export function inflightMarkerPath() {
  const dir = waoMachineStateDir();
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // Advisory discipline (see header): degrade downstream, never throw here.
  }
  return join(dir, INFLIGHT_MARKER_FILENAME);
}

/**
 * Full path of the Round B verification lease (same machine-state base).
 * PURE (第 255 批续修): reading the gate must not create anything; the lease
 * CLAIM prepares the parent dir in src/verificationGate.js (defaultLeaseFs).
 *
 * @returns {string} absolute lease file path
 */
export function verificationLeasePath() {
  return join(waoMachineStateDir(), VERIFICATION_LEASE_FILENAME);
}
