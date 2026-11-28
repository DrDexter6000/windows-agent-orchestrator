// src/application/laneOverridesStatus.js
//
// "是否已迁完"判据：一次性迁移与 onboarding 写盘共用同一函数——
// 两边都不允许另写一份。纯函数、零 I/O。

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}
function hasLaneOverridesBlock(doc) {
  return isPlainObject(doc) && hasOwn(doc, "laneOverrides");
}

export function migrationStatus(doc, lanesDoc) {
  const laneIds = new Set(
    (Array.isArray(lanesDoc?.lanes) ? lanesDoc.lanes : [])
      .map((l) => (isPlainObject(l) && typeof l.id === "string" ? l.id : null))
      .filter((id) => id !== null),
  );
  const reasons = [];
  if (!isPlainObject(doc)) {
    return {
      migrated: false, reasons: ["root-not-object"],
      laneKeysInAgents: [], laneRows: [], danglingRows: [], multiRowAgents: [], labeledRows: [],
    };
  }
  const hasOverrides = hasLaneOverridesBlock(doc);
  const overrides = doc.laneOverrides;
  const agentsRaw = doc.agents;
  if (!hasOverrides) reasons.push("no-laneOverrides-block");
  else if (!isPlainObject(overrides)) reasons.push("laneOverrides-not-object");
  if (!hasOwn(doc, "agents")) reasons.push("no-agents-block");
  else if (!isPlainObject(agentsRaw)) reasons.push("agents-not-object");
  const agents = isPlainObject(agentsRaw) ? agentsRaw : {};
  const matrix = Array.isArray(doc.certification?.matrix) ? doc.certification.matrix : [];
  const laneKeysInAgents = Object.keys(agents).filter((id) => laneIds.has(id));
  if (laneKeysInAgents.length > 0) reasons.push("lane-ids-in-agents");
  const laneRows = [];
  const danglingRows = [];
  const labeledRows = [];
  const rowsPerAgent = new Map();
  for (const row of matrix) {
    if (!isPlainObject(row) || typeof row.agentId !== "string") {
      danglingRows.push("?");
      continue;
    }
    if (laneIds.has(row.agentId)) {
      laneRows.push(row.agentId);
      continue;
    }
    if (!hasOwn(agents, row.agentId)) {
      danglingRows.push(row.agentId);
      continue;
    }
    if (hasOwn(row, "label")) labeledRows.push(row.agentId);
    rowsPerAgent.set(row.agentId, (rowsPerAgent.get(row.agentId) ?? 0) + 1);
  }
  if (laneRows.length > 0) reasons.push("lane-rows-in-matrix");
  if (danglingRows.length > 0) reasons.push("dangling-rows");
  if (labeledRows.length > 0) reasons.push("legacy-label-on-rows");
  const multiRowAgents = [...rowsPerAgent.entries()].filter(([, c]) => c > 1).map(([id]) => id);
  if (multiRowAgents.length > 0) reasons.push("multi-row-agents");
  return {
    migrated: reasons.length === 0,
    reasons,
    laneKeysInAgents,
    laneRows,
    danglingRows,
    multiRowAgents,
    labeledRows,
  };
}


