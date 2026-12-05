// src/mcp/tools/resources.js

import { ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  listLeadPlaybooks,
  getLeadPlaybook,
  validatePlaybookSummaryList,
  validatePlaybookV1,
  PLAYBOOK_IDS,
} from "../../application/playbookCatalog.js";
import { getSemanticSummary, getSemanticNoteById } from "../../application/runSemanticsNotes.js";

// TD-410（第 229 批）：wao://playbooks 与 wao://semantics 两个只读 MCP 资源的 URI 模板、MIME 与固定错误文案。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。
// 第 230 批（TD-410）：五个资源注册（含 readPlaybookDetail）也自 server.js 原样搬入
// registerResources(ctx)。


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

// ===== registerResources(ctx)：第 230 批（TD-410）自 src/mcp/server.js 原样搬入的
// 注册块（纯搬迁，行为不变）；ctx 携带 createWaoMcpServer 的局部接线，server.js
// 按原注册顺序调用本函数。 =====
export function registerResources(ctx) {
  const { mcp, listLeadPlaybooksFn, getLeadPlaybookFn } = ctx;
  const playbookListService = listLeadPlaybooksFn ?? listLeadPlaybooks;
  const playbookGetService = getLeadPlaybookFn ?? getLeadPlaybook;
  // ===== playbook catalog MCP resources (M12-10: the catalog moved OFF the
  //       tool surface to progressive-disclosure resources) =====
  //
  // A Lead discovers and reads the catalog via resources/list + resources/read:
  //   wao://playbooks            — static summary (the four built-in ids).
  //   wao://playbooks/{id}       — per-id detail, registered as a STATIC
  //                                resource for each known id (so resources/list
  //                                advertises them deterministically) PLUS a
  //                                ResourceTemplate that handles arbitrary ids
  //                                with the same fixed safe-not-found behavior.
  // No workspace binding, no registry/runDir read, no transcript mutation. Every
  // read validates through the catalog SSOT and collapses any malformed/injected
  // service output (or an unknown id) to a fixed safe text inside one try/catch —
  // no err.message, id, path, or catalog content is echoed.

  // --- summary resource: the four built-in ids as compact summaries. ---
  mcp.registerResource(
    "playbooks-summary",
    PLAYBOOK_SUMMARY_URI,
    {
      description: "Built-in Lead playbooks as compact summaries (id, version, title, summary, lanePattern). Read-only; a decision scaffold the Lead adapts.",
      mimeType: PLAYBOOK_MIME,
    },
    async (uri) => {
      // The service output is UNTRUSTED. validatePlaybookSummaryList enforces
      // exactly-four-approved-ids, stable order, strict five-key entries, and the
      // closed lanePattern enum; the text is built from the VALIDATED return.
      try {
        const playbooks = validatePlaybookSummaryList(playbookListService());
        return { contents: [{ uri: uri.href, mimeType: PLAYBOOK_MIME, text: JSON.stringify({ playbooks }) }] };
      } catch {
        return { contents: [{ uri: uri.href, mimeType: "text/plain", text: PLAYBOOK_SUMMARY_ERROR_TEXT }] };
      }
    },
  );

  // --- per-id detail: a static resource per known id + the {id} template. ---
  // The static resources make resources/list deterministic (advertise all four
  // known ids without depending on a Host honoring a template list callback).
  // The template handles arbitrary ids: an unknown id reaches the template,
  // validatePlaybookV1 binds it to the catalog closed set and fails closed, and
  // the fixed safe text is returned (static resources take precedence for known
  // ids, so a known id never routes here).
  const readPlaybookDetail = async (uri, id) => {
    // validatePlaybookV1 binds the returned object to the REQUESTED id and runs
    // the full contract (min<=max, Advisor/Auditor-not-core, strict keys,
    // per-field bounds, 12 KiB). A valid-shaped-but-unknown id, an id mismatch,
    // and any semantic violation all collapse to the fixed error here.
    try {
      const playbook = validatePlaybookV1(playbookGetService({ id }), id);
      return { contents: [{ uri: uri.href, mimeType: PLAYBOOK_MIME, text: JSON.stringify({ playbook }) }] };
    } catch {
      return { contents: [{ uri: uri.href, mimeType: "text/plain", text: PLAYBOOK_DETAIL_ERROR_TEXT }] };
    }
  };

  for (const id of PLAYBOOK_IDS) {
    mcp.registerResource(
      `playbook-detail-${id}`,
      `wao://playbooks/${id}`,
      {
        description: `The built-in Lead playbook '${id}' (full detail: roles, phases, evidence gates, completion evidence, escalation). Read-only; the Lead adapts it.`,
        mimeType: PLAYBOOK_MIME,
      },
      async (uri) => readPlaybookDetail(uri, id),
    );
  }

  mcp.registerResource(
    "playbook-detail",
    new ResourceTemplate(PLAYBOOK_DETAIL_TEMPLATE, { list: undefined }),
    {
      description: "A built-in Lead playbook by id (full detail). Unknown ids return a fixed safe error.",
      mimeType: PLAYBOOK_MIME,
    },
    async (uri, variables) => readPlaybookDetail(uri, variables.id),
  );

  // ===== M12-12 semantic-notes catalog resources (read-only) =====
  //
  // A Lead discovers the self-describing note catalog via resources/list +
  // resources/read. The summary lists every note id + meaning; the {id} template
  // serves the full three-key note for any id. There is NO per-id static resource
  // (the template handles all ids). Every read validates through the catalog SSOT
  // and collapses any unknown/malformed id to a fixed safe text inside one
  // try/catch — no err.message, id, path, or catalog content is echoed.

  // --- summary resource: every note id + meaning, in SSOT order. ---
  mcp.registerResource(
    "semantics-summary",
    SEMANTICS_SUMMARY_URI,
    {
      description: "Self-describing result note catalog: every semanticNote id with its meaning. Read-only; full detail per note at wao://semantics/{id}.",
      mimeType: SEMANTICS_MIME,
    },
    async (uri) => {
      try {
        const semantics = getSemanticSummary();
        return { contents: [{ uri: uri.href, mimeType: SEMANTICS_MIME, text: JSON.stringify({ semantics }) }] };
      } catch {
        return { contents: [{ uri: uri.href, mimeType: "text/plain", text: SEMANTICS_SUMMARY_ERROR_TEXT }] };
      }
    },
  );

  // --- per-id detail: a ResourceTemplate only (NO static resource per id). ---
  // A known id resolves to the full validated three-key note; an unknown/malformed
  // id reaches the template, getSemanticNoteById returns null, and the fixed safe
  // text is returned — the requested id is never echoed.
  mcp.registerResource(
    "semantics-detail",
    new ResourceTemplate(SEMANTICS_DETAIL_TEMPLATE, { list: undefined }),
    {
      description: "A self-describing result note by id (full detail: meaning + doesNotMean). Unknown ids return a fixed safe error.",
      mimeType: SEMANTICS_MIME,
    },
    async (uri, variables) => {
      try {
        const note = getSemanticNoteById(variables?.id);
        if (!note) {
          return { contents: [{ uri: uri.href, mimeType: "text/plain", text: SEMANTICS_DETAIL_ERROR_TEXT }] };
        }
        return { contents: [{ uri: uri.href, mimeType: SEMANTICS_MIME, text: JSON.stringify({ note }) }] };
      } catch {
        return { contents: [{ uri: uri.href, mimeType: "text/plain", text: SEMANTICS_DETAIL_ERROR_TEXT }] };
      }
    },
  );
}
