// src/application/mcpWorkspaceActivation.js
//
// M10 P0-1 Reframe: Project-scoped workspace activation for Codex host.
//
// WAO orchestrates the activation: prove workspace, compute the expected MCP
// server contract, delegate Codex config CRUD to the Codex CLI adapter, and
// own the .git/info/exclude protection block. WAO does NOT parse or write TOML.
//
// Architectural contract:
//   - Does NOT import src/commands/*, src/mcp/*, MCP SDK, or zod.
//   - Reuses proveWorkspace from workspaceBinding.js (Git identity proof SSOT).
//   - Never reads the process working directory — cwd is always an explicit argument.
//   - Codex config I/O is delegated to src/hostAdapters/codexMcpConfig.js.
//
// Transaction contract (crash-safe ordering):
//   bind:  write exclude FIRST → codex mcp add → verify exact contract.
//          A crash after step 1 only leaves an extra ignore rule (harmless).
//          A crash after step 2 leaves both exclude + config (activation_incomplete,
//          re-bindable).
//   unbind: ALL preflight before mutation → codex mcp remove → verify absent →
//          remove exclude block.
//
// Ownership contract:
//   - "configured" requires BOTH exact server contract AND exact WAO-owned
//     exclude metadata. Neither alone is sufficient.
//   - An exact server without WAO exclude metadata is "unmanaged_exact_server"
//     — WAO never auto-claims or deletes it.

import {
  readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync,
  readdirSync, rmdirSync, lstatSync, realpathSync,
} from "node:fs";
import { join, dirname, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

import { proveWorkspace, proveWorkspaceRoot } from "./workspaceBinding.js";
import { atomicWriteFileSync, removeFileSync } from "../atomicWriteSync.js";
import { waoMachineStateDir } from "../machineGatePaths.js";
import {
  codexMcpList,
  codexMcpGet,
  codexMcpAdd,
  codexMcpRemove,
} from "../hostAdapters/codexMcpConfig.js";

// TD-191① / 决定 0043：宿主闭集从 hostDescriptors 派生（唯一权威），不再手写字面量。
// 含义随三能力矩阵分化：autoBind 宿主（codex）真写配置；snippet-only 宿主
// （claude-code 等）mcp bind emit 精确片段而非拒绝——"输出片段"不等于"绑定成功"。
import { HOST_DESCRIPTORS, HOST_DESCRIPTOR_IDS, findHostDescriptor } from "../hostAdapters/hostDescriptors.js";
// 决定 0066：宿主注册状态只读探测（snippet-only 宿主的 status 不再是 not_applicable）。
import { probeHostRegistration, describeStdioEntry } from "../hostAdapters/hostRegistrationProbe.js";
// 片段构造与宿主示例行复用 onboarding 的单一派生（TD-191① 验收判据：消灭第二清单）。
import { buildMcpSnippet, buildHostExamples } from "./onboarding.js";
// b158a 修复二：默认注册表路径的单一出处。
import { pairedDefaultRegistryPath } from "../registry.js";

// ── Constants ────────────────────────────────────────────────────────────────

const SUPPORTED_HOSTS = HOST_DESCRIPTOR_IDS;

const EXCLUDE_MARKER_BEGIN = "# >>> WAO MANAGED (mcp workspace activation v1) >>>";
const EXCLUDE_MARKER_END = "# <<< WAO MANAGED (mcp workspace activation v1) <<<";

// Derive WAO repo root from this module's location.
// src/application/ → ../.. = repo root.
const _MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(_MODULE_DIR, "..", "..");

function shimPath() { return join(REPO_ROOT, "scripts", "wao-node.cjs"); }
function stdioPath() { return join(REPO_ROOT, "src", "mcp", "stdio.js"); }
// b158a 修复二：本安装的默认注册表只有一个出处（pairedDefaultRegistryPath）；
// 不再写死 config/agents.json——Owner 改 config/default.json 的 registry 后，
// workspace activation 写出的绑定与实际默认一致。
function registryPath() { return pairedDefaultRegistryPath(REPO_ROOT); }
function runDirPath() { return join(REPO_ROOT, "runs"); }

// ── Skill next step（bind 三条路共用的下一步文案；一个小函数产出，别处不手写）──

/**
 * 接好 MCP 之后的新用户缺口：MCP 工具在、SKILL.md 操作手册不在。bind 的每条
 * 输出路都带一句下一步（nextStep 字段），把"装技能"指到 skill link：
 *   - 表内宿主有核实的技能事实（skillSlot 或 skillManual）→ 给 skill link 命令
 *     （antigravity 的 link 打印 skills.json 手工条目，同一命令两种形态）；
 *   - 没有任何技能事实的宿主（表内其余 + 表外）→ 按该宿主文档装，目标=本检出根。
 */
function skillNextStep(host) {
  const descriptor = findHostDescriptor(host);
  if (descriptor && (descriptor.skillSlot || descriptor.skillManual)) {
    return `NEXT: install the WAO skill (SKILL.md) so a Lead running in ${host} can see it: ` +
      `npm run cli -- skill link --host ${host} — preview first, then add --apply.`;
  }
  return `NEXT: install the WAO skill (SKILL.md) into ${host} per ${host}'s own docs — ` +
    `the skill target is this WAO checkout: ${REPO_ROOT}.`;
}

// ── Expected server contract ─────────────────────────────────────────────────

/**
 * Compute the exact MCP server contract WAO expects in the Codex config.
 * The args array order and values are precise — any deviation is a conflict.
 */
function expectedServerContract(canonicalRoot) {
  const args = [
    shimPath(),
    stdioPath(),
    "--registry", registryPath(),
    "--run-dir", runDirPath(),
    "--workspace-root", canonicalRoot,
  ];
  return {
    version: 1,
    name: "wao",
    enabled: true,
    transport: {
      type: "stdio",
      command: process.execPath,
      args,
      cwd: null,
      env: null,
      env_vars: [],
    },
    workspaceRoot: canonicalRoot,
  };
}

/**
 * Compute a digest of the expected server contract for ownership verification.
 * Covers the full normalized contract. This digest is stored in the exclude
 * block and verified on every status/bind/unbind to detect drift.
 */
function contractDigest(expected) {
  const text = JSON.stringify(expected);
  return createHash("sha256").update(text, "utf8").digest("hex").substring(0, 16);
}

/**
 * Build the exact exclude ownership block content.
 * Includes: the ignore rule + a digest of the expected server contract.
 */
function buildExcludeBlock(expected) {
  const digest = contractDigest(expected);
  return [
    EXCLUDE_MARKER_BEGIN,
    "/.codex/config.toml",
    `# digest: ${digest}`,
    EXCLUDE_MARKER_END,
  ].join("\n") + "\n";
}

// ── Exact server matching (nested JSON) ──────────────────────────────────────

/**
 * Check if a Codex server object exactly matches the expected contract.
 *
 * Per CTO correction: ALL execution-behavior fields must match precisely:
 *   - transport fields must equal expected.transport
 *   - transport.cwd must be null
 *   - transport.env must be null
 *   - transport.env_vars must be empty array []
 *   - name must match
 *   - enabled must be true
 *
 * Extra fields that don't affect execution (timeout, auth_status) are allowed.
 */
function serverMatchesExpected(server, expected) {
  if (!server) return false;
  if (server.name !== expected.name) return false;
  if (server.enabled !== expected.enabled) return false;
  const t = server.transport;
  if (!t) return false;
  const expectedTransport = expected.transport;
  if (t.type !== expectedTransport.type) return false;
  if (t.command !== expectedTransport.command) return false;
  // Args: exact array equality
  if (!Array.isArray(t.args)) return false;
  if (t.args.length !== expectedTransport.args.length) return false;
  for (let i = 0; i < expectedTransport.args.length; i++) {
    if (t.args[i] !== expectedTransport.args[i]) return false;
  }
  // cwd must be null (no working directory override)
  if (t.cwd !== expectedTransport.cwd) return false;
  // env must be null (no extra env vars injected by Codex config)
  if (t.env !== expectedTransport.env) return false;
  // env_vars must be empty (no env var names declared)
  if (!Array.isArray(t.env_vars) || t.env_vars.length !== expectedTransport.env_vars.length) {
    return false;
  }
  return true;
}

/**
 * Check if a Codex server has name "wao" but does NOT match the expected contract.
 * This distinguishes "our exact server" from "someone else's wao server".
 */
function isDifferentWaoServer(server, expected) {
  if (!server) return false;
  if (server.name !== "wao") return false;
  return !serverMatchesExpected(server, expected);
}

// ── Git helpers ──────────────────────────────────────────────────────────────

function getGitDir(projectDir) {
  let raw;
  try {
    raw = execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
      cwd: projectDir, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
    }).trim();
  } catch {
    raw = execFileSync("git", ["rev-parse", "--git-dir"], {
      cwd: projectDir, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
    }).trim();
  }
  if (!raw.match(/^[A-Za-z]:[\\/]/) && !raw.startsWith("/")) {
    return resolve(projectDir, raw);
  }
  return raw;
}

function isConfigTracked(projectDir) {
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", ".codex/config.toml"], {
      cwd: projectDir, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
    });
    return true;
  } catch {
    return false;
  }
}

// ── Paths ────────────────────────────────────────────────────────────────────

function codexHomePath(canonicalRoot) { return join(canonicalRoot, ".codex"); }
function codexConfigPath(canonicalRoot) { return join(canonicalRoot, ".codex", "config.toml"); }
function excludePath(gitDir) { return join(gitDir, "info", "exclude"); }

function pathsEqual(a, b) {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function assertLocalCodexPaths(canonicalRoot) {
  const codexHome = codexHomePath(canonicalRoot);
  if (!existsSync(codexHome)) return;
  const homeStat = lstatSync(codexHome);
  if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
    throw new Error("unsafe codex home: .codex must be a local directory, not a link");
  }
  if (!pathsEqual(realpathSync.native(codexHome), codexHome)) {
    throw new Error("unsafe codex home: resolved path escapes the workspace");
  }
  const configPath = codexConfigPath(canonicalRoot);
  if (!existsSync(configPath)) return;
  const configStat = lstatSync(configPath);
  if (configStat.isSymbolicLink() || !configStat.isFile()) {
    throw new Error("unsafe config link: .codex/config.toml must be a local regular file");
  }
  if (!pathsEqual(realpathSync.native(configPath), configPath)) {
    throw new Error("unsafe config link: resolved path escapes the workspace");
  }
}

// ── Exclude block management (byte-offset operations) ────────────────────────

/**
 * Find marker line offsets in content. Returns positions for exactly 1 begin + 1 end.
 * Throws on duplicate/nested/single-sided markers.
 */
function findExcludeBlock(content) {
  const lines = content.split("\n");
  let beginCount = 0, endCount = 0;
  let beginIdx = -1, endIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === EXCLUDE_MARKER_BEGIN) { beginCount++; beginIdx = i; }
    if (t === EXCLUDE_MARKER_END) { endCount++; endIdx = i; }
  }
  if (beginCount === 0 && endCount === 0) return null;
  if (beginCount !== 1 || endCount !== 1) {
    throw new Error(`exclude markers corrupted: ${beginCount} begin + ${endCount} end`);
  }
  if (endIdx <= beginIdx) throw new Error("exclude markers corrupted: end before begin");
  // Return byte offsets into the original content string
  let beginOffset = 0;
  for (let i = 0; i < beginIdx; i++) beginOffset += lines[i].length + 1; // +1 for \n
  let endOffset = beginOffset;
  for (let i = beginIdx; i <= endIdx; i++) endOffset += lines[i].length + 1;
  return { beginOffset, endOffset, lines: lines.slice(beginIdx, endIdx + 1) };
}

/**
 * Verify an exclude block has exact expected content: rule + digest.
 * Returns true only if every line matches precisely.
 */
function excludeBlockMatches(blockLines, expected) {
  const expectedBlock = buildExcludeBlock(expected);
  const actual = blockLines.join("\n") + "\n";
  return actual === expectedBlock;
}

/**
 * Read the exclude file content as string (or null if not exists).
 */
function readExcludeStr(gitDir) {
  const p = excludePath(gitDir);
  if (!existsSync(p)) return null;
  return readFileSync(p, "utf8");
}

// ── Snapshot / rollback ──────────────────────────────────────────────────────

function snapshotFile(filePath) {
  if (!existsSync(filePath)) return { path: filePath, exists: false, bytes: null };
  return { path: filePath, exists: true, bytes: readFileSync(filePath) };
}

/**
 * Restore a file from snapshot: an originally absent file is removed, an existing one
 * atomically rewritten. A file already gone counts as removed; every other error throws.
 */
function restoreFile(snap) {
  if (!snap.exists) {
    removeFileSync(snap.path);
    return;
  }
  // Atomic restore: write to temp + rename
  atomicWriteFileSync(snap.path, snap.bytes);
}

/**
 * Rollback multiple snapshots. If any restore fails, wraps original error
 * in cleanup_failed with the original failure code/message preserved.
 */
function rollback(snapshots, originalReason, removeEmptyDirs = []) {
  const errors = [];
  for (const snap of snapshots) {
    try {
      restoreFile(snap);
    } catch (err) {
      errors.push(`${snap.path}: ${err.message}`);
    }
  }
  for (const dir of removeEmptyDirs) {
    try {
      if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
    } catch (err) {
      errors.push(`${dir}: ${err.message}`);
    }
  }
  if (errors.length > 0) {
    throw new Error(
      `cleanup_failed: ${originalReason} — restoration incomplete: ${errors.join("; ")}`,
    );
  }
}

// ── Default hooks (DI for testing) ───────────────────────────────────────────

function defaultHooks() {
  return {
    codexList: (opts) => codexMcpList(opts),
    codexGet: (opts) => codexMcpGet(opts),
    codexAdd: (opts) => codexMcpAdd(opts),
    codexRemove: (opts) => codexMcpRemove(opts),
    writeExclude: (gitDir, content) => {
      const infoDir = join(gitDir, "info");
      if (!existsSync(infoDir)) mkdirSync(infoDir, { recursive: true });
      atomicWriteFileSync(excludePath(gitDir), content);
    },
    readExclude: (gitDir) => readExcludeStr(gitDir),
  };
}

// ── Status classification ────────────────────────────────────────────────────

/**
 * Classify the current activation state.
 *
 * State logic (unified exclude semantics — no managed_modified):
 *   1. codexList → find "wao" server
 *   2. exclude block → check existence + exact content
 *
 * Combinations:
 *   exact server + exact exclude       → configured
 *   exact server + no/different exclude → unmanaged_exact_server
 *   exact server + exclude damaged     → exclude_missing_or_modified
 *   different wao server               → external_conflict
 *   no server + exact exclude          → activation_incomplete
 *   no server + no exclude             → not_configured
 *   no server + exclude damaged        → exclude_missing_or_modified
 *   codex unavailable                   → codex_cli_unavailable
 */
async function classifyState(h, canonicalRoot, expected) {
  const codexHome = codexHomePath(canonicalRoot);
  assertLocalCodexPaths(canonicalRoot);

  // 1. Check server via list (authoritative existence check)
  let servers;
  try {
    servers = await h.codexList({ codexHome });
  } catch {
    return { status: "codex_cli_unavailable" };
  }
  const waoServer = servers.find((s) => s.name === "wao");
  const hasExactServer = waoServer && serverMatchesExpected(waoServer, expected);
  const hasDifferentWao = waoServer && isDifferentWaoServer(waoServer, expected);

  // 2. Check exclude block
  const gitDir = getGitDir(canonicalRoot);
  const excludeContent = h.readExclude(gitDir);
  let excludeBlock = null;
  let excludeDamaged = false;
  if (excludeContent) {
    try {
      excludeBlock = findExcludeBlock(excludeContent);
      if (excludeBlock && !excludeBlockMatches(excludeBlock.lines, expected)) {
        excludeDamaged = true; // exists but content doesn't match
      }
    } catch {
      excludeDamaged = true; // markers corrupted
    }
  }

  // 3. Classify
  if (hasDifferentWao) {
    return { status: "external_conflict", hasServer: true };
  }
  if (excludeDamaged) {
    return { status: "exclude_missing_or_modified", hasServer: !!waoServer };
  }
  if (hasExactServer && excludeBlock) {
    return { status: "configured", hasServer: true, hasExclude: true };
  }
  if (hasExactServer && !excludeBlock) {
    return { status: "unmanaged_exact_server", hasServer: true };
  }
  if (!waoServer && excludeBlock) {
    return { status: "activation_incomplete", hasExclude: true };
  }
  return { status: "not_configured" };
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Bind a project as a WAO workspace for the specified host.
 *
 * Ordering (crash-safe):
 *   1. prove + tracked + classify preflight (all before mutation)
 *   2. snapshot config + exclude
 *   3. write exclude ownership block (crash → only extra ignore)
 *   4. codex mcp add
 *   5. codex mcp get verify exact contract
 *   6. failure → rollback both
 */
export async function bindWorkspace({ host, cwd, hooks }) {
  if (typeof host !== "string" || host.length === 0) {
    throw new Error(`unsupported host: ${host} (known hosts: ${SUPPORTED_HOSTS.join(", ")})`);
  }
  // 决定 0066（修订 0043 第 2 条的 bind 面）：表外宿主不再只得到拒绝——emit 通用
  // stdio 片段。command/args 是宿主中立事实，不是格式猜测；该宿主的配置语法与
  // 是否加载 WAO 一概未核实，输出必须明说（零写入，同 snippet 模式）。
  if (!SUPPORTED_HOSTS.includes(host)) {
    const generic = buildMcpSnippet({ installRoot: REPO_ROOT });
    return {
      bound: false,
      mode: "generic-snippet",
      host,
      hostKnown: false,
      hostVerified: false,
      knownHosts: SUPPORTED_HOSTS,
      stdio: generic.mcpServers.wao,
      snippet: { configShape: "mcpServers", ...generic },
      nextStep: skillNextStep(host),
      note:
        `GENERIC SNIPPET — NOT BOUND, FORMAT NOT VERIFIED FOR ${host}: ${host} is not in WAO's host table ` +
        `(known hosts: ${SUPPORTED_HOSTS.join(", ")}). Register a stdio MCP server named "wao" with the command/args above ` +
        `in ${host}'s own MCP config syntax (the mcpServers JSON shape is the common one), then start a new session. ` +
        `WAO cannot probe this host: mcp status will not be able to confirm the registration.`,
    };
  }
  // snippet-only 宿主：emit 精确注册片段，零写入（TD-191①）。cwd 不参与——
  // 片段只含安装根路径，与目标项目无关；不做 workspace 证明、不碰任何配置。
  const descriptor = findHostDescriptor(host);
  if (descriptor && !descriptor.autoBind) {
    // 片段按宿主形态渲染（决定 0043）：mcpServers 宿主 vs zcode 插件包形态。
    const entry = buildMcpSnippet({ installRoot: REPO_ROOT }).mcpServers.wao;
    const snippet = descriptor.renderSnippet(entry);
    const example = buildHostExamples(buildMcpSnippet({ installRoot: REPO_ROOT })).find((e) => e.host === host) ?? null;
    return {
      bound: false,
      mode: "snippet",
      host,
      hostLabel: descriptor.label,
      hostVerified: descriptor.hostVerified,
      snippet,
      example,
      nextStep: skillNextStep(host),
      // 决定 0066：文件式注册的宿主给出要并入的配置文件位置（有注册子命令的宿主无此字段）。
      ...(descriptor.configHint ? { configFile: descriptor.configHint } : {}),
      note:
        `SNIPPET GENERATED — NOT BOUND: WAO never writes ${host} config. ` +
        `Paste the snippet into ${host}'s MCP config (or run the example command), then restart ${host}. ` +
        `Check the result with: mcp status --host ${host}`,
    };
  }
  if (typeof cwd !== "string" || cwd.length === 0) {
    throw new Error("workspace: cwd must be a non-empty string");
  }
  const resolvedCwd = resolve(cwd);
  if (!resolvedCwd.match(/^[A-Za-z]:[\\/]/) && !resolvedCwd.startsWith("/")) {
    throw new Error("workspace: cwd must be an absolute path");
  }

  const h = { ...defaultHooks(), ...hooks };

  // 1. Prove workspace
  const proof = proveWorkspace(cwd);
  const canonicalRoot = proof.root;
  const expected = expectedServerContract(canonicalRoot);
  assertLocalCodexPaths(canonicalRoot);

  // 2. Fail-closed: tracked config
  if (isConfigTracked(canonicalRoot)) {
    throw new Error(".codex/config.toml is tracked by Git — refuse to modify (fail-closed)");
  }

  // 3. Classify current state (preflight — no mutation)
  const state = await classifyState(h, canonicalRoot, expected);
  if (state.status === "external_conflict") {
    throw new Error("conflict: a different [mcp_servers.wao] exists — remove it manually first");
  }
  if (state.status === "exclude_missing_or_modified") {
    throw new Error(
      "exclude ownership block is missing or damaged — run mcp unbind to clean up, then mcp bind",
    );
  }
  if (state.status === "configured") {
    // Idempotent — already fully configured
    return {
      bound: true, host, workspaceRoot: canonicalRoot, status: "configured",
      gitHead: proof.gitHead, dirty: proof.dirty,
      nextStep: skillNextStep(host),
    };
  }
  // activation_incomplete, not_configured, unmanaged_exact_server, codex_cli_unavailable
  if (state.status === "codex_cli_unavailable") {
    throw new Error("codex_cli_unavailable: codex CLI not found or not functional");
  }
  if (state.status === "unmanaged_exact_server") {
    throw new Error(
      "unmanaged_exact_server: exact wao server exists but no WAO ownership metadata — " +
      "remove it manually (codex mcp remove wao) and run mcp bind again",
    );
  }

  // 4. Snapshot for rollback
  const gitDir = getGitDir(canonicalRoot);
  const codexHome = codexHomePath(canonicalRoot);
  const configPath = codexConfigPath(canonicalRoot);
  const codexHomeExisted = existsSync(codexHome);
  const configSnap = snapshotFile(configPath);
  const excludeSnap = snapshotFile(excludePath(gitDir));
  const snapshots = [configSnap, excludeSnap];
  const cleanupDirs = codexHomeExisted ? [] : [codexHome];

  // 5. Write exclude block FIRST (crash → only extra ignore, no config exposure)
  const excludeContent = excludeSnap.exists ? excludeSnap.bytes.toString("utf8") : "";
  let existingExcludeBlock = null;
  if (excludeContent) {
    try { existingExcludeBlock = findExcludeBlock(excludeContent); } catch { /* damaged, will append */ }
  }
  const block = buildExcludeBlock(expected);
  let newExcludeContent;
  if (existingExcludeBlock) {
    newExcludeContent = excludeContent.substring(0, existingExcludeBlock.beginOffset) +
      block + excludeContent.substring(existingExcludeBlock.endOffset);
  } else {
    newExcludeContent = excludeContent.length === 0 ? block : excludeContent + "\n" + block;
  }
  try {
    h.writeExclude(gitDir, newExcludeContent);
  } catch (err) {
    rollback(snapshots, `exclude write failed: ${err.message}`, cleanupDirs);
    throw new Error(`exclude write failed: ${err.message}`);
  }
  try {
    if (h.readExclude(gitDir) !== newExcludeContent) {
      throw new Error("written bytes do not match expected ownership block");
    }
  } catch (err) {
    rollback(snapshots, `exclude verify failed: ${err.message}`, cleanupDirs);
    throw new Error(`exclude verify failed: ${err.message}`);
  }

  // 6. codex mcp add
  try {
    if (!existsSync(codexHome)) mkdirSync(codexHome, { recursive: true });
    assertLocalCodexPaths(canonicalRoot);
    await h.codexAdd({
      codexHome,
      name: expected.name,
      command: expected.transport.command,
      args: expected.transport.args,
    });
  } catch (err) {
    rollback(snapshots, `codex mcp add failed: ${err.message}`, cleanupDirs);
    throw new Error(`codex mcp add failed: ${err.message}`);
  }

  // 7. Verify exact server contract via get
  let added;
  try {
    assertLocalCodexPaths(canonicalRoot);
    added = await h.codexGet({ codexHome, name: expected.name });
  } catch (err) {
    rollback(snapshots, `codex mcp get verify failed: ${err.message}`, cleanupDirs);
    throw new Error(`verify failed after add: ${err.message}`);
  }
  if (!serverMatchesExpected(added, expected)) {
    rollback(snapshots, "server contract mismatch after add", cleanupDirs);
    throw new Error("server contract mismatch after add — rolled back");
  }
  let finalState;
  try {
    finalState = await classifyState(h, canonicalRoot, expected);
  } catch (err) {
    rollback(snapshots, `final state verification failed: ${err.message}`, cleanupDirs);
    throw new Error(`final state verification failed after bind: ${err.message}`);
  }
  if (finalState.status !== "configured") {
    rollback(snapshots, `final state verification failed: ${finalState.status}`, cleanupDirs);
    throw new Error(`final state verification failed after bind: ${finalState.status}`);
  }

  return {
    bound: true, host, workspaceRoot: canonicalRoot, status: "configured",
    gitHead: proof.gitHead, dirty: proof.dirty,
    nextStep: skillNextStep(host),
  };
}

/**
 * Query the workspace binding status.
 * Runs proveWorkspaceRoot (canonical proof, not just string matching).
 */
export async function statusWorkspace({ host, cwd, hooks, probe, includeUserRegistration = false }) {
  if (!SUPPORTED_HOSTS.includes(host)) {
    return {
      bound: false,
      host,
      status: "unsupported_host",
      // 决定 0066：表外宿主如实说明"查不了"与去哪看，而不是只给一个状态码。
      note: `${host} is not in WAO's host table (known hosts: ${SUPPORTED_HOSTS.join(", ")}); WAO has no probe for it. Look for a "wao" entry in ${host}'s own MCP config. mcp bind --host ${host} prints a generic stdio snippet.`,
    };
  }
  // snippet-only 宿主：WAO 从不写其配置（bound 恒 false），但决定 0066 起只读探测
  // 宿主自己的配置，如实回答注册状态（0043 第 3 条的 not_applicable 由此取代）。
  const statusDescriptor = findHostDescriptor(host);
  if (statusDescriptor && !statusDescriptor.autoBind) {
    const probed = probeHostRegistration(host, { expectedStdio: stdioPath(), cwd, ...probe });
    const state = probed?.state ?? "unknown";
    return {
      bound: false,
      host,
      mode: "snippet-only",
      status: state,
      registered: state === "unknown" ? null : state !== "not_registered",
      hostVerified: statusDescriptor.hostVerified,
      sources: probed?.sources ?? [],
      note: registrationNote(host, state),
    };
  }

  const h = { ...defaultHooks(), ...hooks };
  // 决定 0066：codex 的用户级注册（~/.codex 或 $CODEX_HOME）与项目级绑定是两层——
  // 项目未绑定但用户级已注册时，Lead 在 codex 里照样有 WAO 工具。仅在调用方显式
  // 要求时探测（CLI 面要；库调用默认不碰用户家目录）。只读：codex mcp list --json。
  const userRegistration = includeUserRegistration ? await codexUserRegistration(h) : undefined;
  const withUser = (result) => (userRegistration ? { ...result, userRegistration } : result);

  let canonicalRoot;
  try {
    // status 只读 root；dirty 不参与（TD-138：省一次 git status）。
    const proof = proveWorkspaceRoot(cwd);
    canonicalRoot = proof.root;
  } catch (err) {
    return withUser({ bound: false, host, status: "invalid_workspace", error: err.message });
  }
  try {
    assertLocalCodexPaths(canonicalRoot);
  } catch (err) {
    return withUser({ bound: false, host, status: "unsafe_codex_home", error: err.message });
  }

  if (isConfigTracked(canonicalRoot)) {
    return withUser({ bound: false, host, status: "tracked_config" });
  }

  const expected = expectedServerContract(canonicalRoot);
  let state;
  try {
    state = await classifyState(h, canonicalRoot, expected);
  } catch (err) {
    return withUser({ bound: false, host, status: "unsafe_codex_home", error: err.message });
  }

  return withUser({
    bound: state.status === "configured",
    host,
    status: state.status,
    workspaceRoot: state.status === "configured" ? canonicalRoot : undefined,
    configPath: state.status === "configured" ? codexConfigPath(canonicalRoot) : undefined,
  });
}

// ── 决定 0066：宿主注册状态（只读）────────────────────────────────────────────

function registrationNote(host, state) {
  if (state === "registered") {
    return `A "wao" MCP entry pointing at this WAO install is present in ${host}'s config. Registered is not the same as loaded: ${host} picks it up in a new session.`;
  }
  if (state === "registered_other_target") {
    return `A "wao" MCP entry exists in ${host}'s config but points at a different WAO install than this one (${REPO_ROOT}).`;
  }
  if (state === "not_registered") {
    return `No "wao" MCP entry in ${host}'s config — a Lead running in ${host} has no WAO MCP tools. Register with: mcp bind --host ${host}`;
  }
  return `Could not read ${host}'s MCP config (see sources) — registration state unknown, not assumed.`;
}

/** codex 用户级注册（$CODEX_HOME 或 ~/.codex）：经 codex CLI 只读列出，不解析 TOML。 */
async function codexUserRegistration(h) {
  const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  let servers;
  try {
    servers = await (h.codexUserList ?? h.codexList)({ codexHome });
  } catch {
    return { state: "unknown", sources: [{ scope: "user", path: codexHome, state: "unknown", detail: "codex_cli_unavailable" }] };
  }
  const wao = servers.find((s) => s.name === "wao");
  const { state, detail } = wao
    ? describeStdioEntry({ command: wao.transport?.command, args: wao.transport?.args, enabled: wao.enabled }, stdioPath())
    : { state: "not_registered" };
  return { state, sources: [{ scope: "user", path: codexHome, state, entryPresent: Boolean(wao), effective: true, ...(detail ? { detail } : {}) }] };
}

/**
 * 某宿主上 WAO MCP 的注册状态（REGISTRATION_STATES 四态）——**注册判定的唯一实现**：
 *   - 文件式宿主：hostRegistrationProbe 的只读文件探测；
 *   - autoBind 宿主（按描述符判，不写死某家）：项目级绑定（本检出的 exact
 *     contract）→ registered；否则如实保留用户级的 registered /
 *     registered_other_target——不把"指向别处"并成"已注册"（statusAllHosts 把
 *     两者都算已注册，行为不变；要区分指向的消费方用精确态）。合并逻辑只写在
 *     这里，statusAllHosts 与 doctor 缺省探测都经本函数取值，不写第二份合并。
 * 未知宿主 / 探测抛错 → "unknown"，绝不折算成未注册。
 * @param {string} hostId
 * @param {{cwd?: string, home?: string, io?: object, env?: object, platform?: string,
 *          hooks?: object, statusResult?: object}} [input]
 *   statusResult：调用方已就位的 statusWorkspace 结果（statusAllHosts 复用同一份，
 *   免得 autoBind 宿主被探测两次）。
 * @returns {Promise<"registered"|"registered_other_target"|"not_registered"|"unknown">}
 */
export async function hostRegistrationState(hostId, { cwd, home, io, env, platform, hooks, statusResult } = {}) {
  const descriptor = findHostDescriptor(hostId);
  if (!descriptor) return "unknown";
  const probeOpts = {
    ...(io !== undefined ? { io } : {}),
    ...(home !== undefined ? { home } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(platform !== undefined ? { platform } : {}),
  };
  if (!descriptor.autoBind) {
    const probed = probeHostRegistration(hostId, { expectedStdio: stdioPath(), cwd, ...probeOpts });
    return probed?.state ?? "unknown";
  }
  try {
    const st = statusResult ?? await statusWorkspace({ host: hostId, cwd, hooks, includeUserRegistration: true, probe: probeOpts });
    // 项目级绑定是本检出的 exact contract → registered；否则如实保留用户级的
    // registered / registered_other_target（statusAllHosts 把两者都算已注册，行为
    // 不变；消费方要区分"指向本检出"时——如 doctor 的缺槽位 WARN——用精确态）。
    if (st.bound) return "registered";
    const user = st.userRegistration?.state;
    if (user === "registered") return "registered";
    if (user === "registered_other_target") return "registered_other_target";
    return user === "not_registered" ? "not_registered" : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * 全宿主一览（`mcp status` 不带 --host）：逐个描述符给出注册状态。registered 列
 * 与 doctor 缺省探测同源（hostRegistrationState）；codex 行的 status/userRegistration
 * 仍来自这次 statusWorkspace（经 statusResult 复用，不二次探测）。
 */
export async function statusAllHosts({ cwd, hooks, probe, env = process.env }) {
  const hosts = [];
  for (const d of HOST_DESCRIPTORS) {
    const st = await statusWorkspace({ host: d.id, cwd, hooks, probe, includeUserRegistration: true });
    const state = await hostRegistrationState(d.id, { cwd, hooks, statusResult: st, ...(probe ?? {}) });
    hosts.push({
      host: d.id,
      label: d.label,
      hostVerified: d.hostVerified,
      registered: state === "unknown" ? null : state !== "not_registered",
      status: st.status,
      ...(st.userRegistration ? { userRegistration: st.userRegistration.state } : {}),
    });
  }
  return { installRoot: REPO_ROOT, detectedHost: detectHostFromEnv(env), hosts };
}

/** 本 CLI 进程是否运行在某个宿主会话里（仅按描述符里真机核实过的 detectEnv 判）。 */
export function detectHostFromEnv(env = process.env) {
  const hit = HOST_DESCRIPTORS.find((d) => (d.detectEnv ?? []).some((name) => env[name]));
  return hit ? hit.id : null;
}

/**
 * 派发 advisory（决定 0066）：CLI 派发发生在某个可识别的宿主会话里、而该宿主上
 * WAO 的 MCP 没注册时，给一行 stderr 提示——Lead 被明确告知 MCP 工具在这个宿主
 * 上不可用（命令行是合法通道，这不是违规告警）。
 *
 * 警报疲劳纪律（0042 教训）：**每个宿主会话、每个项目目录只判一次**。去重键 =
 * 宿主 + 会话（描述符 sessionEnv 的值，没有则按 UTC 日）+ 派发目录；每个键一个
 * 标记文件，用独占创建（wx）落盘——并发派发里只有抢到标记的那个进程出行，多个
 * 会话交替派发互不覆盖（复审 sol 席：单文件"最近一个会话键"的做法在这两种情形
 * 下都会重复提示）。换项目目录会重新判定（注册状态可能因 local/项目级配置而不同）。
 * fail-open：识别不出宿主/探测抛错/状态 unknown → null 且不落标记（下次再判）；
 * 标记写不了（非 EEXIST）→ 不去重、照常判定。标记文件名是哈希，不含会话 id；
 * 7 天前的标记在落新标记时顺手清掉。
 * @returns {string|null}
 */
export function renderMcpHostAdvisory({ env = process.env, cwd, probe, stateDir, now = () => new Date() } = {}) {
  try {
    const host = detectHostFromEnv(env);
    if (!host) return null;
    const sessionVar = (findHostDescriptor(host)?.sessionEnv ?? []).find((n) => typeof env[n] === "string" && env[n].length > 0);
    const session = sessionVar ? `${sessionVar}=${env[sessionVar]}` : `day=${now().toISOString().slice(0, 10)}`;
    const project = String(cwd ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const key = createHash("sha256").update(`${host}\n${session}\n${project}`).digest("hex").slice(0, 24);
    const dir = join(stateDir ?? waoMachineStateDir({ env, windowsFallback: tmpdir() }), "mcp-host-advisory");
    const marker = join(dir, `${key}.seen`);
    if (existsSync(marker)) return null;
    const probed = probeHostRegistration(host, { expectedStdio: stdioPath(), cwd, env, ...probe });
    if (!probed || probed.state === "unknown") return null;
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(marker, "", { flag: "wx" });
      pruneAdvisoryMarkers(dir, now().getTime());
    } catch (err) {
      if (err?.code === "EEXIST") return null; // 另一个并发派发刚判过——由它出行
    }
    if (probed.state !== "not_registered") return null;
    return `[wao] advisory: this is a ${host} session and WAO's MCP is not registered for it — MCP tools are unavailable here (the CLI works). Register: wao mcp bind --host ${host} · check: wao mcp status --host ${host} (shown once per session and project)`;
  } catch {
    return null;
  }
}

const ADVISORY_MARKER_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** 清掉过期的去重标记（best-effort；任何失败都忽略）。 */
function pruneAdvisoryMarkers(dir, nowMs) {
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".seen")) continue;
      const file = join(dir, name);
      try {
        if (nowMs - lstatSync(file).mtimeMs > ADVISORY_MARKER_MAX_AGE_MS) unlinkSync(file);
      } catch { /* 并发清理/占用：忽略 */ }
    }
  } catch { /* 目录读不了：忽略 */ }
}

/**
 * Remove the WAO workspace binding.
 *
 * ALL preflight before any mutation:
 *   1. prove + exact server + exact exclude preflight
 *   2. snapshot
 *   3. codex mcp remove
 *   4. verify absent via list
 *   5. remove exclude block
 *   6. failure → rollback
 */
export async function unbindWorkspace({ host, cwd, hooks }) {
  if (!SUPPORTED_HOSTS.includes(host)) {
    throw new Error(`unsupported host: ${host} (known hosts: ${SUPPORTED_HOSTS.join(", ")})`);
  }
  // snippet-only 宿主（TD-191①）：零写入 ⇒ 零解绑；显式说明而非报错。
  const unbindDescriptor = findHostDescriptor(host);
  if (unbindDescriptor && !unbindDescriptor.autoBind) {
    return {
      bound: false,
      host,
      mode: "snippet-only",
      status: "nothing_to_unbind",
      note: `${host} is a snippet-only host: WAO never wrote its config, so there is nothing to unbind. Remove the wao entry from ${host}'s own config if present.`,
    };
  }

  const h = { ...defaultHooks(), ...hooks };

  // 1. Prove workspace（unbind 只读 root；dirty 不参与——TD-138：省一次 git status）
  const proof = proveWorkspaceRoot(cwd);
  const canonicalRoot = proof.root;
  const expected = expectedServerContract(canonicalRoot);
  assertLocalCodexPaths(canonicalRoot);
  const gitDir = getGitDir(canonicalRoot);
  const codexHome = codexHomePath(canonicalRoot);

  if (isConfigTracked(canonicalRoot)) {
    throw new Error(".codex/config.toml is tracked by Git — refuse to modify (fail-closed)");
  }

  // 2. Classify state (preflight — all checks before mutation)
  const state = await classifyState(h, canonicalRoot, expected);
  if (state.status === "not_configured") {
    return { unbound: true, status: "already_unbound" };
  }
  if (state.status === "external_conflict") {
    throw new Error(
      "refuse to unbind: a different [mcp_servers.wao] exists — remove it manually",
    );
  }
  if (state.status === "unmanaged_exact_server") {
    throw new Error(
      "unmanaged_exact_server: exact wao server exists but no WAO ownership metadata — " +
      "remove it manually (codex mcp remove wao) before unbind",
    );
  }
  if (state.status === "exclude_missing_or_modified") {
    throw new Error(
      "refuse to unbind: exclude ownership block is missing or damaged — " +
      "inspect .git/info/exclude and .codex/config.toml manually before proceeding",
    );
  }
  // configured or activation_incomplete → proceed with unbind
  if (state.status === "codex_cli_unavailable") {
    throw new Error("codex_cli_unavailable: cannot verify or remove server");
  }

  // 3. Snapshot for rollback
  const configSnap = snapshotFile(codexConfigPath(canonicalRoot));
  const excludeSnap = snapshotFile(excludePath(gitDir));
  const snapshots = [configSnap, excludeSnap];

  // 4. Remove server if it exists
  if (state.hasServer) {
    try {
      assertLocalCodexPaths(canonicalRoot);
      await h.codexRemove({ codexHome, name: expected.name });
    } catch (err) {
      rollback(snapshots, `codex mcp remove failed: ${err.message}`);
      throw new Error(`codex mcp remove failed: ${err.message}`);
    }
    // 5. Verify server is absent
    let servers;
    try {
      assertLocalCodexPaths(canonicalRoot);
      servers = await h.codexList({ codexHome });
    } catch (err) {
      rollback(snapshots, `post-remove verify failed: ${err.message}`);
      throw new Error(`post-remove verify failed: ${err.message}`);
    }
    if (servers.some((s) => s.name === "wao")) {
      rollback(snapshots, "server still present after remove");
      throw new Error("server still present after remove — rolled back");
    }
  }

  // 6. Remove exclude block
  if (state.hasExclude || excludeSnap.exists) {
    const excludeContent = excludeSnap.exists ? excludeSnap.bytes.toString("utf8") : "";
    let existingBlock = null;
    if (excludeContent) {
      try { existingBlock = findExcludeBlock(excludeContent); } catch { /* damaged */ }
    }
    if (existingBlock) {
      const before = excludeContent.substring(0, existingBlock.beginOffset);
      const after = excludeContent.substring(existingBlock.endOffset);
      const newContent = before + after;
      try {
        if (newContent.trim().length === 0 && before.length === 0) {
          // Exclude file had only our block at the start
          h.writeExclude(gitDir, newContent.trim() + "\n");
        } else {
          h.writeExclude(gitDir, newContent);
        }
      } catch (err) {
        rollback(snapshots, `exclude remove failed: ${err.message}`);
        throw new Error(`exclude remove failed: ${err.message}`);
      }
      const expectedContent = newContent.trim().length === 0 && before.length === 0
        ? newContent.trim() + "\n"
        : newContent;
      try {
        if (h.readExclude(gitDir) !== expectedContent) {
          throw new Error("written bytes do not match expected exclude content");
        }
      } catch (err) {
        rollback(snapshots, `exclude verify failed after remove: ${err.message}`);
        throw new Error(`exclude verify failed after remove: ${err.message}`);
      }
    }
  }

  let finalState;
  try {
    finalState = await classifyState(h, canonicalRoot, expected);
  } catch (err) {
    rollback(snapshots, `final state verification failed: ${err.message}`);
    throw new Error(`final state verification failed after unbind: ${err.message}`);
  }
  if (finalState.status !== "not_configured") {
    rollback(snapshots, `final state verification failed: ${finalState.status}`);
    throw new Error(`final state verification failed after unbind: ${finalState.status}`);
  }

  return { unbound: true, status: "unbound" };
}

export { SUPPORTED_HOSTS };
