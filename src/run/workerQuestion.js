// src/run/workerQuestion.js
//
// 第 331a 批：worker 停手提问后的"尚未答复"判定（core 层共用，application 下向
// 也可用）。未答复的问题保护整棵工作树：终态自动回收、worktree reclaim 计划与
// 执行前复核、runs prune 都据它保留。
//
// "已答复" = 存在一个续修子运行：其第一条事件是绑定本 runId 的
// run.background_submitted（continuation:true、parentRunId 指向本运行），且子运行
// 确实启动过（见 isStartedContinuationChild——没起来的子运行不算答复）。
// lineage-close（根转录上的 run.lineage_closed）也释放。

import { readTranscript, isWorkerQuestionTerminal, isStartedContinuationChild } from "../transcript.js";
import { listTranscriptsDeep, resolveTranscriptPath } from "../projectBuckets.js";

/** 本运行声明的谱系根（绑定 session_reuse / background_submitted 的首个 rootRunId；没有则自身）。 */
export function workerQuestionRootRunId(events, runId) {
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || e.runId !== runId) continue;
    if ((e.type === "run.session_reuse" || e.type === "run.background_submitted")
      && typeof e.rootRunId === "string" && e.rootRunId.length > 0) {
      return e.rootRunId;
    }
  }
  return runId;
}

function hasLineageClosedFact(events, fileRunId) {
  return Array.isArray(events) && events.some(
    (e) => e && e.runId === fileRunId && e.type === "run.lineage_closed",
  );
}

/**
 * 未答复的 worker 提问？（仅当本运行确有 worker_question 终态时才可能为 true。）
 * 任何读不出/无法证明已答复/已关线的形态都按未答复处理（保守留树）。
 *
 * @param {object} input
 * @param {string} input.runId
 * @param {object[]} input.events — 本运行转录事件
 * @param {string|null} [input.runsRoot] — 运行存储根（runs/）
 * @param {Function} [input.readTranscriptFn]
 * @param {Function} [input.listFilesFn] — (runsRoot) => [{name, path}]
 * @param {Function} [input.resolvePathFn]
 * @returns {Promise<boolean>}
 */
export async function isWorkerQuestionUnanswered({
  runId,
  events,
  runsRoot = null,
  readTranscriptFn = readTranscript,
  listFilesFn = (dir) => listTranscriptsDeep(dir, { strict: true }),
  resolvePathFn = resolveTranscriptPath,
}) {
  if (typeof runId !== "string" || runId.length === 0) return false;
  if (!isWorkerQuestionTerminal(events, runId)) return false;
  const root = workerQuestionRootRunId(events, runId);
  if (hasLineageClosedFact(events, runId)) return false;
  if (root !== runId) {
    if (typeof runsRoot === "string" && runsRoot.length > 0) {
      try {
        const rootEvents = await readTranscriptFn(resolvePathFn(runsRoot, root));
        if (hasLineageClosedFact(rootEvents, root)) return false;
      } catch {
        // 根转录读不出：不能证明已关线 → 继续按未答复保护
      }
    }
  }
  if (typeof runsRoot !== "string" || runsRoot.length === 0) return true;
  let files;
  try {
    files = listFilesFn(runsRoot);
  } catch {
    return true;
  }
  for (const file of Array.isArray(files) ? files : []) {
    const name = typeof file?.name === "string" ? file.name : "";
    if (!name.endsWith(".jsonl")) continue;
    const childRunId = name.slice(0, -".jsonl".length);
    if (childRunId === runId) continue;
    let childEvents;
    try {
      childEvents = await readTranscriptFn(file.path);
    } catch {
      continue;
    }
    if (isStartedContinuationChild(childEvents, childRunId, runId)) return false;
  }
  return true;
}
