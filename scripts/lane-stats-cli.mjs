#!/usr/bin/env node
// scripts/lane-stats-cli.mjs
//
// Thin entry for scripts/reliability/laneStats.mjs: lane statistics in three
// sections — write-code lineages (delivery + its run_continue chain), review
// seats, and candidate exam questions. Read-only: prose facts, no advice stars,
// no ranking, no recommendation.
//
// Usage: npm run lane-stats -- [--since YYYY-MM-DD] [--until YYYY-MM-DD]
//          [--run-dir DIR] [--json] [consultDir ...]
// Text lists at most 2 rows per candidate category (write code / review
// first-fix / review pass) in pick order — write code by review-forced rounds
// (2 → 3 → more) then newest first, review candidates newest first — and folds
// the rest into one "另有 N 条（--json 看全表）" line. --json always carries the
// full table.
// Run it from the checkout whose runs/ holds the transcripts (the main
// checkout). Without consultDir it reads that checkout's consult record
// directories (defaultConsultDirs), discovers other projects' consult
// directories from the runs/ project buckets, and collects standalone review
// runs (roleId auditor/reviewer with a read-only declaration). With consultDir
// the consult records come only from those directories — no discovery, no
// standalone collection; the run transcripts still come from --run-dir.
//
// --since/--until only decide which lineages enter the statistics (by the root
// run's dispatch time) and which seat records make up the tightness section
// (consult createdAt, as before; standalone reviews by run.started ts). The
// review attribution (which continuation was forced by a review) is computed
// from the FULL consult records — truncating the window must never change
// whether a continuation counts as review-forced. The two correctness proxies
// are computed from the full records too, but only for reviewed runs inside an
// in-window lineage: a lineage outside the window contributes neither 漏判 nor
// 未被采纳, and the text prints exactly the JSON object.

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  aggregateReviewProxies,
  aggregateSeatVerdicts,
  buildLineages,
  collectConsults,
  collectRunFacts,
  collectStandaloneReviews,
  consultSeatRunIds,
  dedupeDirs,
  defaultConsultDirs,
  discoverProjectConsultDirs,
  ratedSeatCount,
  renderLaneStats,
  selectFirstFixCandidates,
  selectPassCandidates,
  selectWriteCodeCandidates,
  summarizeCodeLineages,
} from "./reliability/laneStats.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const args = process.argv.slice(2);
let since = null;
let until = null;
let runDir = join(ROOT, "runs");
let json = false;
const dirs = [];
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === "--since" || a === "--until") {
    const value = args[i + 1];
    if (!DATE_RE.test(value ?? "")) {
      console.error(`${a} needs a date YYYY-MM-DD`);
      process.exit(2);
    }
    if (a === "--since") since = value; else until = value;
    i += 1;
  } else if (a === "--run-dir") {
    if (!args[i + 1]) {
      console.error("--run-dir needs a directory");
      process.exit(2);
    }
    runDir = resolve(args[i + 1]);
    i += 1;
  } else if (a === "--json") {
    json = true;
  } else if (a.startsWith("--")) {
    console.error(`unknown option ${a}`);
    process.exit(2);
  } else {
    if (!existsSync(a)) {
      console.error(`consult directory not found: ${a}`);
      process.exit(2);
    }
    dirs.push(resolve(a));
  }
}

const explicitDirs = dirs.length > 0;
const consultDirs = explicitDirs ? dirs : dedupeDirs([...defaultConsultDirs(ROOT), ...discoverProjectConsultDirs(runDir)]);
const inWindow = (ts) => !((since && (typeof ts !== "string" || ts < since)) || (until && (typeof ts !== "string" || ts >= until)));

// 会审记录整批读一次：席位段按时间窗取用，归因与代理用完整记录（不受截断）。
const consultsAll = await collectConsults({ dirs: consultDirs, runDir });
const consults = consultsAll.filter((c) => inWindow(c.createdAt));
// 独立会审的排除面 = 全部会审记录的席位（不限时间窗）：窗外会审的席位也不当独立会审。
const standaloneReviews = explicitDirs
  ? []
  : await collectStandaloneReviews({ runDir, since, until, excludeRunIds: consultSeatRunIds({ dirs: consultDirs }) });
const lanes = aggregateSeatVerdicts(consults, standaloneReviews);

// 写代码谱系：转录事实一次读完，再按 --since/--until 过滤根运行的派发时间。
const { runs, unreadable } = await collectRunFacts({ runDir, inWindowFn: inWindow });
const all = buildLineages({ runs, consults: consultsAll });
const lineages = all.lineages.filter((lineage) => inWindow(lineage.dispatchAt));
const relationIncomplete = all.unattached
  + all.lineages.filter((lineage) => lineage.relationIncomplete && inWindow(lineage.dispatchAt)).length;
const transcriptIncomplete = all.lineages.filter((lineage) => lineage.transcriptIncomplete && inWindow(lineage.dispatchAt)).length;
const code = summarizeCodeLineages(lineages);
// 会审代理只计"窗内谱系"的被审运行（时间窗只决定哪些谱系进统计）；归因本身仍用
// 完整会审记录，两者都不会因为会审 createdAt 在窗外而变。
const inWindowRunIds = new Set();
for (const lineage of lineages) {
  for (const round of lineage.rounds) inWindowRunIds.add(round.runId);
}
const proxyConsults = consultsAll.filter((c) => typeof c.reviewedRunId === "string" && inWindowRunIds.has(c.reviewedRunId));
const proxies = aggregateReviewProxies({ consults: proxyConsults, runs });
const writeCode = selectWriteCodeCandidates(lineages);
const candidates = {
  writeCode: writeCode.candidates,
  writeCodeUncomparable: writeCode.uncomparable,
  firstFix: selectFirstFixCandidates({ consults: consultsAll, runs }),
  pass: selectPassCandidates({ consults: consultsAll, runs, nowMs: Date.now() }),
};

if (json) {
  console.log(JSON.stringify({
    code: {
      settledLineages: code.settledLineages,
      unsettledLineages: code.unsettledLineages,
      relationIncompleteLineages: relationIncomplete,
      transcriptIncompleteLineages: transcriptIncomplete,
      unreadableTranscripts: unreadable,
      lanes: code.lanes,
      lineages: code.lineages,
    },
    seats: {
      consults: consults.length,
      withTwoPlusRatedSeats: consults.filter((c) => ratedSeatCount(c) >= 2).length,
      standaloneReviews: standaloneReviews.length,
      lanes,
      proxies,
    },
    candidates,
  }, null, 2));
} else {
  console.log(renderLaneStats({
    codeStats: code,
    skipped: { relationIncomplete, transcriptIncomplete, unreadable },
    consults,
    standaloneReviews,
    lanes,
    proxies,
    candidates,
  }));
}
