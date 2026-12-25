// src/commands/worktree.js
//
// worktree command family：
//   worktree list [--cwd DIR]
//   worktree remove <path>
//   worktree reclaim [--cwd DIR] [--include <runId>]... [--ref-root <dir>]... --out <plan.json> [--run-dir DIR]
//   worktree reclaim --apply <plan.json> --expect-sha256 <hex> [--run-dir DIR]
//
// reclaim 的数据逻辑在 ../application/worktreeReclaim.js（计划=只读普查分类；
// apply=只执行 sha256 绑定的已批准计划）。本文件只做 CLI 适配。
//
// --ref-root（可重复）：额外的引用面目录，目录下的 .md 文件也纳入 7 位短 SHA
// 收集（计划记下这份清单，计划 sha 绑定它；apply 不重给）。
//
// 依赖：
//   - 外部模块：../isolation.js（listWorktrees/removeWorktree）
//   - 应用服务：../application/worktreeReclaim.js（planWorktreeReclaim/applyWorktreeReclaim）
//   - 共享工具：./shared.js（parseOptions，纯函数）
//   - node built-in：fs（existsSync/statSync）、path（join/resolve）

import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { linkedWorktreeEntry, listWorktrees, pathPresent, removeWorktree } from "../isolation.js";
import {
  planWorktreeReclaim, applyWorktreeReclaim, RECENT_BOUND_EVENT_MS, RECLAIM_REFUSAL_CODES,
} from "../application/worktreeReclaim.js";
import { readInstallRoot, resolveConfigPath } from "../installRoot.js";
// TD-319：本命令自己往 stderr 打的报错与提示也走统一渲染（拼进的路径、
// 拒绝明细、异常消息里的控制字符显示为转义写法，不能伪造一行）。
import { renderErrorText } from "../safeText.js";
import { lanesDocForCall, parseOptions } from "./shared.js";
// 回收期的注册表句柄：命令入口合成一次，整批会话释放共用同一个（不逐 run 重读）。
import { readRegistryAttempt } from "../registry.js";

/** --include 可重复给出：手收全部值（parseOptions 只对 --tag 做重复收集）。
 * `--include <id>` 与 `--include=<id>` 两种写法都收；等号写法静默忽略会让
 * 调用者以为点了名。 */
function collectRepeat(rest, flag) {
  const values = [];
  const eq = `${flag}=`;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === flag && i + 1 < rest.length && !rest[i + 1].startsWith("--")) {
      values.push(rest[i + 1]);
      i += 1;
    } else if (rest[i].startsWith(eq)) {
      values.push(rest[i].slice(eq.length));
    }
  }
  return values;
}

/** --ref-root 可重复给出：手收并校验（`--ref-root <dir>` 与 `--ref-root=<dir>`
 * 两种写法都收）。缺值（落在行尾，或后面紧跟另一个 -- 旗标）、空串、只有空白
 * 一律当场拒绝——丢掉旗标等于少扫一个引用面，空值 resolve 出来是当前目录，
 * 两者都会让"未被引用"的证据失效（第 209 批 sol 会审必改）。 */
function collectRefRoots(rest) {
  const values = [];
  const eq = "--ref-root=";
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--ref-root") {
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(
          "worktree reclaim --ref-root 缺值：需要一个目录（--ref-root <dir>）；不能落在行尾，也不能紧跟另一个 -- 旗标"
          + "——丢掉这个旗标等于少扫一个引用面",
        );
      }
      values.push(next);
      i += 1;
    } else if (token.startsWith(eq)) {
      values.push(token.slice(eq.length));
    }
  }
  return values.map((raw) => {
    const value = raw.trim();
    if (value.length === 0) {
      throw new Error(
        "worktree reclaim --ref-root 的值为空：需要一个目录（--ref-root <dir>）；空白不算目录",
      );
    }
    return resolve(value);
  });
}

async function worktreeReclaimCommand(rest, config) {
  const options = parseOptions(rest);
  const repoCwd = resolve(options.cwd ?? config.cwd ?? process.cwd());
  // --ref-root（可重复）：额外的引用面目录（如维护者私有记录目录）。缺值/空值
  // 由 collectRefRoots 当场拒绝；显式给的名字必须存在——拼错了静默当没事，
  // 等于"未被引用"少了证据；所以这里 fail-fast，不把不存在的目录交给扫描器
  // 当 ENOENT 吞掉。
  const refRoots = collectRefRoots(rest);
  for (const root of refRoots) {
    if (!existsSync(root) || !statSync(root).isDirectory()) {
      throw new Error(`worktree reclaim --ref-root 不是存在的目录：${root}`);
    }
  }
  // 运行目录：缺省（与相对的 config.runDir）锚在 WAO 安装根（照 cli.js 全局
  // bin 对 config.runDir 的处理），不锚在进程当前目录——--cwd 指向的是被清退
  // 仓库，从别的检出里跑命令时，cwd 下的 runs/ 不是转录库。显式 --run-dir 是
  // 显式覆盖，按进程当前目录解析、从不重锚（installRoot.js 的契约）。
  const runDir = options.runDir
    ? resolve(options.runDir)
    : resolveConfigPath(config.runDir ?? "runs", readInstallRoot());
  if (options.apply) {
    if (refRoots.length > 0) {
      // 计划里已记下生成时的 ref-root 清单并被 sha 绑定；apply 重给一份会让人误以为
      // 它影响判定（实际只认计划）。静默忽略一个显式旗标是这组命令禁止的形状。
      throw new Error("worktree reclaim --apply 不接受 --ref-root：ref-root 清单已记进计划并被计划 sha 绑定；重出计划时再给");
    }
    if (!options.expectSha256) {
      // b78：报错里写出命令形状——Lead 不该靠猜拼参数（值见生成计划时打印的整行命令）。
      throw new Error(
        "worktree reclaim --apply requires --expect-sha256 <hex>（生成计划时打印的 sha256）；"
        + "命令形状：wao worktree reclaim --apply <plan.json> --expect-sha256 <hex> --run-dir <生成时的 run-dir>",
      );
    }
    const result = await applyWorktreeReclaim({
      planPath: resolve(options.apply),
      expectSha256: String(options.expectSha256),
      runDir,
      // 第 242a 批第 2 轮（TD-422）：收下时不再当场释放上游会话——回收时按注册表
      // 生效条目释放；命令入口合成一次句柄，整批共用。读取失败的原错误也一并下传：
      // 记 `no_release/capability_or_session_absent`（与 main 同一条记录），不冒充
      // "注册表没配置"。
      registryAttempt: await readRegistryAttempt(
        resolve(config.registry ?? "config/agents.json"),
        lanesDocForCall({}, config, config?.loadLanesConfigFn),
      ),
    });
    if (result.refused) {
      if (!RECLAIM_REFUSAL_CODES.includes(result.refused)) {
        throw new Error(`worktree reclaim --apply 拒绝码越闭集：${result.refused}`);
      }
      console.error(renderErrorText(`[worktree reclaim] 整体拒绝（零删除）：${result.refused}${result.detail ? `（${result.detail}）` : ""}`));
      process.exitCode = 1;
      return;
    }
    for (const r of result.results) {
      const why = r.reason ? `（${r.reason}${r.detail ? `：${r.detail}` : ""}）` : "";
      // 克隆面（谱系/只读复用）没有 runId 时用它自己的名字，别打一行 null。
      const who = r.runId ?? r.cloneName ?? null;
      console.log(`  ${r.action} ${who}${r.branch ? ` ${r.branch}` : ""} -> ${r.outcome}${why}`);
    }
    // TD-374：脏树删前备份了几棵、存在哪里（跳过的树与原因已在上面逐项列出，如
    // dirty_backup_failed / dirty_backup_too_large——跳过的树没删、分支也没删）。
    if (result.dirtyBackups?.length) {
      console.log(`  脏树备份 ${result.dirtyBackups.length} 棵（删前存下受控改动 diff 与未忽略新文件副本，被忽略的文件不备份）：${join(result.preserveDir, "dirty")}`);
    }
    if (result.countsAfter) {
      console.log(`  worktrees ${result.countsBefore.worktrees} -> ${result.countsAfter.worktrees}；wao/* 分支 ${result.countsBefore.waoBranches} -> ${result.countsAfter.waoBranches}`);
    }
    const cats = Object.entries(result.byCategory ?? {}).filter(([, v]) => v > 0).map(([c, v]) => `${c}=${v}`).join(" ");
    if (cats) console.log(`  分类计数（按 runId，沿用计划，含无独立条目的共享成员）：${cats}`);
    const exec = Object.entries(result.executionCounts ?? {}).filter(([, v]) => v > 0).map(([k, v]) => `${k}=${v}`).join(" ");
    if (exec) console.log(`  执行结果（按条目计，一个 runId 的树/分支条目各计一次）：${exec}`);
    // 第 242a 批第 2 轮（TD-422）：回收期上游会话释放摘要（逐项写进记录 results.json）。
    if (result.sessionReleases?.length) {
      const deleted = result.sessionReleases.filter((r) => r.outcome === "deleted").length;
      console.log(`  上游会话释放（回收期）：${result.sessionReleases.length} 个运行处理，${deleted} 个已删除；逐项见记录`);
    }
    if (result.bundlePath) console.log(`  bundle：${result.bundlePath}（sha256 ${result.bundleSha256}）`);
    // 有异常面（stale 登记 / 删分支阶段实时登记读不出 / 中途异常 / 记录写失败）
    // 时不打印"完成"，以非零退出码结束；已删除的部分已在上面照实列出。
    if (result.recordsWriteFailed) {
      console.error(renderErrorText(`[worktree reclaim] 记录写入失败（保全目录 ${result.preserveDir ?? "未建立"}）——删除已执行但无审计记录，人工核查后处置`));
      process.exitCode = 1;
      return;
    }
    if (result.aborted) {
      console.error(renderErrorText(`[worktree reclaim] 中途异常中止：${result.aborted.message}——已执行部分已在上面如实列出`));
      console.log(`  记录：${result.preserveDir ?? "（未建立）"}`);
      process.exitCode = 1;
      return;
    }
    if (result.liveRegistrationUnreadable) {
      // 删分支阶段实时登记读不出：无法证明没有 worktree 检出待删分支，
      // update-ref -d 又不提供检出保护——全部分支已按 live_registration_unreadable
      // 跳过，分支原样保留。
      console.error("[worktree reclaim] 删分支阶段的实时登记读取失败——全部分支跳过（live_registration_unreadable），未删除任何分支；树与空壳的结果见上面的逐项；重试或排查 git 状态后重出计划");
      console.log(`  记录：${result.preserveDir}`);
      process.exitCode = 1;
      return;
    }
    if (result.staleRegistrations?.length) {
      // 本命令不做仓库级 prune：stale 登记不清、持有它的分支保守跳过，提示走
      // 通用清扫后重出计划。
      console.error(renderErrorText(`[worktree reclaim] 目录缺失的在册登记 ${result.staleRegistrations.length} 条（未清理）：${result.staleRegistrations.join("；")}——走 serve 维护 / runs verify-commit 的通用清扫后重出计划`));
      console.log(`  记录：${result.preserveDir}`);
      process.exitCode = 1;
      return;
    }
    // TD-493：计划条目全部在 apply 被跳过（0 项真正回收/删除）时不打印"完成"，
    // stderr 打醒目提示并以退出码 1 结束（记录目录仍照常给出）。keep 项的 outcome=kept
    // 是计划保留项记账（如 source_worktree 恒在），不算回收动作也不稀释全跳过判定。
    const actionResults = result.results.filter((r) => r.outcome !== "kept");
    if (actionResults.length > 0 && actionResults.every((r) => r.outcome === "skipped")) {
      console.error(renderErrorText(`[worktree reclaim] 全部 ${actionResults.length} 项均被跳过（0 项回收），请检查上方跳过原因并处理后重出计划`));
      console.log(`  记录：${result.preserveDir}`);
      process.exitCode = 1;
      return;
    }
    console.log(`[worktree reclaim] 完成。记录：${result.preserveDir}`);
    return;
  }
  if (!options.out) {
    throw new Error("worktree reclaim 需要 --out <plan.json>（只读计划模式）或 --apply <plan.json>（执行模式）");
  }
  const { plan, planSha256, warning } = await planWorktreeReclaim({
    repoCwd,
    runDir,
    includeRunIds: collectRepeat(rest, "--include"),
    refRoots,
    outPath: resolve(options.out),
  });
  if (warning) console.error(renderErrorText(`[worktree reclaim] 提示：${warning}`));
  const byCategory = plan.counts.byCategory;
  const kept = Object.entries(byCategory).filter(([c]) => c !== "reclaim").reduce((n, [, v]) => n + v, 0);
  console.log(`[worktree reclaim] 计划写出：${resolve(options.out)}（只读，未动任何树/分支/转录）`);
  console.log(`  计划 sha256：${planSha256}（--apply 须带同一值，且 --run-dir 须与生成时一致）`);
  // b78 续修：可照抄的 apply 命令（实际值）——路径用双引号括起，含空格的路径
  // 照抄才能跑（PowerShell/cmd/Git Bash 都认双引号）；sha256 是十六进制，无需
  // 引号。路径里出现双引号时无法安全包裹，就不打印照抄行（sha256 行仍在）。
  const planPath = resolve(options.out);
  if (!planPath.includes('"') && !runDir.includes('"')) {
    console.log(`  照抄执行：wao worktree reclaim --apply "${planPath}" --expect-sha256 ${planSha256} --run-dir "${runDir}"`);
  }
  console.log(`  普查：worktrees ${plan.counts.worktrees}，wao/* 分支 ${plan.counts.waoBranches}；保留 ${kept}，回收 ${byCategory.reclaim ?? 0}`);
  if ((plan.refRoots ?? []).length > 0) {
    console.log(`  额外引用面（--ref-root，已记进计划并被 sha 绑定）：${plan.refRoots.join("、")}`);
  }
  const summary = Object.entries(byCategory).filter(([, v]) => v > 0).map(([c, v]) => `${c}=${v}`).join(" ");
  console.log(`  分类计数（按 runId，含无独立条目的共享成员）：${summary}`);
  // 会审谱系克隆（TD-371）在 run-dir 自己的 .consult-lineage/clones/ 下、不在任何源仓里，计划
  // 单列一面；apply 照这里的清单处置——所以回收项和计数要在 apply 之前就列出来。
  const lineage = plan.lineageClones ?? [];
  if (lineage.length > 0) {
    const counts = plan.counts.lineageClones ?? { keep: 0, reclaim: 0 };
    console.log(`  会审谱系克隆（run-dir 下 .consult-lineage/clones，覆盖所有源仓）：回收 ${counts.reclaim}，保留 ${counts.keep}`);
    for (const c of lineage.filter((i) => i.action === "reclaim")) {
      const last = Number.isFinite(c.lastUsedAt) ? new Date(c.lastUsedAt).toISOString() : "无";
      console.log(
        `  回收谱系克隆 ${c.cloneName}  原因=${c.reason}  最后使用=${last}  源仓=${c.workspace ?? "无"}`
        + (c.dirty ? "  脏克隆：删除前先把未保存内容备份进记录的 dirty/" : ""),
      );
    }
  }
  // 只读复用克隆（TD-310）在 run-dir 自己的 .lead-workspace/clones/ 下，同样单列一面。
  const leadWorkspace = plan.leadWorkspaceClones ?? [];
  if (leadWorkspace.length > 0) {
    const counts = plan.counts.leadWorkspaceClones ?? { keep: 0, reclaim: 0 };
    console.log(`  只读复用克隆（run-dir 下 .lead-workspace/clones）：回收 ${counts.reclaim}，保留 ${counts.keep}`);
    for (const c of leadWorkspace.filter((i) => i.action === "reclaim")) {
      const last = Number.isFinite(c.lastUsedAt) ? new Date(c.lastUsedAt).toISOString() : "无";
      console.log(
        `  回收只读复用克隆 ${c.cloneName}  原因=${c.reason}  代数=${c.epoch ?? "?"}  最后使用=${last}`
        + `  槽键=${c.keyHash ? `${c.keyHash.slice(0, 16)}…` : "无（无槽）"}`,
      );
    }
  }
  // 第 256 批：独立复用槽文件（共享槽忙时 fresh 派发认领的那些）在 run-dir 的 .session-reuse/
  // 下，同样单列一面——计划里的回收项就是 apply 的删除清单。
  const standaloneSlots = plan.standaloneSlots ?? [];
  if (standaloneSlots.length > 0) {
    const counts = plan.counts.standaloneSlots ?? { keep: 0, reclaim: 0 };
    console.log(`  独立复用槽（run-dir 下 .session-reuse，只列带独立标记的条目）：回收 ${counts.reclaim}，保留 ${counts.keep}`);
    for (const c of standaloneSlots.filter((i) => i.action === "reclaim")) {
      const last = Number.isFinite(c.lastUsedAt) ? new Date(c.lastUsedAt).toISOString() : "无";
      console.log(
        `  回收独立槽 ${c.keyHash ? `${c.keyHash.slice(0, 16)}…` : "?"}  运行=${c.runId ?? "?"}`
        + `  原因=${c.reason}  最后使用=${last}`,
      );
    }
  }
  // B92（第 133 批修订）：分类计数只显示 running=N，看不出里面有多少是"近期有
  // 计入活动"的保留项——它们不是回收不了，只是要等静默窗过去。近期活动不含
  // Lead 的记账事件（裁决、谱系关闭、收集等，见 worktreeReclaim 的
  // RECENT_ACTIVITY_IGNORED_EVENT_TYPES）。有这类项时多打一行固定说明；没有
  // 时输出逐字不变；分钟数由常量派生。
  const recentEventKept = plan.items.filter((i) => i.reason === "recent_event").length;
  if (recentEventKept > 0) {
    console.log(`  其中 ${recentEventKept} 项最近 ${Math.round(RECENT_BOUND_EVENT_MS / 60_000)} 分钟内有 worker 或 WAO 活动，静默窗过后重新生成计划即可按规则判定（Lead 的裁决、谱系关闭、收集记录不重置窗口）`);
  }
  // 逐条打印回收项——审阅计划时要看的审批事实（同一 runId 的树/
  // 分支条目只打一行；已并入与 cherry 数沿用条目 info 字段）。
  const reclaimRuns = new Map();
  for (const item of plan.items) {
    if (item.category !== "reclaim") continue;
    if (!reclaimRuns.has(item.runId)) reclaimRuns.set(item.runId, { runId: item.runId, facts: item.facts ?? {} });
    const entry = reclaimRuns.get(item.runId);
    if (item.action === "remove_tree" && (item.notes ?? []).some((n) => n.includes("脏树"))) entry.dirty = true;
    if (item.action === "remove_tree" && Array.isArray(item.inTreeIgnoredLinks) && item.inTreeIgnoredLinks.length > 0) {
      entry.inTreeIgnoredLinks = item.inTreeIgnoredLinks;
    }
    // 嵌套项（父树是关联工作树）：审阅时要看得见删的是哪棵、挂在谁下面。
    if ((item.action === "remove_tree" || item.action === "rmdir_husk") && typeof item.scopeRoot === "string") {
      entry.nestedTarget = item.treePath;
      entry.nestedParent = item.scopeRoot;
    }
    if (item.info) {
      entry.mergedIntoMain = item.info.mergedIntoMain;
      entry.cherryPlus = item.info.cherryPlus;
    }
  }
  for (const r of [...reclaimRuns.values()].sort((a, b) => (a.runId < b.runId ? -1 : 1))) {
    // lastDecision / terminalState 只在转录可读且无孪生时在场：三处都没有转录与读不出是两回事。
    const absent = r.facts.transcriptLocations?.length ? "（转录不可读或有孪生）" : "（无转录）";
    const decision = "lastDecision" in r.facts ? r.facts.lastDecision : absent;
    const terminal = "terminalState" in r.facts ? (r.facts.terminalState ?? "（无状态事件）") : absent;
    const locations = r.facts.transcriptLocations?.length ? r.facts.transcriptLocations.join("+") : "无";
    const parts = [
      `  回收 ${r.runId}`,
      `决定=${decision}`,
      `终态=${terminal}`,
      `转录=${locations}`,
    ];
    if (r.nestedParent) parts.push(`目标=${r.nestedTarget}`, `父树=${r.nestedParent}`);
    if (r.mergedIntoMain !== undefined) {
      parts.push(`已并入=${r.mergedIntoMain ? "是" : "否"}`, `cherry+=${r.cherryPlus ?? "?"}`);
    }
    if (r.dirty) parts.push("脏树：删除即丢弃未提交内容");
    if (r.inTreeIgnoredLinks) {
      parts.push(`本树内被忽略目录链接 ${r.inTreeIgnoredLinks.length} 个（${r.inTreeIgnoredLinks.join("、")}）：执行时先摘链接再删树`);
    }
    console.log(parts.join("  "));
  }
}

/**
 * worktree 命令：列出/删除/清退 worktree。
 * 能力层（listWorktrees/removeWorktree）早已实现，本命令只是 CLI 暴露。
 */
async function worktreeCommand(args, config) {
  const [sub, ...rest] = args;
  const options = parseOptions(rest);
  const cwd = resolve(options.cwd ?? config.cwd ?? process.cwd());
  if (sub === "list") {
    const wts = await listWorktrees(cwd);
    console.log(JSON.stringify(wts, null, 2));
    return;
  }
  if (sub === "remove") {
    const target = rest.find((a) => !a.startsWith("--"));
    if (!target) throw new Error("worktree remove requires <path>");
    let path = resolve(target);
    // removeWorktree 强删目录：独立仓库（只读运行的私有克隆、主检出）与普通目录交给它，会不经
    // 任何检查被删掉，所以这里只放行链接工作树。目录已不在时 removeWorktree 本就什么都不做。
    // 在不在盘上用 pathPresent（lstat，不跟进链接）：悬空的链接 existsSync 看不见，会被当成
    // "已经不在"、跳过下面的检查并打印 removed，而链接其实还在盘上。
    if (pathPresent(path)) {
      const entry = linkedWorktreeEntry(path);
      if (!entry) {
        throw new Error(
          `worktree remove 只删 git 登记在册的链接工作树：${path} 不是，未删除。` +
          "只读运行的私有克隆怎么清理见 wao manual maintenance \"worktree 清理失败\"",
        );
      }
      if (entry.locked) {
        throw new Error(`${path} 已用 git worktree lock 上锁，未删除；确要删除先 git worktree unlock`);
      }
      // 按 git 登记的路径删：经 junction 给出的路径，强删兜底只会删掉 junction 本身。
      path = resolve(entry.path);
    }
    const outcome = await removeWorktree(path);
    if (!outcome.removed || pathPresent(path)) {
      throw new Error(
        `${path} 删除失败，目录仍在（常见是有进程以它为当前目录或占着里面的文件），` +
        "见 wao manual maintenance \"worktree 清理失败\"",
      );
    }
    // 树删净了但 git 里本树的登记没清掉（相对路径登记认不出、管理目录被进程占着等）：如实
    // 报错、非零退出，不打印 removed——残留的登记会让 git 一直把它当成一棵在册的树。
    if (outcome.registrationLeft) {
      throw new Error(
        `${path} 的目录已删除，但 git 里它的登记没清掉（${outcome.registrationLeft}）。` +
        "结束占用该管理目录的进程后，走 serve 维护 / runs verify-commit 的通用清扫（git worktree prune）清掉",
      );
    }
    console.log(JSON.stringify({ removed: path }));
    return;
  }
  if (sub === "reclaim") {
    await worktreeReclaimCommand(rest, config);
    return;
  }
  throw new Error(`Unknown worktree subcommand: ${sub ?? "(none)"} (expected: list | remove | reclaim)`);
}

export { worktreeCommand };
