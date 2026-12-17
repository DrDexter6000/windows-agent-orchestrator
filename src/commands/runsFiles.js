// src/commands/runsFiles.js
//
// TD-410 试点（第 227 批）：runs 族的 run 文件枚举段从 src/commands/runs.js 原样拆出
// （纯搬迁，行为不变）；runFileTimestampKey/sortRunFileNames 由 runs.js re-export 保持原导出面。

import { existsSync } from "node:fs";
import { basename } from "node:path";

import { listTranscriptsDeep } from "../projectBuckets.js";

// TD-153(d2): runId/wf id 的内嵌时间戳前缀（`run_`/`wf_` + 固定宽 17 位 UTC
// 毫秒时间戳；wf_ 为历史兼容——workflow 层已由决定 0094 退役，仅旧归档文件）。
const RUN_FILE_TS_RE = /^(?:run|wf)_(\d{17})/;

/**
 * TD-153(d2): 单个 runDir 文件名的时间戳排序键（无时间戳前缀 → null）。纯函数。
 */
export function runFileTimestampKey(name) {
  const m = name.match(RUN_FILE_TS_RE);
  // auditor F2：17 位毫秒时间戳超 Number.MAX_SAFE_INTEGER（≈9.007e15 < 2.026e16），
  // Number 化丢低位精度——相邻毫秒会碰撞后落回字典序（wf_/run_ 形状前缀序错位）。
  // 固定宽 17 位数字串的字典序 ≡ 数值序，直接返回字符串比较。
  return m ? m[1] : null;
}

/**
 * TD-153(d2): runs grep/prune 的输出序 SSOT。
 *
 * 评估结论：裸字典序 `.sort()` 对单一形状前缀的标准 id（等宽 17 位数字时间
 * 戳）恰好等于创建序——但它把两类文件放错位：自定义 runId（派发可指定，仅
 * 字母数字校验、无时间戳保证）落在与创建时间无关的字典序位置；run_* 与
 * wf_* 按形状前缀分组而非按时间交错。修法（最小、无大重构）：按时间戳前缀数值升序
 * （=创建序，run_* 与 wf_* 按时间交错）；无时间戳前缀的文件殿后、彼此保持字典
 * 序；同毫秒并列回退字典序决胜。纯 run_* 标准语料下与旧 `.sort()` 同序
 * （等宽数字串的数值比较 ≡ 字典序）；wf_* 混入时从"形状前缀分组"变为时间
 * 交错、自定义 id 从任意字典序位变为殿后——正是要修的错位。
 *
 * 导出供测试做纯函数验证（零 fs 依赖）。list/summary/metrics/dashboard 不经
 * 此序（各自按 updatedAt 等重排），消费面只有 grep/prune 的输出行序。
 */
export function sortRunFileNames(names) {
  return [...names].sort((a, b) => {
    const ta = runFileTimestampKey(a);
    const tb = runFileTimestampKey(b);
    if (ta !== null && tb !== null && ta !== tb) return ta < tb ? -1 : 1; // 等宽 17 位数字串比较（F2 修复）
    if (ta !== null && tb === null) return -1; // 有时间戳在前，无时间戳殿后
    if (ta === null && tb !== null) return 1;
    return a < b ? -1 : a > b ? 1 : 0; // 并列/双双无时间戳：字典序决胜（总序，跨平台确定）
  });
}

export async function loadRunFiles(runDir, { io } = {}) {
  if (!(io?.existsSync ?? existsSync)(runDir)) return [];
  // D2-②b：深层枚举（根层 + projects/* 桶内）——返回绝对路径（决定 0050：
  // 归档根仍从基础 runDir 推导，与桶内文件位置无关）。
  const entries = listTranscriptsDeep(runDir, io ? { io } : undefined);
  const byName = new Map(entries.map((e) => [e.name, e.path]));
  return sortRunFileNames([...byName.keys()]).map((name) => byName.get(name));
}

/**
 * TD-102: 只加载 run_*.jsonl（排除 wf_* 历史工作流转录——决定 0094 退役后
 * 不再新增，读侧兼容）。
 * list/summary/metrics --summary/dashboard 使用此函数——
 * wf_* 转录不是 worker run，不应计入 run 聚合。
 * grep/prune 保持 loadRunFiles（所有 .jsonl）。
 */
export async function loadRunOnlyFiles(runDir) {
  const files = await loadRunFiles(runDir);
  // D2-②b：files 现为绝对路径——run_ 前缀按 basename 判（TD-102 不变量不变）。
  return files.filter((f) => basename(f).startsWith("run_"));
}
