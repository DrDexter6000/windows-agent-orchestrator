// src/commands/mcp.js
//
// M10 P0-1: CLI command for project-scoped workspace activation.
//
// Routes: mcp bind/status/unbind --host <host> --cwd <git-root>
//
// This is a Human Owner ops command, not an MCP tool. For codex it generates,
// reads, and removes a WAO-managed block in the target project's
// .codex/config.toml; for every other host it emits the registration snippet and
// probes the host's own config read-only (decisions 0043 / 0066).
//
// Architectural contract:
//   - Imports src/application/mcpWorkspaceActivation.js (the service layer).
//   - Imports ./shared.js for parseOptions/resolveTargetCwd.
//   - Does NOT import cli.js (dependency direction: cli.js -> mcp.js).
//   - CLI only does argv parsing + output formatting.

import { parseOptions, resolveTargetCwd } from "./shared.js";
import { bindWorkspace, statusWorkspace, statusAllHosts, unbindWorkspace, SUPPORTED_HOSTS } from "../application/mcpWorkspaceActivation.js";

/**
 * mcp command dispatcher.
 *
 * Usage:
 *   mcp bind --host codex --cwd <git-root>
 *   mcp status --host codex --cwd <git-root>
 *   mcp unbind --host codex --cwd <git-root>
 *
 * @param {string[]} args — args after "mcp"
 * @param {object} config — loaded config (unused, matches command signature)
 */
async function mcpCommand(args, config) {
  const [sub, ...tail] = args;
  if (sub === "bind") {
    await mcpBindCommand(tail, config);
    return;
  }
  if (sub === "status") {
    await mcpStatusCommand(tail, config);
    return;
  }
  if (sub === "unbind") {
    await mcpUnbindCommand(tail, config);
    return;
  }
  throw new Error(
    `Unknown mcp subcommand: ${sub ?? "(none)"} (expected: bind | status | unbind)`,
  );
}

/**
 * mcp bind: Activate WAO workspace for a project.
 *
 * Proves the workspace, generates a WAO-managed block in .codex/config.toml,
 * and adds a precise .git/info/exclude rule. The block configures the WAO MCP
 * stdio server with --workspace-root bound to the project's canonical Git root.
 *
 * After bind, the Human Owner must restart or open a new Codex task in the
 * project for the configuration to take effect (Codex only loads project config
 * for trusted projects).
 */
async function mcpBindCommand(args, config) {
  const options = parseOptions(args);
  const host = options.host;
  if (!host) {
    throw new Error(
      `mcp bind requires --host (supported: ${SUPPORTED_HOSTS.join(", ")})`,
    );
  }
  const cwd = resolveTargetCwd(options);
  const result = await bindWorkspace({ host, cwd });
  console.log(JSON.stringify(result, null, 2));
  console.log("");
  // TD-191①：snippet-only 宿主 emit 片段——banner 必须明说"未绑定"，不得沿用
  // codex 的"configured"成功文案（会审裁定：输出片段 ≠ 绑定成功）。
  if (result.mode === "snippet" || result.mode === "generic-snippet") {
    console.log(result.note);
    if (result.example) {
      console.log(`Example (${result.example.stability}): ${result.example.command}`);
    }
    // YAML 形态的片段（dsh 的 Cordis profile patch）在 JSON 里是转义字符串——
    // 再打一份可直接粘贴的原文，粘贴目标取 configFile（片段本身仍是唯一形状源）。
    if (typeof result.snippet?.yaml === "string" && result.snippet.yaml.length > 0) {
      console.log("");
      console.log(`Paste into ${result.configFile ?? `${host} config`}:`);
      console.log(result.snippet.yaml);
    }
    console.log("");
    console.log(result.nextStep);
    return;
  }
  console.log(
    `WAO workspace configured for ${host}. ` +
      `Restart or open a new Codex task in this project for the configuration to take effect.`,
  );
  console.log(
    `The project must be trusted by Codex (open in Codex Desktop once to establish trust).`,
  );
  console.log("");
  console.log(result.nextStep);
}

/**
 * mcp status: Query WAO workspace binding status.
 *
 * Returns the binding state. Note: "configured" means the config file is correctly
 * written; it does NOT guarantee Codex has actually loaded it (that requires trust +
 * restart/new task, which only the Human Owner can verify via Codex Desktop).
 */
async function mcpStatusCommand(args, config) {
  const options = parseOptions(args);
  const host = options.host;
  const cwd = resolveTargetCwd(options);
  // 决定 0066：不带 --host = 全宿主一览（"WAO 的 MCP 在哪些 harness 上注册了"）。
  if (!host) {
    console.log(JSON.stringify(await statusAllHosts({ cwd }), null, 2));
    return;
  }
  const result = await statusWorkspace({ host, cwd, includeUserRegistration: true });
  console.log(JSON.stringify(result, null, 2));
}

/**
 * mcp unbind: Remove WAO workspace binding from a project.
 *
 * Removes the WAO-managed block from .codex/config.toml and the exclude rule.
 * Preserves all user configuration. Fails closed if the managed block was
 * externally modified.
 */
async function mcpUnbindCommand(args, config) {
  const options = parseOptions(args);
  const host = options.host;
  if (!host) {
    throw new Error(
      `mcp unbind requires --host (supported: ${SUPPORTED_HOSTS.join(", ")})`,
    );
  }
  const cwd = resolveTargetCwd(options);
  const result = await unbindWorkspace({ host, cwd });
  console.log(JSON.stringify(result, null, 2));
}

export { mcpCommand };
