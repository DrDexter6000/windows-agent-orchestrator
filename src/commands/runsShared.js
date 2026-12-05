// src/commands/runsShared.js
//
// TD-410（第 228 批）：runs 族按段拆出后（runsWait/runsQuery/runsDeliveryReview/
// runsLifecycle）跨新文件共用的小函数，自 src/commands/runs.js 原样搬入（纯搬迁，
// 行为不变）：deriveSupersededByRunId/supersededTextLine（"被取代"谱系事实的派生
// 与固定渲染行）、parseCommandsFileBuffer（reverify --setup-commands-file 与
// verify-commit --commands-file 共用的 UTF-8 JSON 数组解析器）。

import { isValidRunId } from "../delivery.js";
import { createLineageSupersession } from "../application/lineageSupersession.js";
import { REVERIFY_SETUP_COMMANDS_LIMIT, REVERIFY_SETUP_COMMAND_MAX_LENGTH } from "../application/runDeliveryReverify.js";

/**
 * 第 120 批：派生"被取代"（同一次调用内按根缓存的是 application 侧；这里
 * 一次调用一个实例，调用方可经 `supersessionReader` 共享同一个实例）。
 * 任何读失败折叠成 null——CLI 面不因派生失败而失败。
 * 第 120 批续修（审查 A5）：给了 `descendantWorkspaceRoot` 时，被采纳的后代
 * 必须通过该授权根的归属核验；渲染前对后代 runId 再做一次合法性校验。
 * @param {object} input
 * @param {string} input.runId
 * @param {object[]} [input.events] — 调用方手上的同一份快照（省略则按 runId 读）
 * @param {string} input.runDir
 * @param {Function} [input.readTranscriptFn]
 * @param {object} [input.supersessionReader] — 调用方共享的派生读器（多目标等待）
 * @param {string} [input.descendantWorkspaceRoot] — 后代 D 的授权根
 * @returns {Promise<string|null>} supersededByRunId
 */
export async function deriveSupersededByRunId({
  runId, events, runDir, readTranscriptFn, supersessionReader, descendantWorkspaceRoot,
}) {
  try {
    const reader = supersessionReader ?? createLineageSupersession({
      runDir,
      ...(typeof readTranscriptFn === "function" ? { readTranscriptFn } : {}),
      ...(typeof descendantWorkspaceRoot === "string" && descendantWorkspaceRoot.length > 0
        ? { descendantWorkspaceRoot }
        : {}),
    });
    const derived = await reader.forRun(Array.isArray(events) ? { runId, events } : { runId });
    const descendant = derived.supersededByRunId ?? null;
    return typeof descendant === "string" && isValidRunId(descendant) ? descendant : null;
  } catch {
    return null;
  }
}

/** 第 120 批：被取代的固定文本行（派生事实；不是采纳、不是已合入）。 */
export function supersededTextLine(supersededByRunId) {
  return `Superseded: a descendant delivery was already accepted (${supersededByRunId}); no Lead decision is needed here`;
}

/**
 * M12-6 FR-07 / TD-240③（2026-10-08）：UTF-8 JSON 字符串数组 commands-file 的
 * 唯一解析器——`--setup-commands-file`（runs delivery reverify）与
 * `--commands-file`（runs verify-commit）共用同一解析器与边界（≤32 条×每条
 * ≤512 字符，REVERIFY_* service 导出——无第二份边界常量）。TD-240 裁定③"复用
 * reverify --setup-commands-file 的解析器与边界"的落地形态：自 reverify CLI
 * 内联块提取为具名函数；reverify 旗标的历史错误文案逐字节保持（flagName +
 * echoValue + exceedLabel 参数化，reverify 路径传原字面量）。
 */
export async function parseCommandsFileBuffer(buf, flagName, echoValue, exceedLabel) {
  let parsed;
  try {
    parsed = JSON.parse(buf.toString("utf8"));
  } catch {
    throw new Error(`${flagName} must be valid UTF-8 JSON: ${echoValue}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${flagName} must contain a JSON array of strings`);
  }
  if (parsed.length > REVERIFY_SETUP_COMMANDS_LIMIT) {
    throw new Error(`${flagName} exceeds ${REVERIFY_SETUP_COMMANDS_LIMIT} commands`);
  }
  const out = [];
  for (const cmd of parsed) {
    if (typeof cmd !== "string") {
      throw new Error(`${flagName} must contain only strings`);
    }
    if (cmd.trim().length === 0) {
      throw new Error(`${flagName} must not contain blank commands`);
    }
    if (cmd.length > REVERIFY_SETUP_COMMAND_MAX_LENGTH) {
      throw new Error(`${exceedLabel} exceeds ${REVERIFY_SETUP_COMMAND_MAX_LENGTH} characters`);
    }
    out.push(cmd);
  }
  return out;
}
