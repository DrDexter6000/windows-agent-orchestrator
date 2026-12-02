// test/gitLocalExclude.test.js
//
// M11-1B: WAO worktree checkout hygiene.
//
// ensureWaoWorktreeExclude() is a runtime-neutral core Git helper that ensures
// the repository-local .git/info/exclude contains exactly one effective root
// rule `/.wao-worktrees/` before `git worktree add`. It must:
//   - use the repository's effective shared/common Git directory
//   - preserve all pre-existing exclude bytes (BOM, CRLF/LF, user rules)
//   - treat an existing exact rule as already configured (idempotent, no dup)
//   - write atomically (temp + rename in same dir), read-back verify
//   - the rule is STABLE: git worktree add failure does NOT roll it back.
//     Only an exclude-internal failure (write/read-back verify) rolls back to
//     the locked-time bytes.
//   - never shell-build Git commands; never edit tracked .gitignore
//   - import no commands/mcp/SDK/Zod/application/host-adapter modules

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execSync, spawn } from "node:child_process";

import { ensureWaoWorktreeExclude, excludeLockName, resolveCommonGitDir } from "../../src/gitLocalExclude.js";
import { acquireExclusiveLock, probeExclusiveLock } from "../../src/exclusiveLock.js";

const WAO_RULE = "/.wao-worktrees/";
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Windows 上把路径整体翻转大小写（大小写不敏感 ⇒ 同一份路径）；其它平台原样。 */
function flipCase(p) {
  return p.split("").map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join("");
}

async function waitForOutput(handle, tag, ms = 20_000) {
  const end = Date.now() + ms;
  while (!handle.output().includes(tag)) {
    if (Date.now() > end) throw new Error(`timed out waiting for child output ${tag}`);
    await sleep(25);
  }
}

async function killChildAndWait(handle) {
  if (handle.child.exitCode === null && handle.child.signalCode === null) handle.child.kill();
  await handle.done;
}

/** 子进程：按住真实的排除锁（同一把管道锁），打印 "in" 后活到被杀。 */
function startExcludeLockHolder(repo, holdMs) {
  const excludeUrl = pathToFileURL(join(process.cwd(), "src", "gitLocalExclude.js")).href;
  const lockUrl = pathToFileURL(join(process.cwd(), "src", "exclusiveLock.js")).href;
  const script = `
    const g = await import(${JSON.stringify(excludeUrl)});
    const { acquireExclusiveLock } = await import(${JSON.stringify(lockUrl)});
    const release = await acquireExclusiveLock(g.excludeLockName(g.resolveCommonGitDir(process.argv[1])));
    console.log("in");
    await new Promise((r) => setTimeout(r, Number(process.argv[2])));
    await release();
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, repo, String(holdMs)], {
    stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
  });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  const done = new Promise((resolve) => child.on("close", () => resolve(out)));
  return { child, done, output: () => out };
}

/** Build a real temp git repo with one commit; return its root path. */
function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), "wao-exc-repo-"));
  execSync("git init -b main", { cwd: dir, stdio: "ignore" });
  execSync('git config user.email "t@t"', { cwd: dir, stdio: "ignore" });
  execSync('git config user.name "t"', { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "# x\n");
  execSync("git add .", { cwd: dir, stdio: "ignore" });
  execSync('git commit -m "init"', { cwd: dir, stdio: "ignore" });
  return dir;
}

function excludePath(repo) {
  // Primary checkout: <repo>/.git/info/exclude
  return join(repo, ".git", "info", "exclude");
}

function readExclude(repo) {
  const p = excludePath(repo);
  return existsSync(p) ? readFileSync(p, "utf8") : null;
}

function writeExclude(repo, content) {
  const p = excludePath(repo);
  writeFileSync(p, content);
}

function countExactRules(content, rule = WAO_RULE) {
  if (!content) return 0;
  // Count lines that are exactly the rule (no leading/trailing whitespace, no comment).
  return content.split(/\r?\n/).filter((l) => l === rule).length;
}

// ===== HYGIENE-02..05: byte/newline/BOM/no-trailing-newline preservation =====

test("HYGIENE-02: existing LF exclude bytes preserved as exact prefix; rule appended once", async () => {
  const repo = makeTempRepo();
  try {
    const pre = "user-rule-1\n*.log\n";
    writeExclude(repo, pre);
    const result = await ensureWaoWorktreeExclude(repo);
    assert.equal(result.added, true, "rule was added");
    const after = readExclude(repo);
    assert.ok(after.startsWith(pre), "pre-existing bytes must be an exact prefix (untouched)");
    assert.equal(countExactRules(after), 1, "exactly one WAO rule");
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("HYGIENE-03: CRLF newline convention preserved for the appended separator/rule", async () => {
  const repo = makeTempRepo();
  try {
    const pre = "user-crlf\r\n*.tmp\r\n"; // CRLF
    writeExclude(repo, pre);
    await ensureWaoWorktreeExclude(repo);
    const after = readExclude(repo);
    assert.ok(after.startsWith(pre), "pre-existing CRLF bytes preserved");
    // The appended separator + rule must use CRLF to match the file's convention.
    assert.ok(after.includes("\r\n" + WAO_RULE + "\r\n") || after.endsWith("\r\n" + WAO_RULE + "\r\n"),
      "appended rule must use CRLF");
    assert.equal(countExactRules(after), 1);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("HYGIENE-04: UTF-8 BOM is preserved", async () => {
  const repo = makeTempRepo();
  try {
    const BOM = "\uFEFF";
    const pre = BOM + "user-bom\n";
    writeExclude(repo, pre);
    await ensureWaoWorktreeExclude(repo);
    const after = readExclude(repo);
    assert.ok(after.startsWith(BOM), "BOM must be preserved at start");
    assert.equal(countExactRules(after), 1);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("HYGIENE-05: no-trailing-newline file receives only the necessary separator", async () => {
  const repo = makeTempRepo();
  try {
    const pre = "no-trailing-newline-here"; // no trailing \n
    writeExclude(repo, pre);
    await ensureWaoWorktreeExclude(repo);
    const after = readExclude(repo);
    // pre-existing content must be an exact prefix; only the separator + rule added.
    assert.ok(after.startsWith(pre), "pre-existing content preserved");
    assert.equal(countExactRules(after), 1);
    // The join must add a newline before the rule (not concatenate onto the last line).
    assert.ok(after.includes("\n" + WAO_RULE), "a newline separator was added before the rule");
    assert.ok(!after.includes("no-trailing-newline-here" + WAO_RULE),
      "rule must not be concatenated onto the last user line");
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// ===== HYGIENE-06: idempotency =====

test("HYGIENE-06: repeated invocation is idempotent; exact rule count stays one", async () => {
  const repo = makeTempRepo();
  try {
    writeExclude(repo, "user\n");
    const r1 = await ensureWaoWorktreeExclude(repo);
    assert.equal(r1.added, true);
    const r2 = await ensureWaoWorktreeExclude(repo);
    assert.equal(r2.added, false, "second call must report not-added");
    const r3 = await ensureWaoWorktreeExclude(repo);
    assert.equal(r3.added, false);
    const after = readExclude(repo);
    assert.equal(countExactRules(after), 1, "still exactly one rule after 3 calls");
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// ===== HYGIENE-06b: TD-398 cross-process pipe lock =====

test("TD-398: 排除锁跨进程——持有者活着时按 10 秒预算超时（不按年龄接管）；被杀后立刻放行；同一仓库路径的不同大小写写法是同一把锁", async () => {
  const repo = makeTempRepo();
  const commonDir = resolveCommonGitDir(repo);
  const holder = startExcludeLockHolder(repo, 60_000);
  try {
    await waitForOutput(holder, "in");
    assert.equal(await probeExclusiveLock(excludeLockName(commonDir)), true, "持有者的管道锁在盘上可见");
    if (process.platform === "win32") {
      assert.equal(excludeLockName(commonDir), excludeLockName(flipCase(commonDir)),
        "Windows 不区分路径大小写：同一仓库的不同写法必须派生同一把锁");
    }
    const started = Date.now();
    await assert.rejects(
      () => ensureWaoWorktreeExclude(repo),
      /Timed out waiting for WAO exclude lock/i,
      "持有者活着：等待者按既有文案超时（旧实现 60 秒后就会按年龄接管）",
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 9_000, `等满 10 秒预算才报错（实际 ${elapsed}ms）`);
    assert.ok(elapsed < 20_000, `超时有上界（实际 ${elapsed}ms）`);
  } finally {
    await killChildAndWait(holder);
  }
  try {
    // 持有者已死：系统自动放锁，不必等任何陈旧界（旧实现是 60 秒）。
    const started = Date.now();
    const r = await ensureWaoWorktreeExclude(repo);
    const elapsed = Date.now() - started;
    assert.equal(r.added, true, "锁一放开就完成排除事务");
    assert.ok(elapsed < 2_000, `持有者一死立刻放行（实际 ${elapsed}ms，远小于 60 秒陈旧界）`);
    assert.equal(countExactRules(readExclude(repo)), 1, "规则仍然恰一条");
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// ===== HYGIENE-07: similar patterns/comments don't count as the exact rule =====

test("HYGIENE-07: similar patterns/comments/substrings do not count as the exact owned rule", async () => {
  const repo = makeTempRepo();
  try {
    // None of these is the exact rule (different scope / comment / substring).
    const fakes = [
      ".wao-worktrees/",        // missing leading slash (would match subdirs anywhere)
      "# /.wao-worktrees/",     // commented out
      "/.wao-worktrees",        // missing trailing slash
      "/.wao-worktrees-old/",   // different dir
    ];
    for (const fake of fakes) {
      writeExclude(repo, fake + "\n");
      const r = await ensureWaoWorktreeExclude(repo);
      assert.equal(r.added, true, `fake '${fake}' must not count as exact rule; rule added`);
      const after = readExclude(repo);
      assert.equal(countExactRules(after), 1, `exactly one exact rule after '${fake}'`);
    }
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// ===== HYGIENE-08: prepare-only adds the rule (no worktree add attempted) =====

test("HYGIENE-08: prepare-only ensureWaoWorktreeExclude adds the rule once; no worktree add", async () => {
  const repo = makeTempRepo();
  try {
    const pre = "user-rule\n";
    writeExclude(repo, pre);
    const result = await ensureWaoWorktreeExclude(repo);
    assert.equal(result.added, true, "rule was added by prepare-only call");
    const after = readExclude(repo);
    assert.equal(countExactRules(after), 1, "prepare-only added the rule");
    assert.ok(after.startsWith(pre), "pre-existing bytes preserved");
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("HYGIENE-08b: exclude write failure (injected) → no rule added, pre bytes restored, no temp file", async () => {
  const repo = makeTempRepo();
  try {
    const pre = "user-rule\n";
    writeExclude(repo, pre);
    const beforeEntries = readdirSync(join(repo, ".git", "info"));
    await assert.rejects(
      () => ensureWaoWorktreeExclude(repo, {
        writeExclude: () => { throw new Error("injected write failure"); },
      }),
      /write failure|exclude/i,
    );
    assert.equal(readExclude(repo), pre, "pre-existing bytes restored/unchanged after write failure");
    const afterEntries = readdirSync(join(repo, ".git", "info"));
    assert.deepEqual(afterEntries, beforeEntries, "no temp file left in info dir");
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// ===== HYGIENE-09: git worktree add failure does NOT roll back the stable rule =====
//
// M11-1B reframe: the exclude rule is STABLE. createWorktree runs
// ensureWaoWorktreeExclude (short lock) and THEN `git worktree add` without
// holding the exclude lock. A worktree-add failure propagates but the rule
// stays exactly one — it is NOT rolled back.

test("HYGIENE-09: createWorktree with a failed git worktree add keeps the stable rule exactly one", async () => {
  const { createWorktree } = await import("../../src/isolation.js");
  const repo = makeTempRepo();
  try {
    const pre = "user-pre-rule\n";
    writeExclude(repo, pre);
    const infoDir = join(repo, ".git", "info");
    const beforeEntries = readdirSync(infoDir);
    // Force `git worktree add` to fail by pre-creating the worktree path with a blocker.
    const { mkdirSync } = await import("node:fs");
    const wtDir = join(repo, ".wao-worktrees", "run_h9_fail");
    mkdirSync(wtDir, { recursive: true });
    writeFileSync(join(wtDir, "blocker"), "x");

    await assert.rejects(
      () => createWorktree(repo, "run_h9_fail"),
      /already exists|worktree|fatal/i,
    );
    // The stable rule must still be exactly one (NOT rolled back).
    const after = readExclude(repo);
    assert.equal(countExactRules(after), 1, "stable rule stays exactly one after worktree add failure");
    assert.ok(after.startsWith(pre), "pre-existing user bytes preserved");
    // No lock residue: the pipe lock has no file, and no temp file may remain either.
    assert.deepEqual(
      readdirSync(infoDir),
      beforeEntries,
      "no temp/lock file left after worktree add failure",
    );
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// ===== HYGIENE-10: pre-existing exact user rule survives worktree-add failure =====

test("HYGIENE-10: pre-existing exact user rule survives worktree-add failure (stable, not rolled back)", async () => {
  const { createWorktree } = await import("../../src/isolation.js");
  const repo = makeTempRepo();
  try {
    const pre = "user-line\n" + WAO_RULE + "\n";
    writeExclude(repo, pre);
    const { mkdirSync } = await import("node:fs");
    const wtDir = join(repo, ".wao-worktrees", "run_h10_fail");
    mkdirSync(wtDir, { recursive: true });
    writeFileSync(join(wtDir, "blocker"), "x");

    await assert.rejects(
      () => createWorktree(repo, "run_h10_fail"),
      /already exists|worktree|fatal/i,
    );
    const after = readExclude(repo);
    assert.equal(countExactRules(after), 1, "exact rule still present exactly once (stable)");
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// ===== HYGIENE-11: shared/common Git directory resolution for a linked-worktree layout =====

test("HYGIENE-11: exclude written to the common Git dir for a linked-worktree source layout", async () => {
  // Build a main repo, then create a linked worktree of it; the linked worktree
  // is the "source cwd". The exclude rule must land in the MAIN repo's
  // .git/info/exclude (the common dir), not the linked worktree's per-worktree
  // git dir. This proves common-dir resolution.
  const mainRepo = makeTempRepo();
  const linkedDir = mkdtempSync(join(tmpdir(), "wao-exc-linked-"));
  try {
    // Create a real linked worktree of mainRepo at a path NOT under mainRepo.
    // git worktree add <linkedDir> (detached from the temp dir name collision)
    execSync(`git worktree add "${linkedDir}" -b linked-branch`, { cwd: mainRepo, stdio: "ignore" });
    // Now ensureWaoWorktreeExclude(linkedDir) should write to mainRepo's common dir.
    const res = await ensureWaoWorktreeExclude(linkedDir);
    assert.equal(res.added, true);
    const mainExclude = join(mainRepo, ".git", "info", "exclude");
    assert.ok(existsSync(mainExclude), "exclude written to the common (main) git dir");
    const content = readFileSync(mainExclude, "utf8");
    assert.equal(countExactRules(content), 1, "exactly one rule in the common exclude");
    // The linked worktree's own .git file (not dir) should NOT have a separate info/exclude rule.
    // (linked worktrees have a .git file pointing to the common dir.)
  } finally {
    try { execSync("git worktree remove --force " + JSON.stringify(linkedDir), { cwd: mainRepo, stdio: "ignore" }); } catch {}
    rmSync(mainRepo, { recursive: true, force: true });
    rmSync(linkedDir, { recursive: true, force: true });
  }
});

// ===== HYGIENE-12: Codex activation exclude block preserves the independent WAO rule =====

test("HYGIENE-12: WAO worktree rule coexists with the Codex managed exclude block; removing the block preserves the WAO rule", async () => {
  // This tests that the WAO rule (a bare root rule) is independent of the
  // Codex marker block (EXCLUDE_MARKER_BEGIN/END). They occupy different lines
  // and neither owns the other.
  const repo = makeTempRepo();
  try {
    // First, WAO hygiene adds its rule.
    await ensureWaoWorktreeExclude(repo);
    // Then simulate a Codex-managed block being added by the host activation path.
    const codexBlock = [
      "# >>> WAO MANAGED (mcp workspace activation v1) >>>",
      "/.codex/config.toml",
      "# digest: abc123",
      "# <<< WAO MANAGED (mcp workspace activation v1) <<<",
    ].join("\n") + "\n";
    const before = readExclude(repo);
    writeExclude(repo, before + "\n" + codexBlock);
    // Both rules coexist.
    let after = readExclude(repo);
    assert.equal(countExactRules(after), 1, "WAO rule still exactly once alongside Codex block");
    assert.ok(after.includes("# >>> WAO MANAGED"), "Codex block present");
    // Now simulate Codex unbind removing ONLY its marker block (byte-range removal).
    // The WAO rule must survive because it's outside the marker block.
    const lines = after.split(/\r?\n/);
    const beginIdx = lines.findIndex((l) => l.includes("# >>> WAO MANAGED"));
    const endIdx = lines.findIndex((l) => l.includes("# <<< WAO MANAGED"));
    assert.ok(beginIdx >= 0 && endIdx > beginIdx, "Codex block markers found");
    // Remove lines [beginIdx .. endIdx] (the marker block only).
    const withoutBlock = [...lines.slice(0, beginIdx), ...lines.slice(endIdx + 1)].join("\n");
    writeExclude(repo, withoutBlock);
    after = readExclude(repo);
    assert.equal(countExactRules(after), 1, "WAO rule survives Codex block removal");
    assert.ok(!after.includes("# >>> WAO MANAGED"), "Codex block gone");
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// ===== HYGIENE-BOUNDARY: architectural boundary =====

test("HYGIENE-BOUNDARY: src/gitLocalExclude.js imports no commands/mcp/SDK/Zod/application/host-adapter, uses no shell-built Git", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const src = readFileSync(
    join(join(fileURLToPath(new URL(".", import.meta.url))), "../..", "src", "gitLocalExclude.js"),
    "utf8",
  );
  assert.ok(!src.includes('from "./commands/'), "no commands/");
  assert.ok(!src.includes('from "./mcp/'), "no mcp/");
  assert.ok(!src.includes('from "./application/'), "no application/");
  assert.ok(!src.includes("hostAdapters"), "no hostAdapters");
  assert.ok(!src.includes("@modelcontextprotocol/sdk"), "no SDK");
  assert.ok(!src.includes('from "zod"'), "no zod");
  // No shell-built git command: must use execFileSync with structured args,
  // never execSync with a command string for git.
  assert.ok(!/execSync\s*\(\s*["'`]git /.test(src), "no shell-built git command string");
});

// ===== HYGIENE-01: clean source git status --porcelain byte-identical after real worktree =====
// (end-to-end through real createWorktree; lives here to keep all hygiene tests together,
//  but exercises isolation.js integration which is wired in Batch A GREEN.)

test("HYGIENE-01: clean source git status --porcelain byte-identical after real createWorktree (no .wao-worktrees pollution)", async () => {
  const { createWorktree, removeWorktree } = await import("../../src/isolation.js");
  const repo = makeTempRepo();
  try {
    const headBefore = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    const statusBefore = execSync("git status --porcelain", { cwd: repo, encoding: "utf8" });
    const wt = await createWorktree(repo, "run_smoke_hygiene");
    // Worktree + branch exist.
    assert.ok(existsSync(wt.path), "worktree created");
    assert.ok(existsSync(join(wt.path, "README.md")), "worktree has content");
    // Source HEAD unchanged.
    const headAfter = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    assert.equal(headAfter, headBefore, "source HEAD unchanged");
    // Source tracked/cached diff empty.
    const diff = execSync("git diff HEAD", { cwd: repo, encoding: "utf8" });
    assert.equal(diff, "", "no tracked diff in source");
    // Source git status --porcelain byte-identical and does NOT show .wao-worktrees/.
    const statusAfter = execSync("git status --porcelain", { cwd: repo, encoding: "utf8" });
    assert.equal(statusAfter, statusBefore, "git status --porcelain byte-identical");
    assert.ok(!statusAfter.includes(".wao-worktrees"), "git status does not show .wao-worktrees");
    // Cleanup the worktree (hygiene rule stays per spec §4.3).
    await removeWorktree(wt.path);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
