// src/application/modelFamily.js
//
// 模型族系推断（决策 0023、0090：会审选不同族系的副审时的展示层辅助）。
//
// 展示为主；唯一的门控消费方是 application/routeCheck.js（会审席位族系核对，
// Owner 2026-12-21 路线重做批准；未知族系不拦、--why 可越过）。其余消费面仍是
// 展示闭集：onboarding/doctor 的会审就绪提示（经 panelReadiness.js）、会审记录
// 的对抗性派生（panelDerivation.js）、车道画像读取面的族系列（laneProfile.js，
// 进 lead_preflight.lanes 与 wao lanes）。dispatch/delivery 路径仍然禁止 import
// 本模块（runDispatch/runManager/runDelivery 等——测试钉住消费面闭集，
// test/isolation-infra/modelFamily.test.js）。
//
// 归一规则：model id 小写 → 剥 [..] 类上下文窗口后缀（如 [1m]）→ 取首段
// （首个 "/" 或 "-" 之前）→ 命中已知族系词表返回族系 token；无 model 块的
// worker（tester/codex 形状）按 backend 名兜底；都未命中 → UNKNOWN_FAMILY。
//
// 未知 ≠ 同族：UNKNOWN_FAMILY 不参与多样性判定（panelReadiness 的跨族系
// 判断只统计已知族系；未知成员既不算同族也不算跨族；routeCheck 的同族拒派
// 同样只认已知族系——未知不拦）。

/** 未识别族系的展示标签（不参与多样性判定）。 */
export const UNKNOWN_FAMILY = "未知族系";

/** 已知族系 token 闭集（首段命中即归属；纯展示词表，非路由契约）。 */
const KNOWN_FAMILIES = Object.freeze([
  "deepseek", "glm", "kimi", "claude", "gpt", "gemini", "qwen", "llama", "mistral", "codex", "minimax",
]);

/** 无 model 块时的 backend → 族系兜底表（可推断 provider 族系的 backend 才列）。
 * kimi-web 与 deepseek-acp 按其宿主程序族系列示。zcode 有意不列：多 provider 宿主
 * （桌面可切换 provider），无单一族系缺省——modelId 不可解析时 UNKNOWN 是诚实。
 * 旧转录里已退役的 backend 名未命中本表 → UNKNOWN_FAMILY（读侧不猜、不抛）。 */
const BACKEND_FAMILY_FALLBACK = Object.freeze({
  "claude-code": "claude",
  "kimi-web": "kimi",
  "deepseek-acp": "deepseek",
  "codex": "gpt",
});

/** 词表 token 的归并：codex 系型号（如 codex-mini）属 GPT 族系。 */
const FAMILY_ALIASES = Object.freeze({ codex: "gpt" });

/** 族系 token → 展示标签。 */
const FAMILY_LABELS = Object.freeze({
  deepseek: "DeepSeek",
  glm: "GLM",
  kimi: "Kimi",
  claude: "Claude",
  gpt: "GPT",
  gemini: "Gemini",
  qwen: "Qwen",
  llama: "Llama",
  mistral: "Mistral",
  minimax: "MiniMax",
});

/**
 * 推断一个 worker 的模型族系 token（或 UNKNOWN_FAMILY）。纯函数，无 IO。
 *
 * @param {{modelId?: string|null, backend?: string|null}} input
 * @returns {string} 族系 token（如 "glm"）或 UNKNOWN_FAMILY
 */
export function modelFamilyOf({ modelId, backend } = {}) {
  // 0046 ⑨：provider 前缀 ref（zcode 原生形状 "bigmodel-api/GLM-5.3"）的族系
  // 活在后续段——逐段探测（首个命中的家族即返回；家族 token 互不为前缀，无歧义）。
  const segments = String(modelId ?? "").toLowerCase().replace(/\[[^\]]*\]/g, "").split("/");
  for (const segment of segments) {
    const token = normalizeModelToken(segment);
    if (token) {
      const hit = KNOWN_FAMILIES.find((f) => token === f || token.startsWith(f));
      if (hit) return FAMILY_ALIASES[hit] ?? hit;
    }
  }
  return BACKEND_FAMILY_FALLBACK[String(backend ?? "").toLowerCase()] ?? UNKNOWN_FAMILY;
}

/**
 * 族系 token → 展示标签（未知 token 一律 UNKNOWN_FAMILY，不猜）。
 * @param {unknown} family
 * @returns {string}
 */
export function familyLabel(family) {
  const token = String(family ?? "");
  return FAMILY_LABELS[token] ?? UNKNOWN_FAMILY;
}

/** model id 归一：小写、剥 [..] 后缀、取首段（/ 或 - 之前）、剔残余符号。 */
function normalizeModelToken(id) {
  const s = String(id ?? "").trim().toLowerCase();
  if (!s) return "";
  return s
    .replace(/\[[^\]]*\]/g, "")
    .split("/")[0]
    .split("-")[0]
    .replace(/[^a-z0-9]/g, "");
}
