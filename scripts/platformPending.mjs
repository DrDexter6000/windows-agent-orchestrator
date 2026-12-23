// scripts/platformPending.mjs
//
// The platform-pending list (test/platform-pending.json): tests already red on
// linux / darwin, registered per test and failure signature. Pure logic only:
// scripts/canonical-test.mjs applies it, scripts/platform-pending.mjs maintains
// it. win32 has no entries, so nothing here can change a Windows verdict.
//
// Entry shapes (file is written as in test/manifest.json):
//   { platform, file, subtest, operator, signature }  one failing test
//   { platform, file, kind: "file", signature }       the file itself failed; signature
//       is node's failureType, or "no report", so a crash does not hide behind a
//       registered timeout. Never covers a test's own failure.
//   { platform, file, kind: "smoke" }                 a check of scripts/install-smoke.mjs;
//       file is its id. Added by hand: `generate` keeps them.

import { posix } from "node:path";

export const PLATFORM_PENDING_NAME = "platform-pending.json";
const PENDING_PLATFORMS = Object.freeze(["linux", "darwin"]);

const entryId = (e) => JSON.stringify([e.platform, e.file, e.kind ?? null, e.subtest ?? null, e.operator ?? null, e.signature ?? null]);

// ── Path normalization ───────────────────────────────────────────────────────
// Character sets, not RegExp: the failure classification surface is plain string
// comparison throughout.
const PATH_NAME_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-~";
const SEGMENT_END = " \t\r\n/\\'\"`:;,()[]{}<>|";

/**
 * The directories whose spelling differs between runs or machines, longest
 * first. A temp root also swallows the segment below it (the mkdtemp name).
 */
export function signatureRoots({ repoRoot, tmpDir, homeDir, realpath = (p) => p }) {
  const roots = new Map();
  const add = (dir, label, eatSegment) => {
    let real = dir;
    try { real = realpath(dir); } catch { /* a directory that is not there has one spelling */ }
    for (const spelling of [dir, real]) {
      const path = spelling.endsWith("/") ? spelling.slice(0, -1) : spelling;
      if (path.length > 1 && !roots.has(path)) roots.set(path, { path, label, eatSegment });
    }
  };
  add(repoRoot, "<repo>", false);
  // The suite's own isolated temp root sits one level below the real one.
  const temps = [tmpDir, "/tmp", "/private/tmp"];
  if (posix.basename(tmpDir).startsWith("wao-canonical-temp-")) temps.push(posix.dirname(tmpDir));
  for (const dir of temps) add(dir, "<tmp>", true);
  add(homeDir, "<home>", false);
  return [...roots.values()].sort((a, b) => b.path.length - a.path.length);
}

export function normalizePaths(text, roots) {
  const source = typeof text === "string" ? text : "";
  let out = "";
  let i = 0;
  while (i < source.length) {
    // Whole path segments only: not "/tmp" inside "/repo/test/tmp", nor inside "/tmpfoo".
    const root = i > 0 && PATH_NAME_CHARS.includes(source[i - 1]) ? undefined : roots.find((r) => {
      const end = i + r.path.length;
      return source.startsWith(r.path, i) && (end === source.length || SEGMENT_END.includes(source[end]));
    });
    if (!root) { out += source[i]; i += 1; continue; }
    out += root.label;
    i += root.path.length;
    if (root.eatSegment && source[i] === "/") {
      i += 1;
      while (i < source.length && !SEGMENT_END.includes(source[i])) i += 1;
    }
  }
  return out;
}

// ── The complete failure list of one non-pass file ───────────────────────────
// Built from the untruncated wave report. null = the reporter recorded no
// complete list, so the file cannot be pending.
export function collectFailureSignatures(suite, { fileEcho, nameOf, signatureOf }) {
  if (!suite) return { tests: [], fileLevel: "no report" };
  if (!Array.isArray(suite.allFailures)) return null;
  const tests = new Map();
  for (const t of suite.allFailures) {
    // A parent failing only because its children failed adds nothing: the
    // children are listed themselves, and its "N subtests failed" text would
    // change as soon as one of them is fixed.
    if (t.failureType === "subtestsFailed") continue;
    const item = { name: nameOf(t.name), operator: t.operator ?? null, signature: signatureOf(t.stack) || "(no stack)" };
    tests.set(JSON.stringify(item), item);
  }
  return { tests: [...tests.values()], fileLevel: suite.fileFailure && !fileEcho ? suite.fileFailure.failureType ?? "unknown" : null };
}

// ── Adjudication ─────────────────────────────────────────────────────────────
export function activeEntries(entries, platform) {
  return platform === "win32" ? [] : entries.filter((e) => e.platform === platform);
}

// Every failure of the file is registered — one unregistered item keeps the
// whole file on the normal red path.
function covered(own, failures) {
  if (failures.tests.length === 0 && !failures.fileLevel) return false;
  if (failures.fileLevel && !own.some((e) => e.kind === "file" && e.signature === failures.fileLevel)) return false;
  return failures.tests.every((t) => own.some((e) => e.kind !== "file"
    && e.subtest === t.name && e.operator === t.operator && e.signature === t.signature));
}

/**
 * `entries` are already filtered to one platform; `results` are the first-round
 * results [{path, status, failureSignatures}].
 */
export function evaluatePlatformPending(entries, results) {
  const matchedFiles = [];
  let matchedTests = 0;
  const nowGreen = new Map();
  for (const result of results) {
    const own = entries.filter((e) => e.file === result.path);
    if (own.length === 0) continue;
    const failures = result.failureSignatures;
    const failed = result.status === "fail" || result.status === "missing";
    if (failed && failures && covered(own, failures)) {
      matchedFiles.push(result.path);
      matchedTests += failures.tests.length;
    }
    // Only a file that ran to the end can show that an entry is green now.
    if (!(result.status === "pass" || (result.status === "fail" && failures && !failures.fileLevel))) continue;
    const stillFailing = new Set(failures?.tests.map((t) => t.name));
    for (const e of own) {
      if (e.kind === "file") nowGreen.set(e.file, { file: e.file, kind: "file" });
      else if (!stillFailing.has(e.subtest)) nowGreen.set(JSON.stringify([e.file, e.subtest]), { file: e.file, subtest: e.subtest });
    }
  }
  return { matchedFiles, matchedTests, nowGreen: [...nowGreen.values()] };
}

// ── The list itself: validate, regenerate, compare ───────────────────────────
/** manifestFiles null skips the membership check (an old list may name removed files). */
export function validatePlatformPending(parsed, manifestFiles = null) {
  const errors = [];
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, errors: ["root must be an object"] };
  if (parsed.schemaVersion !== 1) errors.push(`schemaVersion must be 1 (got ${JSON.stringify(parsed.schemaVersion)})`);
  if (!Array.isArray(parsed.entries)) return { ok: false, errors: [...errors, "entries must be an array"] };
  const seen = new Set();
  parsed.entries.forEach((e, i) => {
    const at = `entries[${i}]`;
    if (!e || typeof e !== "object" || Array.isArray(e)) { errors.push(`${at} must be an object`); return; }
    if (!PENDING_PLATFORMS.includes(e.platform)) errors.push(`${at}.platform must be one of ${PENDING_PLATFORMS.join("|")} (got ${JSON.stringify(e.platform)})`);
    if (typeof e.file !== "string" || e.file.length === 0) errors.push(`${at}.file must be a non-empty string`);
    else if (manifestFiles && e.kind !== "smoke" && !manifestFiles.has(e.file)) errors.push(`${at}.file is not in the manifest: ${e.file}`);
    if ("kind" in e) {
      if (e.kind !== "file" && e.kind !== "smoke") errors.push(`${at}.kind must be "file" or "smoke"`);
      if (e.kind === "file" && (typeof e.signature !== "string" || e.signature.length === 0)) errors.push(`${at}.signature must be a non-empty string`);
      for (const key of e.kind === "file" ? ["subtest", "operator"] : ["subtest", "operator", "signature"]) {
        if (key in e) errors.push(`${at}.${key} does not belong on a ${e.kind} entry`);
      }
    } else {
      for (const key of ["subtest", "signature"]) {
        if (typeof e[key] !== "string" || e[key].length === 0) errors.push(`${at}.${key} must be a non-empty string`);
      }
      if (e.operator !== null && typeof e.operator !== "string") errors.push(`${at}.operator must be a string or null`);
    }
    if (seen.has(entryId(e))) errors.push(`${at} duplicates an earlier entry`);
    seen.add(entryId(e));
  });
  return { ok: errors.length === 0, errors };
}

/**
 * Replace one platform's entries with what `report` (test-results.json of a
 * canonical run on that platform) says failed. Other platforms are kept.
 * `unregistered` lists failed files the report gives nothing to register for.
 */
export function regeneratePlatformPending(current, report, platform) {
  if (!PENDING_PLATFORMS.includes(platform)) throw new Error(`--platform must be one of ${PENDING_PLATFORMS.join("|")}`);
  if (report?.platformPending?.platform !== platform) throw new Error(`the report was not written by a canonical run on ${platform}`);
  if (report.suiteError || report.suiteAborted) throw new Error("the report has wave-level errors, so its failure list is incomplete");
  const entries = new Map();
  const add = (e) => entries.set(entryId(e), e);
  current.entries.filter((e) => e.platform !== platform || e.kind === "smoke").forEach(add);
  const unregistered = [];
  for (const { path, failureSignatures } of report.firstRound.failures) {
    if (!failureSignatures || (failureSignatures.tests.length === 0 && !failureSignatures.fileLevel)) {
      unregistered.push(path);
      continue;
    }
    for (const t of failureSignatures.tests) add({ platform, file: path, subtest: t.name, operator: t.operator, signature: t.signature });
    if (failureSignatures.fileLevel) add({ platform, file: path, kind: "file", signature: failureSignatures.fileLevel });
  }
  const sorted = [...entries.keys()].sort().map((id) => entries.get(id));
  return { list: { schemaVersion: 1, entries: sorted }, unregistered };
}

/**
 * Compare by (platform, file, test name or kind). `added` is what the list must
 * never gain; `changed` kept its key with another operator or signature.
 */
export function comparePlatformPending(baseEntries, currentEntries) {
  const keyOf = (e) => JSON.stringify([e.platform, e.file, e.kind ?? null, e.subtest ?? null]);
  const unpairedBase = new Map();
  for (const e of baseEntries) unpairedBase.set(keyOf(e), [...(unpairedBase.get(keyOf(e)) ?? []), e]);
  // Identical entries pair first, so a change is reported against the right one.
  const unpaired = currentEntries.filter((e) => {
    const list = unpairedBase.get(keyOf(e)) ?? [];
    const same = list.findIndex((b) => entryId(b) === entryId(e));
    if (same < 0) return true;
    list.splice(same, 1);
    return false;
  });
  const added = [];
  const changed = [];
  for (const e of unpaired) {
    const before = unpairedBase.get(keyOf(e))?.shift();
    if (before) changed.push({ before, after: e });
    else added.push(e);
  }
  return { added, changed, removed: [...unpairedBase.values()].flat() };
}

export const describeEntry = (e) => `${e.platform} ${e.file} :: ${e.kind ? `kind=${e.kind}` : e.subtest}`;
