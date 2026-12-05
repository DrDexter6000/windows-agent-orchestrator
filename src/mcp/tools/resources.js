// src/mcp/tools/resources.js
//
// TD-410（第 229 批）：wao://playbooks 与 wao://semantics 两个只读 MCP 资源的 URI 模板、MIME 与固定错误文案。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。


// ===== Lead Playbook Catalog (M11-2B) constants =====
//
// Read-only, provider-neutral catalog of exactly four built-in Lead playbooks.
// Since M12-10 the catalog is presented as MCP RESOURCES (wao://playbooks), not
// tools (see the resource registration below). The resource read callbacks
// delegate to the M11-2A application service (playbookCatalog.js) — the only
// catalog SSOT. They do NOT require a workspace binding, do NOT read the
// registry or any run transcript, and create no filesystem mutation. There is no
// playbook_run / _start / _next / _recommend — the catalog is a decision
// scaffold, not an executor.

// M12-10 progressive-disclosure correction: the built-in playbook catalog is
// presented as MCP RESOURCES (wao://playbooks), not tools. playbook_list /
// playbook_get are no longer tools. The catalog SSOT is unchanged
// (application/playbookCatalog.js): the resource read callbacks reuse
// validatePlaybookSummaryList / validatePlaybookV1 so exactly-four-approved-ids,
// strict keys, per-field bounds, min<=max, Advisor/Auditor-not-core, the 12 KiB
// bound, and id-binding are enforced identically to the (now-removed) tool path.
// CLI `playbook list` / `playbook show` are unchanged.
export const PLAYBOOK_SUMMARY_URI = "wao://playbooks";
export const PLAYBOOK_DETAIL_TEMPLATE = "wao://playbooks/{id}";
export const PLAYBOOK_MIME = "application/json";

// Fixed safe text returned when a resource read fails. Intentionally constant —
// never concatenate dynamic content (no err.message, no id, no path, no catalog
// content). Resource-oriented vocabulary (these are MCP resources, not tools):
// the summary resource and the detail resource/template each carry a distinct
// fixed text. docs/usage/results.md is bound to these exact values (docs-consistency
// M12-10c), so the fail-closed vocabulary cannot drift back to removed-tool names.
export const PLAYBOOK_SUMMARY_ERROR_TEXT = "playbook summary failed";
export const PLAYBOOK_DETAIL_ERROR_TEXT = "playbook detail failed";

// M12-12: Self-Describing Results — read-only MCP RESOURCES for the semantic-note
// catalog. A Lead discovers and reads them via resources/list + resources/read:
//   wao://semantics        — static summary (every note id + meaning).
//   wao://semantics/{id}   — per-id full detail (id + meaning + doesNotMean),
//                            registered ONLY as a ResourceTemplate (NOT a static
//                            resource per id — the template serves every id).
// Unlike playbooks, there is no per-id static resource: the {id} template handles
// known and unknown ids alike. Unknown/malformed ids collapse to a fixed safe
// text inside one try/catch — no err.message, id, path, or catalog content is
// echoed. The summary/template use the SAME catalog SSOT as the note selectors.
export const SEMANTICS_SUMMARY_URI = "wao://semantics";
export const SEMANTICS_DETAIL_TEMPLATE = "wao://semantics/{id}";
export const SEMANTICS_MIME = "application/json";
export const SEMANTICS_SUMMARY_ERROR_TEXT = "semantics summary failed";
export const SEMANTICS_DETAIL_ERROR_TEXT = "semantics detail failed";

/**
 * Create a WAO MCP server with lead_preflight, run_dispatch, run_status, run_collect, run_diagnose, run_delivery, run_delivery_decide (16 tools; 决定 0129).
 *
 * @param {object} input
 * @param {string} input.registryPath — path to agents.json (startup config)
 * @param {string} input.runDir — path to runs/ dir
 * @param {number} [input.globalWaitTimeout] — server-owned global config.waitTimeout (M10-pre closeout)
 * @param {string} [input.workspaceRoot] — server-owned explicit workspace root (M10-pre2)
 * @param {Function} [input.getRegistryInventoryFn] — injectable for testing
 * @param {Function} [input.getCertificationEvidenceFn] — injectable certification-evidence detail service for testing (ADR-0032 revision; defaults to the real read-only service shared with the CLI)
 * @param {Function} [input.dispatchRunFn] — injectable dispatcher for testing
 * @param {Function} [input.getRunStatusFn] — injectable status service for testing
 * @param {Function} [input.collectRunMessagesFn] — injectable collect service for testing
 * @param {Function} [input.projectCollectResultFn] — injectable collect projection for testing (TD-121 boundary seam)
 * @param {Function} [input.getRunDiagnosisFn] — injectable diagnosis service for testing
 * @param {Function} [input.getRunDeliveryFn] — injectable delivery query service for testing
 * @param {Function} [input.getRunDeliveryReadinessFn] — injectable readiness-wait service for testing (M11-10)
 * @param {Function} [input.createVerificationGateFn] — injectable verification-gate factory for testing (TD-267)
 * @param {Function} [input.computeCandidateInventoryFn] — injectable candidate-inventory reader for testing (M12-1S1)
 * @param {Function} [input.decideRunDeliveryFn] — injectable delivery decision service for testing
 * @param {Function} [input.listLeadPlaybooksFn] — injectable playbook list service for testing
 * @param {Function} [input.getLeadPlaybookFn] — injectable playbook get service for testing
 * @param {Function} [input.getRunDeliveryReviewFn] — injectable delivery review service for testing
 * @param {Function} [input.continueRunFn] — injectable Lead-authorized continuation service for testing (M12-7)
 * @param {Function} [input.laneFactsLineFn] — injectable lane facts line for the dispatch receipt (fail-open)
 * @param {Function} [input.dispatchResourceAdvisorySampleFn] — 分支帽提示的只读采样
 *   （第 147 批修正一）。缺省 null = 本工厂不采样；部署入口 src/mcp/stdio.js 注入真实
 *   sampleDispatchResourceAdvisory（测试直接构造时不碰真实状态目录）。返回
 *   {line, state}|null；抛错按 null 处理。
 * @param {Function} [input.dispatchResourceAdvisoryCommitFn] — 提示真正带出后写入
 *   采样计数（缺省 commitDispatchResourceAdvisory；无状态样本时 no-op）。
 * @returns {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer}
 */
