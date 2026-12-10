// src/application/consultCommands.js
//
// 第 242a 批第 2 轮：会审失败后"下一步"命令的唯一生成处——`consult show` / `consult wait`
// 的 nextStep 与 `lead_preflight` 的 open item 行共用这一份（不各拼一套）。
//
// 照抄纪律（sol 必改 4 / opus 可选）：
//   - 路径含空白、`$`、反引号、引号等任何 shell 会解释的字符时用单引号括住；内部单引号按
//     POSIX 规则转义（' → '\''），bash / sh 按字面传入。
//   - **已知局限**（第 242a 批第 3 轮 opus 可选 1，主控裁定不改）：含单引号的路径按 POSIX
//     转义，PowerShell 需手改——PowerShell 的单引号转义是把单引号写两遍（'O''Brien'），
//     与 bash 的写法互不兼容，无法用同一份字面量同时兼顾两种 shell。
//   - 不含特殊字符的值原样写出（命令更短、照抄即用）。
//   - `<brief file>` / `<file>` 是**占位符**（lead_preflight 有意不输出绝对路径），不加引号、
//     不替换成真实路径；CLI 面两处命令都带真实任务书路径。
//
// 架构契约：纯函数、零 I/O；不 import src/commands/*、src/mcp/*、MCP SDK 或 zod。

/** 不需要引号的字符集（字母数字与常见路径字符）。 */
const SHELL_SAFE_ARG_RE = /^[A-Za-z0-9_./:\\-]+$/;

/**
 * 把一个命令行参数写成可照抄的形式：安全字符原样；其余用单引号括住，内部单引号按
 * POSIX 规则转义。空串写成空引号串（`''`）。
 * @param {string} value
 * @returns {string}
 */
export function quoteConsultArgument(value) {
  const text = typeof value === "string" ? value : String(value ?? "");
  if (text.length === 0) return "''";
  if (SHELL_SAFE_ARG_RE.test(text)) return text;
  return `'${text.replace(/'/g, "'\\''")}'`;
}

/** 命令里的任务书路径：真实路径按 shell 规则引用；没有就写占位符（占位符不加引号）。 */
function briefArgumentOf(briefPath) {
  return typeof briefPath === "string" && briefPath.length > 0
    ? quoteConsultArgument(briefPath)
    : "<brief file>";
}

/**
 * 只重发失败席位的完整命令：`--follows` 链到这一场，回放被审 run 与声明字段。
 *
 * @param {object} input
 * @param {string} input.consultId — 这一场（= --follows 的值）
 * @param {Array<{agentId: string}>} input.seats — 失败席位（只取 agentId，去重保序）
 * @param {string|null} [input.briefPath] — 任务书路径（null → `<brief file>`）
 * @param {string|null} [input.reviewedRunId] — 这一场的被审运行（有才带）
 * @param {object|null} [input.declaredFields] — 这一场声明的结论字段（原样回放）
 * @returns {string|null} 没有可重发的席位 → null
 */
export function buildConsultResendCommand({ consultId, seats, briefPath = null, reviewedRunId = null, declaredFields = null }) {
  if (typeof consultId !== "string" || consultId.length === 0) return null;
  const agentIds = [...new Set((Array.isArray(seats) ? seats : [])
    .map((seat) => seat?.agentId)
    .filter((agentId) => typeof agentId === "string" && agentId.length > 0))];
  if (agentIds.length === 0) return null;
  const parts = [
    "wao consult run",
    briefArgumentOf(briefPath),
    "--seats", agentIds.join(","),
    "--follows", quoteConsultArgument(consultId),
  ];
  if (typeof reviewedRunId === "string" && reviewedRunId.length > 0) {
    parts.push("--reviewed-run", quoteConsultArgument(reviewedRunId));
  }
  if (declaredFields !== null && typeof declaredFields === "object" && !Array.isArray(declaredFields)) {
    for (const key of Object.keys(declaredFields)) {
      // 与 CLI --fields 同一闭集：Q<n>。候选原样回放。
      if (!/^Q\d+$/.test(key)) continue;
      const values = Array.isArray(declaredFields[key])
        ? declaredFields[key].filter((value) => typeof value === "string")
        : [];
      if (values.length > 0) parts.push("--fields", `${key}=${values.join(",")}`);
    }
  }
  return parts.join(" ");
}

/**
 * 关掉一个失败席位谱系的空跑命令（`wao runs lineage-close`，先看计划，核对后再加 `--apply`）。
 * @param {string} runId
 * @returns {string}
 */
export function buildLineageCloseCommand(runId) {
  return `wao runs lineage-close --run-id ${quoteConsultArgument(runId)} --reason-file <file>`;
}
