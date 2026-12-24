// test/isolation-infra/platformPending.test.js
//
// The platform-pending list (scripts/platformPending.mjs) and its wiring in
// scripts/canonical-test.mjs. `platform` is injected, so the linux verdicts are
// pinned on any host; only the end-to-end case spawns real `node --test`
// children (on a synthetic tree under the temp directory).

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  NON_WIN32_TEST_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  WAVE_PLAN,
  defaultKillTree,
  runCanonical,
  runSuite,
  testTimeoutFor,
} from "../../scripts/canonical-test.mjs";
import { processTreeTargets } from "../../src/platform/processTree.js";
import {
  comparePlatformPending,
  normalizePaths,
  regeneratePlatformPending,
  signatureRoots,
  validatePlatformPending,
} from "../../scripts/platformPending.mjs";
import { runPlatformPendingCli } from "../../scripts/platform-pending.mjs";
import TestReporter from "../reporter.mjs";

const repoTestDir = join(dirname(fileURLToPath(import.meta.url)), "..");

// ── Fixtures: the reporter's shapes off win32 ────────────────────────────────
const ECHO = { message: "test failed", code: "ERR_TEST_FAILURE", failureType: "subtestsFailed" };
const TIMED_OUT = { message: "test timed out", code: "ERR_TEST_FAILURE", failureType: "testTimeoutFailure" };

const failing = (name, line, extra = {}) => ({
  name, operator: "strictEqual", stack: `${line}\n    at fixture.test.js:1:1`, failureType: "testCodeFailure", ...extra,
});

function suiteOf(file, failures, { fileFailure = failures.length > 0 ? ECHO : null } = {}) {
  return {
    name: `test/${file}`,
    status: failures.length > 0 || fileFailure ? "fail" : "pass",
    duration: 1,
    tests: failures.map(({ name, operator, stack }) => ({ name, status: "fail", duration: 1, error: { operator, stack } })),
    allFailures: failures,
    fileFailure,
    fileSummary: { cancelled: 0 },
    fileDiagnostics: 0,
  };
}

const entry = (file, subtest, signature, extra = {}) => ({ platform: "linux", file, subtest, operator: "strictEqual", signature, ...extra });
const fileEntry = (file, signature = "testTimeoutFailure") => ({ platform: "linux", file, kind: "file", signature });
const listOf = (...entries) => ({ schemaVersion: 1, entries });

async function run(files, suites, { entries = [], platform = "linux", report } = {}) {
  const rechecked = [];
  const out = await runCanonical({
    waveSpecs: [{ name: "pure", concurrency: 1, categories: ["pure"], files: files.map((path) => ({ path, resourceCategory: "pure" })) }],
    reporterArg: "R",
    runChild: async () => ({ exitCode: suites.some((s) => s.status === "fail") ? 1 : 0, stdout: "", stderr: "" }),
    readReport: async () => (report === undefined ? { suites } : report),
    deleteReport: async () => {},
    isolator: async ({ file }) => { rechecked.push(file); return { status: "pass", exitCode: 0 }; },
    platform,
    pendingEntries: entries,
    pendingRoots: signatureRoots({ repoRoot: "/repo", tmpDir: "/tmp", homeDir: "/home/dev" }),
    workerContext: false,
  });
  return { out, rechecked };
}

// ── Adjudication ─────────────────────────────────────────────────────────────
test("every failure registered: pending, not rechecked, green; the first round stays a fail", async () => {
  const suite = suiteOf("a.test.js", [failing("one", "Error: red one"), failing("two", "Error: red two")]);
  const { out, rechecked } = await run(["a.test.js"], [suite], {
    entries: [entry("a.test.js", "one", "Error: red one"), entry("a.test.js", "two", "Error: red two")],
  });
  assert.equal(out.finalVerdict, "pass");
  assert.equal(out.firstRound.verdict, "fail");
  assert.deepEqual(rechecked, []);
  assert.deepEqual(out.platformPending, { platform: "linux", matchedFiles: ["a.test.js"], matchedTests: 2, nowGreen: [] });
});

test("one unregistered failure keeps the whole file on the normal red path", async () => {
  const suite = suiteOf("a.test.js", [failing("one", "Error: red one"), failing("new", "Error: just broke")]);
  const { out, rechecked } = await run(["a.test.js"], [suite], { entries: [entry("a.test.js", "one", "Error: red one")] });
  assert.equal(out.finalVerdict, "fail");
  assert.deepEqual(rechecked, ["a.test.js"]);
  assert.deepEqual(out.platformPending.matchedFiles, []);
});

test("the same test with another signature, operator, file or platform is not registered", async () => {
  const suite = suiteOf("a.test.js", [failing("one", "Error: another reason")]);
  for (const other of [
    entry("a.test.js", "one", "Error: red one"),
    entry("a.test.js", "one", "Error: another reason", { operator: "deepStrictEqual" }),
    entry("b.test.js", "one", "Error: another reason"),
    entry("a.test.js", "one", "Error: another reason", { platform: "darwin" }),
  ]) {
    const { out } = await run(["a.test.js"], [suite], { entries: [other] });
    assert.equal(out.finalVerdict, "fail", JSON.stringify(other));
  }
});

test("a file entry covers a file that did not finish, never a test's own failure", async () => {
  const assertion = failing("one", "Error: red one");
  const verdict = async (suites, entries) => (await run(["a.test.js"], suites, { entries })).out.finalVerdict;
  const onlyFile = [fileEntry("a.test.js")];

  assert.equal(await verdict([], [fileEntry("a.test.js", "no report")]), "pass", "no report for the file");
  assert.equal(await verdict([], onlyFile), "fail", "a registered timeout does not cover a missing report");
  assert.equal(await verdict([suiteOf("a.test.js", [], { fileFailure: TIMED_OUT })], onlyFile), "pass", "file timeout");
  assert.equal(await verdict([suiteOf("a.test.js", [assertion])], onlyFile), "fail", "plain assertion failure");

  const both = [suiteOf("a.test.js", [assertion], { fileFailure: TIMED_OUT })];
  assert.equal(await verdict(both, onlyFile), "fail", "the assertion is unregistered");
  assert.equal(await verdict(both, [entry("a.test.js", "one", "Error: red one")]), "fail", "the timeout is unregistered");
  assert.equal(await verdict(both, [entry("a.test.js", "one", "Error: red one"), fileEntry("a.test.js")]), "pass");
});

test("a parent that fails only through its children needs no entry of its own", async () => {
  const parent = failing("group", "Error [ERR_TEST_FAILURE]: 1 subtest failed", { operator: "fail", failureType: "subtestsFailed" });
  const suite = suiteOf("a.test.js", [failing("child", "Error: red child"), parent]);
  const { out } = await run(["a.test.js"], [suite], { entries: [entry("a.test.js", "child", "Error: red child")] });
  assert.equal(out.finalVerdict, "pass");
  assert.equal(out.platformPending.matchedTests, 1);
});

test("win32: the list is rejected there and an injected one changes nothing", async () => {
  assert.equal(validatePlatformPending(listOf(entry("a.test.js", "one", "x", { platform: "win32" }))).ok, false);

  const suite = suiteOf("a.test.js", [failing("one", "Error: red one")]);
  for (const platform of ["linux", "win32"]) {
    const { out, rechecked } = await run(["a.test.js"], [suite], {
      platform: "win32",
      entries: [entry("a.test.js", "one", "Error: red one", { platform }), { ...fileEntry("a.test.js"), platform }],
    });
    assert.equal(out.finalVerdict, "fail");
    assert.deepEqual(rechecked, ["a.test.js"]);
    assert.equal("platformPending" in out, false);
    assert.equal("failureSignatures" in out.firstRound.failures[0], false);
  }
});

test("a wave without a report cannot be washed", async () => {
  const { out } = await run(["a.test.js"], [], { report: null, entries: [fileEntry("a.test.js")] });
  assert.equal(out.suiteError, true);
  assert.equal(out.finalVerdict, "fail");
  assert.deepEqual(out.platformPending.matchedFiles, []);
  assert.deepEqual(out.platformPending.nowGreen, []);
});

test("entries that went green are only reported", async () => {
  const entries = [
    entry("a.test.js", "still red", "Error: red"),
    entry("a.test.js", "fixed", "Error: was red"),
    entry("b.test.js", "also fixed", "Error: was red"),
    fileEntry("b.test.js"),
  ];
  const { out } = await run(["a.test.js", "b.test.js"], [
    suiteOf("a.test.js", [failing("still red", "Error: red")]),
    suiteOf("b.test.js", []),
  ], { entries });
  assert.equal(out.finalVerdict, "pass");
  assert.deepEqual(out.platformPending.nowGreen, [
    { file: "a.test.js", subtest: "fixed" },
    { file: "b.test.js", subtest: "also fixed" },
    { file: "b.test.js", kind: "file" },
  ]);
});

test("a large failing file is truncated in failureDetail but matched in full", async () => {
  const names = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const failures = names.map((n) => failing(n, `Error: ${n} ${"long ".repeat(600)}`));
  const entries = failures.map((f) => entry("a.test.js", f.name, f.stack.split("\n")[0]));
  const { out } = await run(["a.test.js"], [suiteOf("a.test.js", failures)], { entries });
  const [first] = out.firstRound.failures;
  assert.ok(first.failureDetail.failingTestsDropped > 0);
  assert.equal(first.failureSignatures.tests.length, names.length);
  assert.equal(out.finalVerdict, "pass");
});

// ── The list: validation, generate, check ────────────────────────────────────
// An install-smoke check: `file` is the check's id, so it is not a manifest file.
const smokeEntry = { platform: "linux", file: "lock-crash", kind: "smoke" };

test("validation names every malformed entry", () => {
  const manifestFiles = new Set(["a.test.js"]);
  const good = entry("a.test.js", "one", "x");
  assert.equal(validatePlatformPending(listOf(good, fileEntry("a.test.js"), { ...good, operator: null }, smokeEntry), manifestFiles).ok, true);
  const { signature, ...noSignature } = good;
  const { operator, ...noOperator } = good;
  for (const [bad, expected] of [
    [listOf({ ...good, platform: "freebsd" }), "platform must be"],
    [listOf(noSignature), "signature"],
    [listOf(noOperator), "operator"],
    [listOf(good, { ...good }), "duplicates"],
    [listOf({ ...good, file: "gone.test.js" }), "not in the manifest"],
    [listOf({ ...fileEntry("a.test.js"), kind: "suite" }), 'kind must be "file"'],
    [listOf({ ...fileEntry("a.test.js"), subtest: "one" }), "does not belong"],
    [{ schemaVersion: 2, entries: [] }, "schemaVersion"],
    [{ schemaVersion: 1 }, "entries must be an array"],
  ]) {
    const result = validatePlatformPending(bad, manifestFiles);
    assert.equal(result.ok, false, expected);
    assert.ok(result.errors.some((e) => e.includes(expected)), `${expected}: ${result.errors.join("; ")}`);
  }
});

test("generate: the same report then matches in full; the other platform stays; order is stable", async () => {
  const suites = [
    suiteOf("b.test.js", [failing("z", "Error: red z"), failing("a", "Error: red a")]),
    suiteOf("a.test.js", [failing("t", "Error: red t")], { fileFailure: TIMED_OUT }),
  ];
  const files = ["a.test.js", "b.test.js", "c.test.js"];
  const first = await run(files, suites);
  assert.equal(first.out.finalVerdict, "fail");

  const darwin = entry("a.test.js", "mac only", "Error: mac", { platform: "darwin" });
  const stale = entry("a.test.js", "gone", "Error: gone");
  const { list, unregistered } = regeneratePlatformPending(listOf(stale, darwin, smokeEntry), first.out, "linux");
  assert.deepEqual(unregistered, []);
  assert.deepEqual(list.entries.map((e) => `${e.platform} ${e.file} ${e.subtest ?? e.kind}`), [
    "darwin a.test.js mac only",
    "linux a.test.js file",
    "linux a.test.js t",
    "linux b.test.js a",
    "linux b.test.js z",
    "linux c.test.js file",
    "linux lock-crash smoke",
  ]);
  assert.deepEqual(regeneratePlatformPending(list, first.out, "linux").list, list);
  assert.equal(validatePlatformPending(list, new Set(files)).ok, true);

  const second = await run(files, suites, { entries: list.entries });
  assert.equal(second.out.finalVerdict, "pass");
  assert.deepEqual(second.rechecked, []);

  assert.throws(() => regeneratePlatformPending(listOf(), first.out, "darwin"), /not written by a canonical run on darwin/);
  assert.throws(() => regeneratePlatformPending(listOf(), { ...first.out, suiteError: true }, "linux"), /wave-level errors/);
  assert.throws(() => regeneratePlatformPending(listOf(), first.out, "win32"), /--platform/);
});

test("check: only a new (platform, file, test or kind) counts as added", () => {
  const one = entry("a.test.js", "one", "x");
  const two = entry("a.test.js", "two", "y");
  const counts = (base, current) => {
    const { added, changed, removed } = comparePlatformPending(base, current);
    return [added.length, changed.length, removed.length];
  };
  assert.deepEqual(counts([one], [one]), [0, 0, 0]);
  assert.deepEqual(counts([one], [one, two]), [1, 0, 0]);
  assert.deepEqual(counts([one, two], [one]), [0, 0, 1]);
  assert.deepEqual(counts([one], [two]), [1, 0, 1], "a swap is an addition");
  assert.deepEqual(counts([one], [{ ...one, signature: "z" }]), [0, 1, 0]);
  assert.deepEqual(counts([one], [one, { ...one, signature: "z" }]), [1, 0, 0], "a second signature is one more entry");
  assert.deepEqual(counts([one], [fileEntry("a.test.js"), one]), [1, 0, 0]);
  assert.deepEqual(counts([one], [{ ...one, platform: "darwin" }]), [1, 0, 1]);
});

test("CLI: generate writes the list; check exits 1 only when it gained an entry", () => {
  const testDir = mkdtempSync(join(tmpdir(), "wao-pending-cli-"));
  try {
    const listPath = join(testDir, "platform-pending.json");
    const reportPath = join(testDir, "report.json");
    const basePath = join(testDir, "base.json");
    writeFileSync(join(testDir, "manifest.json"), JSON.stringify({ groups: { pure: ["a.test.js"] } }), "utf8");
    writeFileSync(reportPath, JSON.stringify({
      platformPending: { platform: "linux" },
      firstRound: { failures: [{ path: "a.test.js", failureSignatures: { tests: [{ name: "one", operator: null, signature: "x" }], fileLevel: null } }] },
    }), "utf8");
    const lines = [];
    const cli = (...argv) => runPlatformPendingCli(argv, { testDir, log: (l) => lines.push(l), error: (l) => lines.push(l) });

    assert.equal(cli("generate", "--platform", "linux", "--report", reportPath), 0);
    const generated = JSON.parse(readFileSync(listPath, "utf8"));
    assert.deepEqual(generated.entries, [{ platform: "linux", file: "a.test.js", subtest: "one", operator: null, signature: "x" }]);

    assert.equal(cli("check", "--base", basePath), 0);
    assert.match(lines.at(-1), /no base list .* first list/);
    assert.equal(existsSync(basePath), false);

    writeFileSync(basePath, JSON.stringify(listOf()), "utf8");
    assert.equal(cli("check", "--base", basePath), 1);
    assert.ok(lines.includes("[platform-pending] ADDED linux a.test.js :: one"));

    writeFileSync(basePath, JSON.stringify(listOf({ ...generated.entries[0], signature: "old" })), "utf8");
    assert.equal(cli("check", "--base", basePath), 0);
    assert.ok(lines.some((l) => l.startsWith("[platform-pending] CHANGED linux a.test.js :: one") && l.includes('"old"→"x"')));

    assert.equal(cli("generate", "--platform", "darwin", "--report", reportPath), 2);
    assert.equal(cli("check"), 2);
  } finally {
    rmSync(testDir, { recursive: true, force: true });
  }
});

test("the committed list is valid", () => {
  const manifest = JSON.parse(readFileSync(join(repoTestDir, "manifest.json"), "utf8"));
  const list = JSON.parse(readFileSync(join(repoTestDir, "platform-pending.json"), "utf8"));
  assert.deepEqual(validatePlatformPending(list, new Set(Object.values(manifest.groups).flat())), { ok: true, errors: [] });
});

// ── Signatures ───────────────────────────────────────────────────────────────
test("paths that differ between runs and machines normalize to one spelling", () => {
  const roots = signatureRoots({ repoRoot: "/home/dev/wao2", tmpDir: "/var/t9/wao-canonical-temp-Ab12cd", homeDir: "/home/dev" });
  const norm = (text) => normalizePaths(text, roots);
  assert.equal(norm("open /tmp/x-3TiMgR/a"), "open <tmp>/a");
  assert.equal(norm("open /tmp/x-9KpQzz/a"), "open <tmp>/a");
  assert.equal(norm("'/var/t9/wao-canonical-temp-Ab12cd/x-3TiMgR/a'"), "'<tmp>/a'", "inside the suite temp root");
  assert.equal(norm("/var/t9/y-77/b.js:3:1"), "<tmp>/b.js:3:1", "beside it, under the real temp root");
  assert.equal(norm("file:///home/dev/wao2/src/a.js"), "file://<repo>/src/a.js", "repo wins over home");
  assert.equal(norm("/home/dev/.config/x"), "<home>/.config/x");
  assert.equal(norm("/home/dev/wao2/test/tmp/f.js /home/developer /tmpfoo"), "<repo>/test/tmp/f.js /home/developer /tmpfoo", "whole segments only");
});

test("a temp path in the test name or message does not change the entry", async () => {
  const signatures = async (random) => {
    const suite = suiteOf("a.test.js", [failing(`reads /tmp/x-${random}/a`, `Error: ENOENT '/tmp/x-${random}/a' after 41ms`)]);
    return (await run(["a.test.js"], [suite])).out.firstRound.failures[0].failureSignatures;
  };
  const first = await signatures("3TiMgR");
  assert.deepEqual(first.tests, [{ name: "reads <tmp>/a", operator: "strictEqual", signature: "Error: ENOENT '<tmp>/a' after <n>ms" }]);
  assert.deepEqual(await signatures("9KpQzz"), first);
});

test("reporter: off win32 every failing test is listed, including a same-named one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-pending-reporter-"));
  const originalCwd = process.cwd;
  process.cwd = () => dir;
  try {
    const file = join(dir, "test", "a.test.js");
    const complete = (name, passed) => ({
      type: "test:complete",
      data: {
        name, file,
        details: { passed, duration_ms: 1, ...(passed ? {} : { error: Object.assign(new Error("wrapped"), { failureType: "testCodeFailure", cause: new Error("second") }) }) },
      },
    });
    const report = async (platform) => {
      const reporter = new TestReporter({ platform });
      reporter.write(complete("same", true));
      reporter.write(complete("same", false));
      await new Promise((resolve, reject) => { reporter.on("finish", resolve); reporter.on("error", reject); reporter.end(); });
      return JSON.parse(readFileSync(join(dir, "test-results.json"), "utf8")).suites[0];
    };
    const linux = await report("linux");
    assert.deepEqual(linux.allFailures.map((f) => [f.name, f.operator, f.stack.split("\n")[0], f.failureType]), [["same", "fail", "Error: second", "testCodeFailure"]]);
    assert.equal(linux.tests.length, 2, "suite.tests keeps the failure too");
    assert.equal("allFailures" in await report("win32"), false);
  } finally {
    process.cwd = originalCwd;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── runSuite wiring ──────────────────────────────────────────────────────────
function synthRoot(files, list) {
  const root = mkdtempSync(join(tmpdir(), "wao-pending-suite-"));
  mkdirSync(join(root, "test"));
  writeFileSync(join(root, "package.json"), '{"type":"module"}\n', "utf8");
  for (const [name, source] of Object.entries(files)) writeFileSync(join(root, "test", name), source, "utf8");
  const pure = Object.keys(files).filter((name) => name.endsWith(".test.js"));
  const groups = { pure, git: [], worktree: [], process: [], lock: [], timeout: [], mcp: [] };
  writeFileSync(join(root, "test", "manifest.json"), JSON.stringify({ groups }), "utf8");
  if (list !== undefined) writeFileSync(join(root, "test", "platform-pending.json"), JSON.stringify(list), "utf8");
  return root;
}

async function suiteRun(root, runCanonicalImpl) {
  const previousExitCode = process.exitCode;
  const originalError = console.error;
  const lines = [];
  console.error = (line) => lines.push(String(line));
  try {
    const reportPath = join(root, "test-results.json");
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    await runSuite({
      repoRoot: root, testDir: join(root, "test"), manifestPath: join(root, "test", "manifest.json"), reportPath,
      nodeExe: process.execPath, childEnv: env,
      exitFn: () => assert.fail("must not hard-exit"),
      runCanonicalImpl,
    });
    return { lines, exitCode: process.exitCode, report: JSON.parse(readFileSync(reportPath, "utf8")) };
  } finally {
    console.error = originalError;
    process.exitCode = previousExitCode;
  }
}

const CLEAN_OUTCOME = {
  waves: [], firstRound: { verdict: "pass", passed: 1, failed: 0, missing: 0, crashed: 0, failures: [] },
  isolation: [], finalVerdict: "pass", suiteError: false, suiteAborted: false,
};

test("runSuite: passes the list, the platform timeout and a core-capped concurrency; adds nothing without pending", async () => {
  const registered = fileEntry("a.test.js");
  const root = synthRoot({ "a.test.js": "" }, listOf(registered));
  try {
    let seen;
    const result = await suiteRun(root, async (options) => { seen = options; return CLEAN_OUTCOME; });
    assert.deepEqual(seen.pendingEntries, [registered]);
    assert.equal(seen.testTimeoutMs, testTimeoutFor());
    assert.equal(testTimeoutFor("win32"), TEST_TIMEOUT_MS);
    assert.equal(testTimeoutFor("linux"), NON_WIN32_TEST_TIMEOUT_MS);
    assert.equal(NON_WIN32_TEST_TIMEOUT_MS, 300000);
    const planned = WAVE_PLAN.find((w) => w.name === "pure").concurrency;
    assert.equal(seen.waveSpecs[0].concurrency, Math.min(planned, availableParallelism()));
    assert.equal("platformPending" in result.report, false);
    assert.equal(result.lines.some((l) => l.includes("platform-pending") || l.includes("PENDING-NOW-GREEN")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runSuite: a broken list means no tests run", async () => {
  for (const list of [listOf(fileEntry("gone.test.js")), listOf({ ...fileEntry("a.test.js"), platform: "win32" })]) {
    const root = synthRoot({ "a.test.js": "" }, list);
    try {
      const result = await suiteRun(root, async () => assert.fail("no tests may run"));
      assert.equal(result.exitCode, 1);
      assert.equal(result.report.finalVerdict, "environment_invalid");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("end to end with real children: generate from a red run, the next run is green", async () => {
  const reporterUrl = pathToFileURL(join(repoTestDir, "reporter.mjs")).href;
  const head = 'import { describe, it, test } from "node:test";\nimport assert from "node:assert/strict";\n';
  // A fresh random temp path in every run, as mkdtemp would produce.
  const tempPath = '"/tmp/x-" + Math.random().toString(36).slice(2) + "/a"';
  const root = synthRoot({
    "reporter.mjs": `import Base from "${reporterUrl}";\nexport default class extends Base { constructor() { super({ platform: "linux" }); } }\n`,
    "nested.test.js": `${head}describe("group", () => {\n  it("opens a file", () => { throw new Error("cannot open " + ${tempPath}); });\n  it("compares", () => assert.equal(1, 2, "registered marker"));\n});\ntest("passes", () => {});\n`,
    "load.test.js": `${head}throw new Error("fails while loading");\n`,
  });
  const asLinux = (options) => runCanonical({ ...options, platform: "linux", workerContext: false, observers: null });
  try {
    const red = await suiteRun(root, asLinux);
    assert.equal(red.exitCode, 1);
    assert.equal(red.report.finalVerdict, "fail");

    const { list, unregistered } = regeneratePlatformPending(listOf(), red.report, "linux");
    assert.deepEqual(unregistered, []);
    assert.deepEqual(list.entries.map((e) => `${e.file} ${e.subtest ?? e.kind}`), [
      "load.test.js file", "nested.test.js compares", "nested.test.js opens a file",
    ]);
    writeFileSync(join(root, "test", "platform-pending.json"), JSON.stringify(list), "utf8");

    const green = await suiteRun(root, asLinux);
    assert.equal(green.exitCode, 0, green.lines.join("\n"));
    assert.equal(green.report.firstRound.verdict, "fail");
    assert.deepEqual(green.report.isolation, []);
    assert.deepEqual(green.report.platformPending.matchedFiles, ["load.test.js", "nested.test.js"]);
    const summary = green.lines.indexOf("[canonical] platform-pending platform=linux matched_files=2 matched_tests=2 now_green=0");
    assert.ok(summary >= 0 && summary < green.lines.findIndex((l) => l.startsWith("[canonical] verdict=pass ")), green.lines.join("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── Killing a tree off win32 ─────────────────────────────────────────────────
// pid ppid: 1 ← 100 ← 200 (the runner) ← 300 (the child) ← {310 ← 330, 320}; 200 ← 400
const PS = ["    1     0", "  100     1", "  200   100", "  300   200", "  310   300", "  320   300", "  330   310", "  400   200", ""].join("\n");

test("processTreeTargets: the child's tree, leaves first, never the runner or above", () => {
  assert.deepEqual(processTreeTargets(PS, 300, 200), [330, 320, 310, 300]);
  assert.deepEqual(processTreeTargets(PS, 400, 200), [400]);
  assert.deepEqual(processTreeTargets(PS, 999, 200), [999], "already gone from the table");
  for (const spared of [200, 100, 1]) assert.deepEqual(processTreeTargets(PS, spared, 200), []);
});

test("defaultKillTree off win32: SIGKILL the tree; if ps fails, only the direct child", async () => {
  const killed = async (pid, listProcesses) => {
    const signals = [];
    const result = await defaultKillTree(pid, {
      platform: "linux", selfPid: 200, listProcesses,
      kill: (target, signal) => { signals.push([target, signal]); if (target === 330) throw new Error("ESRCH"); },
    });
    return { result, signals };
  };
  assert.deepEqual(await killed(300, async () => PS), { result: true, signals: [330, 320, 310, 300].map((p) => [p, "SIGKILL"]) });
  assert.deepEqual(await killed(300, async () => null), { result: true, signals: [[300, "SIGKILL"]] });
  assert.deepEqual(await killed(300, async () => { throw new Error("no ps"); }), { result: true, signals: [[300, "SIGKILL"]] });
  assert.deepEqual(await killed(200, async () => PS), { result: false, signals: [] });
});
