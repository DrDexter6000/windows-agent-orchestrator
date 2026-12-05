// src/commands/runs.js
//
// TD-98 阶段 2b：runs command family 从 cli.js 拆出（行为不变，纯搬迁）。
//
// 第 228 批（TD-410）：命令族本体已按段拆出——等待族在 ./runsWait.js；只读查询族
//（gate/list/summary/prune/grep/scorecard/diagnose/dashboard）在 ./runsQuery.js；
// delivery review/reverify 在 ./runsDeliveryReview.js；continue/correct/delivery
// repackage/verify-commit/delivery/lineage-close/settle 在 ./runsLifecycle.js；
// 跨文件共用的小函数在 ./runsShared.js。第 227 批：run 文件枚举在 ./runsFiles.js，
// runs metrics 在 ./runsMetrics.js。
//
// 本文件只承载：RUNS_SUBCOMMANDS、runsCommand 分派（migrate-projects 内联分支仍
// 在此），以及对拆出模块的 re-export（保持原导出面，外部 import 一行不改）。

import { join, resolve, dirname } from "node:path";
import { planProjectsMigration, applyProjectsMigration, verifyProjectsMigration } from "../application/runsMigrateProjects.js";
import { productionProjectIo } from "../projectIdentity.js";
import { parseOptions } from "./shared.js";
import { runsMetricsCommand } from "./runsMetrics.js";
import { runsWaitCommand } from "./runsWait.js";
import {
  runsGateCommand,
  runsListCommand,
  runsSummaryCommand,
  runsPruneCommand,
  runsGrepCommand,
  runsScorecardCommand,
  runsDiagnoseCommand,
  runsDashboardCommand,
} from "./runsQuery.js";
import {
  runsDeliveryCommand,
  runsContinueCommand,
  runsCorrectCommand,
  runsVerifyCommitCommand,
  runsLineageCloseCommand,
  runsSettleCommand,
} from "./runsLifecycle.js";
export { runFileTimestampKey, sortRunFileNames } from "./runsFiles.js";
export { buildDashboard, parseDuration, runsDashboardCommand, runsGateCommand } from "./runsQuery.js";
export {
  RUNS_CONTINUE_FLAGS,
  RUNS_CORRECT_FLAGS,
  RUNS_CORRECT_BOOLEAN_FLAGS,
  RUNS_DELIVERY_REPACKAGE_FLAGS,
  runsDeliveryCommand,
} from "./runsLifecycle.js";

// TD-109: the full legal subcommand set of `runs`. `list` was previously only
// reachable through the silent fallthrough; it is now an explicit branch so the
// fail-closed unknown-subcommand error below cannot swallow it.
// TD-200③（2026-10-02）：导出供 docs-consistency 的 MCP↔CLI 映射表守卫派生核对
// （守卫从这里取 docs/usage.md 映射表里的 runs 子命令名）。
// TD-240（2026-10-08）：`verify-commit`——采纳协议承载命令（Lead 侧归因 +
// 集成后终验执行；不满足独立审计证据规格，见 docs/usage/delivery.md 采纳协议节）。
export const RUNS_SUBCOMMANDS = [
  "list", "summary", "prune", "grep", "metrics", "scorecard",
  "dashboard", "diagnose", "delivery", "wait", "gate", "verify-commit", "lineage-close",
  "settle",
  "continue", "correct",
  "migrate-projects",
];

async function runsCommand(args, config, deps) {
  const [sub, ...tail] = args;
  if (sub === "list") {
    await runsListCommand(args, config);
    return;
  }
  if (sub === "summary") {
    await runsSummaryCommand(tail, config);
    return;
  }
  if (sub === "prune") {
    await runsPruneCommand(tail, config);
    return;
  }
  if (sub === "grep") {
    await runsGrepCommand(tail, config);
    return;
  }
  if (sub === "metrics") {
    await runsMetricsCommand(tail, config);
    return;
  }
  if (sub === "scorecard") {
    await runsScorecardCommand(tail, config);
    return;
  }
  if (sub === "dashboard") {
    await runsDashboardCommand(tail, config);
    return;
  }
  if (sub === "diagnose") {
    await runsDiagnoseCommand(tail, config);
    return;
  }
  if (sub === "delivery") {
    await runsDeliveryCommand(tail, config);
    return;
  }
  // 第 137a 批：只在 MCP 有的两个操作的 CLI 入口（repackage 在 runs delivery 下）。
  if (sub === "continue") {
    await runsContinueCommand(tail, config, deps);
    return;
  }
  if (sub === "correct") {
    await runsCorrectCommand(tail, config, deps);
    return;
  }
  // TD-254（决定 0058）：线系闭合出口（Lead 显式放弃；dry-run 默认，--apply 执行）。
  if (sub === "lineage-close") {
    await runsLineageCloseCommand(tail, config);
    return;
  }
  // runner 已死运行的结算出口（Lead 显式结算；dry-run 默认，--apply 执行）。
  if (sub === "settle") {
    await runsSettleCommand(tail, config, deps);
    return;
  }
  if (sub === "wait") {
    await runsWaitCommand(tail, config, deps);
    return;
  }
  if (sub === "gate") {
    await runsGateCommand(tail, config, deps);
    return;
  }
  if (sub === "verify-commit") {
    await runsVerifyCommitCommand(tail, config, deps);
    return;
  }
  if (sub === "migrate-projects") {
    // TD-190 D3：存量分桶迁移。dry-run 默认（只读预览）；--apply 实迁（TD-256 批，
    // Owner 2026-10-11 goal 点名）；--verify 迁移后核对（只读）。
    // TD-256 修复（opus 会审 Q5-5）：--run-dir 生效（旧代码只认 config.runDir——
    // 在 worktree 里执行会对着空目录跑）。
    const mopts = parseOptions(tail);
    const runDir = resolve(mopts.runDir ?? config.runDir ?? "runs");
    if (runDir.toLowerCase().includes(".wao-worktrees")) {
      throw new Error(`migrate-projects 拒绝在 worktree 内执行（runDir=${runDir}）——请用受信安装根的中心 runs/`);
    }
    if (mopts.verify === true) {
      const manifestDir = join(dirname(runDir), ".wao", "migration", "td190-d3");
      const checked = verifyProjectsMigration({ runDir, manifestDir, io: productionProjectIo() });
      console.log(`[migrate-projects --verify] manifest 台账项 ${checked.dstTotal}；dst 缺席 ${checked.dstMissing.length}；sha 漂移 ${checked.shaMismatch.length}；根层剩余 ${checked.rootRemainder.length}；根层再现 ${checked.reappeared.length}；台账不可读 ${checked.manifestUnreadable ?? 0}/坏行 ${checked.badLines ?? 0}`);
      for (const x of checked.dstMissing.slice(0, 5)) console.log(`  dst 缺席: ${x.runId} -> ${x.dst}`);
      for (const x of checked.shaMismatch.slice(0, 5)) console.log(`  sha 漂移: ${x.runId}（迁移后有追加或损坏——只报告不回滚）`);
      for (const x of checked.reappeared.slice(0, 5)) console.log(`  根层再现: ${x.runId}（并发追加复活平铺文件——手工合并后重跑 apply）`);
      for (const n of checked.rootRemainder.slice(0, 10)) console.log(`  根层剩余: ${n}`);
      if (checked.dstMissing.length > 0 || checked.reappeared.length > 0 || (checked.manifestUnreadable ?? 0) > 0) process.exitCode = 1;
      return;
    }
    if (mopts.apply !== true) {
      const plan = planProjectsMigration({ runDir, io: productionProjectIo() });
      console.log(`[migrate-projects] rules=${plan.rulesVersion} DRY-RUN（只读，零写入；实迁须 --apply）`);
      console.log(`  扫描根层转录 ${plan.scanned} 个（runDir=${runDir}）；保留目录跳过：${plan.reservedDirsSkipped.join(", ") || "无"}`);
      for (const b of plan.buckets) {
        console.log(`  桶 ${b.slug}  项目键 ${b.projectKey}  ${b.fileCount} 文件 / ${(b.bytes / 1024).toFixed(1)} KB${b.skippedNonTerminal.length ? `  （非终态跳过 ${b.skippedNonTerminal.length}：${b.skippedNonTerminal.slice(0, 3).join(", ")}${b.skippedNonTerminal.length > 3 ? "…" : ""}）` : ""}`);
      }
      console.log(`  scratch 桶 ${plan.scratchFileCount} 文件 / ${(plan.scratchBytes / 1024).toFixed(1)} KB`);
      console.log(`  sandbox 桶 ${plan.sandboxFileCount} 文件 / ${(plan.sandboxBytes / 1024).toFixed(1)} KB${plan.sandboxHarnesses.length ? `（${plan.sandboxHarnesses.join("、")}）` : ""}`);
      console.log(`  无法归因 ${plan.unattributed.length} 个（--apply 时迁入 _unattributed 桶）${plan.unattributed.length ? `，例：${plan.unattributed[0].file}` : ""}`);
      // opus 终审 A 条件：按原因分类计数（D3 执行窗前必须摸清规模才能裁定）
      const byReason = {};
      for (const u of plan.unattributed) {
        const cat = /bare relative '\.'/.test(u.reason) ? "dot"
          : /cwd missing/.test(u.reason) ? "missing"
          : /realpath failed/.test(u.reason) ? "realpath-dead"
          : /relative path/.test(u.reason) ? "relative"
          : /worktrees/.test(u.reason) ? "bare-worktree"
          : "other";
        byReason[cat] = (byReason[cat] ?? 0) + 1;
      }
      const cats = Object.entries(byReason).map(([k, v]) => `${k}=${v}`).join(" ");
      if (cats) console.log(`    原因分布：${cats}`);
      if (plan.slugConflicts?.length) {
        console.log(`  **slug 冲突 ${plan.slugConflicts.length} 处（同 key 不同在档桶名——如实上报不合并）：**`);
        for (const c of plan.slugConflicts.slice(0, 5)) console.log(`    ${c.key}: ${c.bucketSlug} vs ${c.conflictingSlug}（${c.file}）`);
      }
      if (plan.parseFailures.length) {
        console.log(`  解析失败 ${plan.parseFailures.length} 个（首事件形状异常，如实列出）：`);
        for (const f of plan.parseFailures.slice(0, 5)) console.log(`    ${f.file}: ${f.reason}`);
      }
      return;
    }
    // --apply：环境门 + 实迁。
    const { listRuns } = await import("../application/runList.js");
    const active = await listRuns({ runDir, activeOnly: true });
    const activeRuns = (active?.runs ?? active?.items ?? []);
    if (activeRuns.length > 0) {
      console.error(`[migrate-projects --apply] 拒绝：存在 active run（${activeRuns.map((r) => r.runId).slice(0, 5).join(", ")}）——等全部终态后再迁`);
      process.exitCode = 1;
      return;
    }
    console.log(`[migrate-projects --apply] runDir=${runDir}`);
    console.log("  操作员前置条件：无并发 WAO 写操作（decide/reverify/lineage-close 追加）进行中——追加者持旧路径会在迁移后复活平铺文件（响亮失败，可由 --verify 点名）。");
    const manifestDir = join(dirname(runDir), ".wao", "migration", "td190-d3");
    const result = applyProjectsMigration({ runDir, manifestDir, io: productionProjectIo() });
    const t = result.totals;
    console.log(`  manifest: ${result.manifestPath}`);
    if (result.manifestUnreadable > 0 || result.badLines > 0) {
      console.log(`  **台账可观测性警告：manifestUnreadable=${result.manifestUnreadable} badLines=${result.badLines}（既往台账不可读=续跑证明面受损，人工核对后再继续）**`);
    }
    console.log(`  实迁完成：scanned=${t.scanned} migrated=${t.migrated} already=${t.alreadyMigrated} droppedFlatTwin=${t.droppedFlatTwin} keptNonTerminal=${t.keptNonTerminal} twinConflicts=${t.twinConflicts} factBucketMismatches=${t.factBucketMismatches} failures=${t.failures} anomalies=${t.anomalies}`);
    for (const it of result.items.filter((x) => x.status.startsWith("refused") || x.status.startsWith("failed") || x.status.startsWith("anomaly")).slice(0, 10)) {
      console.log(`    ${it.status}: ${it.runId}${it.detail ? `（${it.detail}）` : ""}`);
    }
    // 验收 sol#6：明确拒绝（factBucketMismatches/twinConflicts）也是失败退出——
    // 拒绝返回 0 会把"有项未处理"伪装成成功。
    if (t.failures > 0 || t.anomalies > 0 || t.twinConflicts > 0 || t.factBucketMismatches > 0) process.exitCode = 1;
    return;
  }
  if (sub === "forecast") {
    throw new Error("runs forecast has been removed; use observed run facts instead of token estimates");
  }
  // Bare `runs` — no subcommand (undefined / empty token / flags-only) — keeps
  // the legacy list fallthrough byte-for-byte (TD-109 backward compat).
  if (sub === undefined || sub === "" || sub.startsWith("--")) {
    await runsListCommand(args, config);
    return;
  }
  // TD-109 fail-closed: an unknown non-empty subcommand used to silently fall
  // through to the run list and exit 0. It now throws a fixed error naming
  // every legal subcommand so a typo (e.g. `runs waitx`) cannot masquerade as
  // a successful command.
  throw new Error(
    `unknown runs subcommand: ${sub} (valid subcommands: ${RUNS_SUBCOMMANDS.join(", ")})`,
  );
}

export { runsCommand };
