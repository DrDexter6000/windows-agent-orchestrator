// src/backends/kimiWebPurity.js
//
// kimi-web 车道的 worker 纯净判定（可选后端能力 workerPurityAdvice 的实现体，
// KimiWebBackend 一行委托；doctor 经 factory 的 workerPurityAdviceFor 查询）。
//
// 判定：车道声明了私有 kimiHome（≠ 使用者默认 <homeDir>/.kimi-code，规范化后
// 比较，Windows 大小写不敏感）→ 纯净（null）；没声明或指回默认主目录 →
// { detail, fix }（worker 会带上使用者的个人技能，办法是设私有主目录）。
//
// 纯事实模块：零 I/O、零后端身份串（census 轴）；kimiHome 形状判据复用
// envPolicy 的 isValidKimiHome（不写第二份）。

import { resolve, join } from "node:path";
import { homedir } from "node:os";

import { isValidKimiHome } from "../envPolicy.js";

/** 比较用路径归一：resolve 后在 win32 折小写（与既有路径比较同一口径）。 */
function comparablePath(p) {
  const r = resolve(String(p ?? ""));
  return process.platform === "win32" ? r.toLowerCase() : r;
}

/** kimiHome 是否指回使用者默认主目录（<homeDir>/.kimi-code）。 */
export function isDefaultKimiHome(value, homeDir) {
  return comparablePath(value) === comparablePath(join(homeDir ?? homedir(), ".kimi-code"));
}

/**
 * kimi-web 车道的 worker 纯净建议。@returns {null|{detail: string, fix: string}}
 * null=私有主目录（纯净）；{detail, fix}=没声明或指回默认主目录。
 */
export function kimiWebPurityAdvice(agent, { homeDir = homedir(), agentId = "" } = {}) {
  const declared = isValidKimiHome(agent?.kimiHome) ? agent.kimiHome : null;
  // 私有主目录（≠ 使用者默认 ~/.kimi-code）→ 纯净。kimiHome 形状非法的条目由
  // registry 校验承担（doctor 的 registry_entry FAIL）——这里按"未声明"处理。
  if (declared && !isDefaultKimiHome(declared, homeDir)) return null;
  const how = declared
    ? "的 kimiHome 指回使用者默认主目录（~/.kimi-code）"
    : "没声明 kimiHome（serve 会用使用者自己的 ~/.kimi-code）";
  return {
    detail: `kimi-web worker ${agentId} ${how}——派发时 worker 会带上使用者主目录里的个人技能（纯净 worker 需要私有主目录）；run: 按 docs/usage/lanes.md「私有主目录」给这条车道设私有主目录后重跑 doctor`,
    fix: `给这条 kimi 车道设私有主目录（laneOverrides 写 "kimiHome": "<私有主目录绝对路径>"；换主目录要换端口，见 docs/usage/lanes.md「私有主目录」）`,
  };
}
