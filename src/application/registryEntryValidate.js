// src/application/registryEntryValidate.js
//
// 注册表条目的**完整**校验：`registry validate` 的硬检查（条目
// 形状/backend/cwd/scorecard/args/prependArgs/env + normalizeAgent，来自
// ../registry.js 的 validateEffectiveEntryIssues）**加上**角色合同文件检查
// （systemPrompt 指向的文件必须能被共享加载器读出：缺失/目录/空/超限/非法
// UTF-8/NUL 都失败）。
//
// 单一实现：registry validate、一次性迁移的改后校验、onboarding 的写前校验都调
// 这里——三处不允许各写一份。失败只回**固定形状的安全文案**（条目 id 由调用方
// 拼，错误里可能带用户提供的路径时也只说"角色合同无效"）。
import { validateEffectiveEntryIssues } from "../registry.js";
import { loadRoleContract } from "./roleContract.js";
import { escapeControlChars } from "../safeText.js";

/**
 * @param {string} id 条目键名
 * @param {object} entry 生效条目（未规范化）
 * @returns {{issues: string[], warnings: string[], diagnostics: string[]}}
 *   issues=硬错误固定文案（迁移/onboarding 用）；diagnostics=诊断文案（只给
 *   `registry validate` 显示具体原因用；调用方各自决定显示哪一种，不写第二个函数）。
 */
export function validateEntryWithRole(id, entry) {
  const issues = [...validateEffectiveEntryIssues(id, entry)];
  const diagnostics = [];
  const warnings = [];
  if (entry && typeof entry === "object" && !Array.isArray(entry) && entry.systemPrompt) {
    try {
      loadRoleContract(entry.systemPrompt);
    } catch (error) {
      // 固定文案给写盘方（迁移/onboarding：不接错误原文）；诊断文案给
      // registry validate（它需要具体原因；显示前由调用方转义）。
      issues.push("角色合同无效（systemPrompt 指向的文件不可用）");
      diagnostics.push(`角色合同无效: ${error?.message ?? error}`);
    }
  }
  return { issues, warnings, diagnostics };
}

/** 安全投影：id 与固定问题文本（id 过控制字符转义；错误原文不带）。 */
export function safeValidationLine(id, issue) {
  return `${escapeControlChars(String(id))}: ${String(issue)}`;
}
