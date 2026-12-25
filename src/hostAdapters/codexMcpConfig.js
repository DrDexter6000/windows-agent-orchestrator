// src/hostAdapters/codexMcpConfig.js
//
// M10 P0-1 Reframe: Codex CLI owns Codex config.toml.
//
// This adapter delegates MCP server CRUD to the Codex CLI itself:
//   codex mcp add/get/remove/list --json
//
// WAO does NOT parse or write TOML. Codex's own parser/writer handles
// escaping, quoted keys, comments, and field semantics.
//
// Architectural contract:
//   - Does NOT import src/commands/*, src/mcp/*, src/application/*, MCP SDK, or zod.
//   - Uses execFileSync with structured argv — never shell strings.
//   - Child env only overrides CODEX_HOME; everything else inherits from process.env.
//   - Never runs `codex exec` or any model-invoking command.
//
// Isolation contract:
//   - codexHome is always provided by the caller. bind/unbind pass a project's
//     .codex/ (child-scoped); this module never WRITES ~/.codex/config.toml.
//   - The one user-level use is read-only: the registration probe (decision 0066)
//     passes the user-level home to codexMcpList to answer "is wao registered".
//   - stderr is captured (not mixed into errors) to avoid leaking internal paths.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { homedir } from "node:os";

let cachedCodexExecutable;

function canExecuteCodex(candidate) {
  try {
    execFileSync(candidate, ["--version"], {
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      timeout: 5000,
    });
    return true;
  } catch {
    return false;
  }
}

const NPM_ROOT_EXEC_OPTS = Object.freeze({
  encoding: "utf8",
  timeout: 3000,
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe"],
});

/** 只在给定 env 的 PATH 目录里找 npm 并取 `npm root -g`（node 直跑 npm-cli.js 或 exec npm，全程 shell:false）。 */
function defaultNpmGlobalRoot(env = process.env) {
  const pathValue = env?.PATH ?? env?.Path;
  if (typeof pathValue !== "string" || pathValue.length === 0) return null;
  for (const dir of pathValue.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const cliJs = join(dir, "node_modules", "npm", "bin", "npm-cli.js");
    const npmBin = join(dir, "npm");
    try {
      let out;
      if (existsSync(cliJs)) {
        out = execFileSync(process.execPath, [cliJs, "root", "-g"], NPM_ROOT_EXEC_OPTS);
      } else if (existsSync(npmBin)) {
        out = execFileSync(npmBin, ["root", "-g"], NPM_ROOT_EXEC_OPTS);
      } else {
        continue;
      }
      const root = String(out ?? "").trim();
      if (root) return root;
    } catch { /* 试下一个 PATH 目录 */ }
  }
  return null;
}

/** npm 全局 node_modules 根候选（去重，按优先级）：PATH 带 codex 的目录、npm_config_prefix、原有默认目录。 */
function windowsNpmNodeModulesRoots(env, exists) {
  const roots = [];
  const push = (root) => {
    if (typeof root === "string" && root.length > 0 && !roots.includes(root)) roots.push(root);
  };
  const pathValue = env.PATH ?? env.Path;
  if (typeof pathValue === "string") {
    for (const dir of pathValue.split(delimiter)) {
      if (!dir || !isAbsolute(dir)) continue;
      if (exists(join(dir, "codex.cmd")) || exists(join(dir, "codex"))) push(join(dir, "node_modules"));
    }
  }
  for (const prefix of [env.npm_config_prefix, env.NPM_CONFIG_PREFIX]) {
    if (typeof prefix === "string" && prefix.length > 0) push(join(prefix, "node_modules"));
  }
  for (const base of [env.APPDATA, env.LOCALAPPDATA]) {
    if (typeof base === "string" && base.length > 0) push(join(base, "npm", "node_modules"));
  }
  push(join(homedir(), "AppData", "Roaming", "npm", "node_modules"));
  return roots;
}

/**
 * Windows 原生 codex.exe 候选（嵌套与扁平两种 npm 布局）。前面目录未找到存在的 .exe 时
 * 才懒调一次 npmRootFn（npm root -g），已命中不起子进程。
 */
export function windowsCodexCandidates({ env = process.env, existsSync: exists = existsSync, npmRootFn = defaultNpmGlobalRoot } = {}) {
  const packageName = process.arch === "arm64" ? "codex-win32-arm64" : "codex-win32-x64";
  const target = process.arch === "arm64"
    ? "aarch64-pc-windows-msvc"
    : "x86_64-pc-windows-msvc";
  const collect = (roots) => {
    const found = [];
    for (const nmRoot of roots) {
      const candidates = [
        join(nmRoot, "@openai/codex", "node_modules", "@openai", packageName, "vendor", target, "bin", "codex.exe"),
        join(nmRoot, "@openai", packageName, "vendor", target, "bin", "codex.exe"),
      ];
      for (const candidate of candidates) {
        if (isAbsolute(candidate) && candidate.toLowerCase().endsWith(".exe")
          && exists(candidate) && !found.includes(candidate)) {
          found.push(candidate);
        }
      }
    }
    return found;
  };
  const fromKnown = collect(windowsNpmNodeModulesRoots(env, exists));
  if (fromKnown.length > 0) return fromKnown;
  let npmRoot = null;
  try { npmRoot = npmRootFn(env); } catch { npmRoot = null; }
  if (typeof npmRoot === "string" && npmRoot.trim().length > 0) return collect([npmRoot.trim()]);
  return [];
}

/**
 * Resolve the Codex binary invocation for the current platform.
 *
 * Windows must resolve the native codex.exe. Batch and PowerShell wrappers are
 * shell entrypoints and cannot safely preserve arbitrary project paths.
 *
 * On non-Windows, "codex" is a regular binary on PATH.
 *
 * Tests inject opts.codexBin to bypass real CLI execution.
 */
function resolveCodexInvocation(opts) {
  if (opts.codexBin) {
    if (!isAbsolute(opts.codexBin)) {
      throw new Error("codex_cli_unavailable: codexBin must be an absolute path");
    }
    if (process.platform === "win32" && !opts.codexBin.toLowerCase().endsWith(".exe")) {
      throw new Error("codex_cli_unavailable: Windows requires a native .exe");
    }
    return { bin: opts.codexBin, args: [] };
  }
  if (process.platform === "win32") {
    if (cachedCodexExecutable && existsSync(cachedCodexExecutable)) {
      return { bin: cachedCodexExecutable, args: [] };
    }
    const executable = windowsCodexCandidates().find(canExecuteCodex);
    if (!executable) {
      throw new Error("codex_cli_unavailable: native codex.exe not found");
    }
    cachedCodexExecutable = executable;
    return { bin: executable, args: [] };
  }
  return { bin: "codex", args: [] };
}

/**
 * Run a codex CLI command with structured argv.
 *
 * @param {string[]} args — structured argv (e.g. ["mcp", "list", "--json"])
 * @param {{ codexBin?: string, codexHome: string }} opts
 * @returns {string} stdout (trimmed)
 * @throws {Error} if codex is unavailable or returns non-zero exit
 */
function runCodex(args, opts) {
  if (typeof opts.codexHome !== "string" || !isAbsolute(opts.codexHome)) {
    throw new Error("codex_cli_unavailable: CODEX_HOME must be an absolute path");
  }
  const { bin, args: prefix } = resolveCodexInvocation(opts);
  return execFileSync(bin, [...prefix, ...args], {
    encoding: "utf8",
    env: { ...process.env, CODEX_HOME: opts.codexHome },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    timeout: 15000,
  }).trim();
}

/**
 * List all MCP servers in the given CODEX_HOME.
 *
 * Uses `codex mcp list --json` which returns:
 *   - `[]` when no servers exist (exit 0)
 *   - `[{ name, enabled, transport: { type, command, args, env, env_vars, cwd }, ... }]` when servers exist
 *
 * This is the authoritative "does server X exist?" check — do NOT rely on
 * `codex mcp get` exit code, which is 1 for both "not found" and "CLI crash".
 *
 * @param {{ codexBin?: string, codexHome: string }} opts
 * @returns {Promise<Array<object>>} array of server objects (may be empty)
 * @throws {Error} "codex_cli_unavailable" if codex is missing or crashes
 */
export async function codexMcpList(opts) {
  if (!existsSync(opts.codexHome)) return [];
  let stdout;
  try {
    stdout = runCodex(["mcp", "list", "--json"], opts);
  } catch (err) {
    throw new Error(`codex_cli_unavailable: ${err.message}`);
  }
  try {
    const parsed = JSON.parse(stdout);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    throw new Error("codex_cli_unavailable: mcp list --json returned unparseable output");
  }
}

/**
 * Get a specific MCP server's full configuration.
 *
 * Uses `codex mcp get <name> --json` which returns:
 *   { name, enabled, transport: { type, command, args, env, env_vars, cwd }, ... }
 *
 * Not-found detection: caller should use codexMcpList first to check existence.
 * If get is called on a non-existent server, codex exits 1 with an error message.
 * We catch that and return null.
 *
 * @param {{ codexBin?: string, codexHome: string, name: string }} opts
 * @returns {Promise<object|null>} server object, or null if not found
 * @throws {Error} "codex_cli_error" for non-not-found failures
 */
export async function codexMcpGet(opts) {
  if (!existsSync(opts.codexHome)) return null;
  let stdout;
  try {
    stdout = runCodex(["mcp", "get", opts.name, "--json"], opts);
  } catch (err) {
    const msg = err.stderr?.toString?.() ?? err.message ?? "";
    // "No MCP server named '...' found." → not-found, not a crash
    if (msg.includes("No MCP server named")) {
      return null;
    }
    throw new Error(`codex_cli_error: ${err.message}`);
  }
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error("codex_cli_error: mcp get --json returned unparseable output");
  }
}

/**
 * Add (or overwrite) an MCP server.
 *
 * Uses `codex mcp add <name> -- <command> <args...>`.
 * Codex's TOML writer handles all escaping and formatting.
 *
 * @param {{ codexBin?: string, codexHome: string, name: string, command: string, args: string[] }} opts
 * @returns {Promise<void>}
 * @throws {Error} on failure
 */
export async function codexMcpAdd(opts) {
  try {
    if (!existsSync(opts.codexHome)) mkdirSync(opts.codexHome, { recursive: true });
    runCodex(["mcp", "add", opts.name, "--", opts.command, ...opts.args], opts);
  } catch (err) {
    throw new Error(`codex_cli_error: mcp add failed: ${err.message}`);
  }
}

/**
 * Remove an MCP server.
 *
 * Uses `codex mcp remove <name>`.
 * Codex preserves all other servers and settings.
 * Remove of a non-existent server exits 0 with an info message (idempotent).
 *
 * @param {{ codexBin?: string, codexHome: string, name: string }} opts
 * @returns {Promise<void>}
 * @throws {Error} on failure
 */
export async function codexMcpRemove(opts) {
  if (!existsSync(opts.codexHome)) return;
  try {
    runCodex(["mcp", "remove", opts.name], opts);
  } catch (err) {
    throw new Error(`codex_cli_error: mcp remove failed: ${err.message}`);
  }
}
