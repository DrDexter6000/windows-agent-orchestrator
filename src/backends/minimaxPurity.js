// src/backends/minimaxPurity.js
//
// minimax-code 车道的 worker 纯净判定（可选后端能力 workerPurityAdvice 的实现体，
// MinimaxCodeBackend 一行委托；doctor 经 factory 的 workerPurityAdviceFor 查询）。
//
// 判定：车道 env 的 MINIMAX_DATA_DIR 数据目录里 config.yaml 的
// skills.external.sources 三项个人技能源（user-cc / user-codex / user-agents）
// 全部 `enabled: false` → 纯净（null）；缺任何一项（没写 / 值不是字面量 false /
// 解析不出）→ { detail, fix }。
//
// 零泄漏纪律：config.yaml 存着使用者的 API key——解析只取那三项的开关值，文件
// 其余内容不回显、不进 detail/fix、不进错误信息；文件读不了 / 超过 1 MiB 按
// "没设"处理，不报错。
//
// 纯事实模块：不含后端身份串（census 轴）、不按运行时名分支；对 ./minimaxCode.js
// 的 import 只取 env 名常量，且只在函数体内使用（ESM 循环安全：本模块被
// minimaxCode.js 顶层导入，函数体执行时常量已初始化）。

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { MINIMAX_DATA_DIR_ENV } from "./minimaxCode.js";

/** config.yaml 超过 1 MiB 按"读不了"处理（不读大文件进内存）。 */
export const MINIMAX_CONFIG_MAX_BYTES = 1_048_576;

// 个人技能源三项（闭集；doctor 的 detail/fix 从这里派生，不另抄字面量）。
export const MINIMAX_USER_SKILL_SOURCES = ["user-cc", "user-codex", "user-agents"];

/** 去掉行尾注释：`#` 行首或前面有空白才算注释（值里紧贴字符的 # 不截断）。 */
function stripLineComment(line) {
  const hit = /(^|\s)#/.exec(line);
  return hit ? line.slice(0, hit.index) : line;
}

/** 剥注释后的 `key: value` 切分；不是键值行返回 null。父键 valueText 为空。 */
function keyValue(line) {
  // 冒号后必须是空白或行尾：`enabled:false`、`user-cc:{ … }` 在 YAML 里不是键值
  // 对（plain 标量）——认不出按"没设"，不做去空格兼容。
  const m = /^([ \t]*)([A-Za-z0-9_.-]+):(?:[ \t]+(.*))?$/.exec(line);
  if (!m) return null;
  return { indent: m[1].length, key: m[2], valueText: (m[3] ?? "").trim() };
}

/**
 * 跳过块标量正文：`note: |` / `note: >`（含 `|-`、`>+`、`|2-` 等指示符）之后
 * 缩进更深的行是字符串内容，不是键。写法与 src/application/hostRegistrationProbe.js
 * 的 scanYamlLines 同款（该实现未导出且 backends 不上向依赖 application，无法
 * 直接 import——就地同构，语义与它一致，不分叉）。
 */
function stripBlockScalarBodies(lines) {
  const out = [];
  let blockIndent = -1;
  for (const line of lines) {
    if (line.trim() === "") continue;
    const indent = /^[ \t]*/.exec(line)[0].length;
    if (blockIndent >= 0) {
      if (indent > blockIndent) continue;
      blockIndent = -1;
    }
    if (/:\s*[|>](?:[+-]?\d+|\d+[+-]?|[+-])?\s*$/.test(line)) blockIndent = indent;
    out.push(line);
  }
  return out;
}

/**
 * minimax config.yaml 里 skills.external.sources 的三项个人技能源中，**没有**
 * 被认成 `enabled: false` 的项。零泄漏：只返回项名，绝不返回文件原文。
 * 认法（不加 YAML 依赖，只认常见的：
 *   - 先去掉首行 BOM 与行尾注释（`skills:` 等父键后可带注释），并跳过块标量
 *     （`note: |` 等）的缩进正文——那是字符串不是键；
 *   - 键冒号后必须是空白或行尾（`enabled:false`、`user-cc:{ … }` 不是键值对，
 *     不做去空格兼容）；
 *   - 用缩进栈定位 skills: → external: → sources: 链——skills 必须在顶层
 *     （没有更外层键），external 必须是 skills 的直接子键、sources 必须是
 *     external 的直接子键（缩进回退到父级或更浅即出块），无关段里的同名键、
 *     没有顶层 skills: 的 external:/sources: 链都不算；
 *   - 三项只认 sources 的直接子键（同名项只认第一个直接子键层的）；
 *   - 项的两种写法：flow `user-cc: { enabled: false, path: x }`（enabled 只认
 *     该映射的**顶层**键），或分行 `user-cc:` 后**直接子键**层的 `enabled: false`
 *     （更深的后代键不算）；
 *   - 值只认字面量小写 true/false——带引号、表达式、花括号外的拖尾、解析不出
 *     一律按"没设"（返回为未停用，宁可多提示不假绿灯）。
 */
export function minimaxUserSkillSourcesNotOff(configYamlText) {
  const wanted = [...MINIMAX_USER_SKILL_SOURCES];
  const off = new Set();
  const lines = stripBlockScalarBodies(
    String(configYamlText ?? "").replace(/^\uFEFF/, "").split(/\r?\n/).map(stripLineComment),
  );
  // 链定位：skills 只在栈空（顶层）时命中；external/sources 只有非空父级恰为
  // 上一层环时命中——否则 null === null 的空链会被误判命中（无 skills: 的顶层
  // external:/sources: 会假绿灯）。
  let skillsEntry = null;
  let externalEntry = null;
  let sourcesEntry = null;
  let sourcesAt = -1;
  const stack = [];
  for (let i = 0; i < lines.length && sourcesEntry === null; i += 1) {
    if (lines[i].trim() === "") continue;
    const kv = keyValue(lines[i]);
    if (!kv) continue;
    while (stack.length > 0 && stack[stack.length - 1].indent >= kv.indent) stack.pop();
    const parent = stack.length > 0 ? stack[stack.length - 1] : null;
    if (kv.valueText.length === 0) {
      // 裸键开块：命中的是链上的一环就记为该环，否则作为无关段占位（可被回退弹出）。
      const ring = kv.key === "skills" && stack.length === 0 && skillsEntry === null ? "skills"
        : kv.key === "external" && skillsEntry !== null && parent === skillsEntry ? "external"
          : kv.key === "sources" && externalEntry !== null && parent === externalEntry ? "sources"
            : null;
      const entry = { indent: kv.indent, ring };
      stack.push(entry);
      if (ring === "skills") skillsEntry = entry;
      else if (ring === "external") externalEntry = entry;
      else if (ring === "sources") { sourcesEntry = entry; sourcesAt = i; }
    }
    // 带值键不开块、不压栈：它不可能是任何键的父级。
  }
  if (sourcesEntry !== null) {
    // 逐项扫 sources 块（相对栈与链定位同一套 pop 规则）：三项只认 sources 的
    // 直接子键，同名项只认第一个直接子键层的。
    for (const name of wanted) {
      const blockStack = [{ indent: sourcesEntry.indent, ring: "sources" }];
      for (let i = sourcesAt + 1; i < lines.length; i += 1) {
        if (lines[i].trim() === "") continue;
        const kv = keyValue(lines[i]);
        if (!kv) continue;
        if (kv.indent <= sourcesEntry.indent) break; // 缩进回退 = 出了 sources 块
        while (blockStack.length > 0 && blockStack[blockStack.length - 1].indent >= kv.indent) blockStack.pop();
        const parent = blockStack.length > 0 ? blockStack[blockStack.length - 1] : null;
        if (parent === null || parent.ring !== "sources") {
          // 更深层的同名键不算；其余子键占位压栈保持父子关系。
          if (kv.valueText.length === 0 && parent !== null) blockStack.push({ indent: kv.indent, ring: "other" });
          continue;
        }
        if (kv.key !== name) {
          if (kv.valueText.length === 0) blockStack.push({ indent: kv.indent, ring: "other" });
          continue;
        }
        // 命中直接子键层的同名项：只认这一个。
        // flow：顶层键里恰有 enabled 且值为字面量 false 才算停用。
        const flow = /^\{(.*)\}$/.exec(kv.valueText);
        if (flow) {
          const entries = flowTopLevelEntries(flow[1]);
          if (entries !== null && entries.get("enabled") === "false") off.add(name);
          break;
        }
        // 分行：enabled 必须在该项的直接子键层（首个更深层的缩进），更深后代不算。
        if (kv.valueText.length === 0) {
          let childIndent = null;
          for (let j = i + 1; j < lines.length; j += 1) {
            if (lines[j].trim() === "") continue;
            const inner = keyValue(lines[j]);
            if (!inner) continue;
            if (inner.indent <= kv.indent) break;
            if (childIndent === null) childIndent = inner.indent;
            if (inner.indent === childIndent && inner.key === "enabled") {
              if (inner.valueText === "false") off.add(name);
              break;
            }
          }
        }
        break; // 同名项只认第一个直接子键层的
      }
    }
  }
  return wanted.filter((name) => !off.has(name));
}

/**
 * flow 映射（花括号内文本）的**顶层**键值对：引号感知地按深度 0 切顶层逗号，
 * 每段必须是 `key: value`。有认不出的顶层片段 → null（整条 flow 按没设）。
 * 嵌套在别的键值对里的 enabled 不在顶层——`{ meta: { enabled: false } }` 与
 * `{ x-enabled: false }` 都不含顶层 enabled。
 */
function flowTopLevelEntries(text) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let cur = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === "\\") { cur += text[i + 1] ?? ""; i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === "{" || ch === "[") { depth += 1; cur += ch; continue; }
    if (ch === "}" || ch === "]") { depth -= 1; cur += ch; continue; }
    if (ch === "," && depth === 0) { parts.push(cur); cur = ""; continue; }
    cur += ch;
  }
  parts.push(cur);
  const out = new Map();
  for (const part of parts) {
    const m = /^([A-Za-z0-9_.-]+):(?:[ \t]+(.*))?$/.exec(part.trim());
    if (!m) return null; // 冒号后无空白的片段不是键值对 → 整条 flow 按没设
    out.set(m[1], (m[2] ?? "").trim());
  }
  return out;
}

/** 缺省读取：超 1 MiB 不读；读不了返回 null（调用方按"没设"处理）。 */
function defaultConfigReader(configPath) {
  try {
    if (statSync(configPath).size <= MINIMAX_CONFIG_MAX_BYTES) {
      return readFileSync(configPath, "utf8");
    }
  } catch {
    // 读不了（不存在/权限等）→ null
  }
  return null;
}

/**
 * minimax 车道的 worker 纯净建议。@returns {null|{detail: string, fix: string}}
 * null=三项全停用（纯净）；{detail, fix}=有缺项（含"读不出按没设"的形态），
 * 不含任何文件内容（零泄漏）。
 */
export function minimaxPurityAdvice(agent, { readFileFn = defaultConfigReader, agentId = "" } = {}) {
  // 数据目录只取车道 env 的 MINIMAX_DATA_DIR（就绪探测另有 env_* 面）。
  const dataDirValue = agent?.env?.[MINIMAX_DATA_DIR_ENV];
  const dataDir = typeof dataDirValue === "string" && dataDirValue.trim().length > 0 ? dataDirValue : null;
  let missing = [...MINIMAX_USER_SKILL_SOURCES];
  let stateText = "的车道 env 未声明 MINIMAX_DATA_DIR，无法核对 config.yaml 的个人技能源（按未停用处理）";
  if (dataDir !== null) {
    const text = readFileFn(join(dataDir, "config.yaml"));
    if (text === null || typeof text !== "string") {
      stateText = "的数据目录 config.yaml 读不了（按未停用处理；文件内容不回显）";
    } else {
      missing = minimaxUserSkillSourcesNotOff(text);
      stateText = "的数据目录 config.yaml 里 skills.external.sources 未把三项个人技能源全部停用（缺："
        + `${missing.join("、")}）`;
    }
  }
  if (missing.length === 0) return null; // 三项全停用 → 纯净
  return {
    detail: `minimax worker ${agentId} ${stateText}——派发时 worker 会带上使用者的个人技能；run: 补齐三项停用后重跑 doctor 核对`,
    fix: `在数据目录 config.yaml 的 skills.external.sources 下，已有同名项就把它的 enabled 改成 false，没有再补：`
      + `${missing.map((name) => `${name}: { enabled: false }`).join("、")}`
      + `（写法见 docs/usage/lanes.md「minimax 车道的一次性启用」第 6 步；该文件含 API key，只补这几行）`,
  };
}
