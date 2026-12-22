// test/fixtures/mcpWireKeySets.js
//
// TD-168: the MCP wire-shape boundary tests' shared expected key sets.
//
// These are SECURITY-BOUNDARY contracts, not just shape snapshots: each set pins
// the exact top-level keys a tool may put on the wire (safe-field projection —
// a missing OR an extra key must fail the test). They used to be hand-copied in
// every test file; this fixture is the single source of truth. Values were
// extracted verbatim from the tests' existing hand-copied literals — no
// "drive-by" corrections. Key ORDER carries no semantics: the consumers
// deepEqual a sorted Object.keys(...) or a new Set(...) against these arrays.
//
// Not a *.test.js file — no test/manifest.json registration (fixtures hold
// data, not suites; see canonical-test.mjs discovery).

// run_status output: 8 top-level keys (M9-3B-03 / TD150B-M3 / MD-02).
// M11-8B added agentId; M12-8B added availableDrilldowns; M12-17 added
// executionStage.
export const RUN_STATUS_OUTPUT_KEYS = Object.freeze([
  "agentId", "availableDrilldowns", "executionStage", "lastActivity", "lastEvent",
  "runId", "state", "terminal",
]);

// 第 164 批（TD-139）：非终态且快照可信时 run_status 多一个 activitySummary；
// 终态/旧快照仍用上面的基础键集。测试按目标形态选对应集合，不把可选键强行
// 塞进所有形态。
export const RUN_STATUS_OUTPUT_KEYS_WITH_ACTIVITY_SUMMARY = Object.freeze([
  ...RUN_STATUS_OUTPUT_KEYS, "activitySummary",
]);

// run_dispatch_contract_check input schema properties: 13 keys (M9-2B-01 /
// R10-A-MCP-1 / R11-1-MCP-1 / B1). agentId + prompt required; the rest optional
// additive members (delivery, M12-6 expectations, M12-9 executionProfileId,
// Round-4 readOnly, R10-A model, R11-1 reasoning). 第 165 批（TD-394）：
// continuable / correctable 两个外部开关从派发规格删除（能力推导），键集随之
// 收缩。决定 0129（会审修正）：run_dispatch_contract_check 保留（只预检
// 不派发是它独有的入口），与 run_dispatch 共享基础 schema。
// 0045 §1.4 第 5 步（2026-10-05）：+lane/+role（agentId 转可选——{agentId} 或
// {lane, role} 二选一闭集，选择器校验在 handler 经 dispatchResolution）。
// 0052（2026-10-10）：+fresh（复用会话逃生口——强制 first+epoch+1，Lead 裁量）。
// 第 141b 批（决定 0131 §5）：taskType 只加在 run_dispatch 的派发 schema 上，
// 预检工具的输入面不扩大——这份键集就是它的冻结值。
export const RUN_DISPATCH_CONTRACT_CHECK_INPUT_KEYS = Object.freeze([
  "agentId", "delivery", "executionProfileId", "expectedDirty",
  "expectedGitHead", "expectedWorkspaceRoot", "fresh", "lane", "model", "prompt", "readOnly",
  "reasoning", "role",
]);

// run_dispatch input schema properties：预检的 13 键 + 第 141b 批（决定 0131 §5）
// 的可选 taskType（闭集只有 "image"）+ 第 323 批的可选 inputs（只读运行的参考文件）
// + 第 346 批的可选 purpose（派发用途闭集 worker|frontend-design|image）与
// why（偏离路线的坚持理由——路线核对拒派 lane_off_route 的豁免）。
export const RUN_DISPATCH_INPUT_KEYS = Object.freeze([
  ...RUN_DISPATCH_CONTRACT_CHECK_INPUT_KEYS, "inputs", "taskType", "purpose", "why",
].sort());

// run_delivery (point-in-time) output: 24 top-level keys (M11-1A-01 /
// M11-10-MCP-02). Consumers compare as a Set. M11-8C added
// deliveryAvailable/deliveryFailure; M11-12B verificationFailureSummary;
// M12-1S1/M12-4A candidateInventory + candidateKind; M12-6 3B2a the reverify
// chain trio; M12-8B availableDrilldowns; M12-12 semanticNotes; M12-13
// isolationFailure; 0098 adoption（主分支 WAO-Adopted-From 三态——standalone
// 出参独有；0129 起 review bundle 已删，adoption 只在 standalone 面）.
export const RUN_DELIVERY_OUTPUT_KEYS = Object.freeze([
  "runId", "deliveryAvailable", "deliveryRequested", "terminalState", "baseCommit", "deliveryCommit",
  "changedFileCount", "changedPaths", "changedPathsTruncated",
  "verificationStatus", "originalVerificationStatus", "effectiveVerificationStatus", "reverify",
  "verificationFailureCode", "verificationFailureSummary",
  "acceptanceStatus", "decisionType", "deliveryFailure", "workerQuestion", "candidateInventory", "candidateKind",
  "availableDrilldowns", "semanticNotes", "isolationFailure", "adoption",
]);
