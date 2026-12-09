// src/envPolicy.js
//
// M11-7 (CTO closeout): Runtime-neutral worker env-name policy SSOT.
//
// Two distinct notions of "env name" — kept strictly separate so optional
// config is never mistaken for a required credential:
//
//   1. inheritedEnvNames(agent) — env names a backend MAY inherit into the
//      worker child process (e.g. OPENAI_BASE_URL, CODEX_HOME).
//      OPTIONAL; absence never blocks dispatch. Feeds ProcessBackend child-env
//      inheritance + the secret redactor.
//
//   2. requiredCredentialNames(agent) — env names the REGISTRY explicitly
//      declares as REQUIRED (deepseek-acp / minimax-code credentialEnv,
//      kimi-web tokenEnv).
//      Only these participate in the credential-missing gate.
//
// This is the single source: backend inheritance (src/backends/*) and
// readiness assessment (src/application/credentialReadiness.js) both delegate
// here. There is no second mirrored algorithm. Lives at src root (like
// secretRedaction.js) so both the backend layer and the application layer may
// import it without an inverted dependency.
//
// Rule: a static backend-wide key list is NEVER assumed required. Codex may use
// logged-in auth; a backend's API key may be optional. Required = only what the
// registry explicitly declares.

// Per-backend OPTIONAL inherited env names (the full set a backend MAY inherit).
// claude-code derives its names per-agent (the native-OAuth long-term token
// name, added inside inheritedEnvNames — not a static list), so it has no
// static list here (null).
/**
 * kimiHome 的形状（决定 0074 会审）：绝对路径（盘符或根起头），首尾不带空白——带
 * 空白的路径会被原样拿去拼 token 文件位置。registry 与 backend 的校验共用这一个判据。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidKimiHome(value) {
  return typeof value === "string" && value.length > 0 && value === value.trim()
    && /^(?:[A-Za-z]:[\\/]|[\\/])/.test(value);
}

/**
 * serveWorkspaceDir 的形状（决定 0075）：与 kimiHome 同一判据——绝对路径、首尾不带空白。
 * registry 与 backend 的校验共用。
 */
export const isValidServeWorkspaceDir = isValidKimiHome;

/**
 * 决定 0074：kimi-web 车道声明 kimiHome（worker serve 的私有 KIMI_CODE_HOME）时，
 * 服务器 bearer token 取自该主目录的 server.token 文件，不经环境变量。返回该文件
 * 路径；未声明 → null。路径拼接不用 node:path（本模块零 import）：kimi 主目录是
 * 平铺布局，token 文件就在根下。
 * @param {object} agent — normalized agent from registry
 * @returns {string|null}
 */
export function kimiServerTokenFile(agent) {
  if (agent?.backend !== "kimi-web") return null;
  const home = agent.kimiHome;
  if (!isValidKimiHome(home)) return null;
  const sep = home.includes("\\") && !home.includes("/") ? "\\" : "/";
  return `${home.replace(/[\\/]+$/, "")}${sep}server.token`;
}

const INHERITED_ENV_NAMES = {
  "claude-code": null,
  codex: ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_HOME"],
  // ADR-0031：ACP 线凭据面——只继承 registry 声明的 credentialEnv，
  // 无额外可选 env。
  "deepseek-acp": [],
  // zcode：登录态与 ZCode 桌面版共享（live
  // 实测无需额外认证）——凭据不在 env 面；登录态落位走 SAFE_INHERITED_ENV 已含
  // 的 APPDATA/LOCALAPPDATA/USERPROFILE 系。
  // 两个 ZCODE_*_PROVIDER_CONFIG_FILE 是同一族的承重变量：都是文件路径，不是凭据。
  // ZCODE_BUILTIN_PROVIDER_CONFIG_FILE：ZCode 桌面端安装时写入的用户级变量，指向
  // 内置 provider 配置（~/.zcode/v2/runtime/provider/windows-x86_64/…）；缺失时
  // CLI 回落到两条不存在的路径，`app-server` 启动即退（2026-10-01 bisect 实证）。
  // ZCODE_PERSONAL_PROVIDER_CONFIG_FILE：同一族的个人 provider 配置文件路径——
  // doctor（src/application/loadBearingEnv.js）把它与 BUILTIN 一起当承重变量检查，
  // 进程继承名单必须同步放行（TD-330）：registry 未声明 env 块时，它靠这行才能
  // 到达 worker；个人配置不在默认位置时缺了它就丢失。
  "zcode": ["ZCODE_BUILTIN_PROVIDER_CONFIG_FILE", "ZCODE_PERSONAL_PROVIDER_CONFIG_FILE"],
  // minimax-code（MiniMax 官方 CLI「MiniMax Code」）：只放运行时必需的变量名——
  // 私有数据目录与区域（值来自注册表本机覆盖的 env，代码不写死路径/区域）。
  // key env 名由车道表 credentialEnv 声明，经 requiredCredentialNames 进同一继承集合。
  "minimax-code": ["MINIMAX_DATA_DIR", "MCODE_REGION"],
  // antigravity-cli（Google Antigravity 官方 CLI `agy`）：**空**——认证在系统凭据库、
  // 与 Antigravity 桌面 App 共用登录，没有任何承重 env 名。API key 型变量
  // （GEMINI_API_KEY / GOOGLE_API_KEY）不在 SAFE_INHERITED_ENV，也不在此清单：它们
  // 不会传给子进程（WAO 的派发也不该靠它们登录）。关后台自更新的
  // AGY_CLI_DISABLE_AUTO_UPDATE 由 backend 的 runtimeEnv 固定注入，不从环境继承。
  "antigravity-cli": [],
};

/**
 * Explicitly-declared REQUIRED credential env names for an agent
 * (deepseek-acp credentialEnv, kimi-web tokenEnv — a kimiHome lane reads its
 * token from a file, not env). A static backend-wide
 * list is NEVER assumed required.
 * @param {object} agent — normalized agent from registry
 * @returns {string[]} required credential env names (deduped, may be empty)
 */
export function requiredCredentialNames(agent) {
  if (!agent || typeof agent !== "object") return [];
  const names = [];
  const configured = agent.backend === "deepseek-acp" || agent.backend === "minimax-code"
    ? agent.credentialEnv
    : agent.backend === "kimi-web"
      // 决定 0074：声明了 kimiHome 的车道，token 来自文件——不是环境凭据，不进这张表。
      ? (kimiServerTokenFile(agent) === null ? agent.tokenEnv : undefined)
      : undefined;
  if (typeof configured === "string" && configured.length > 0) names.push(configured);
  return [...new Set(names)];
}

// TD-229（2026-10-07）：claude-code native OAuth 通道的长期令牌 env 名（claude
// setup-token 产出，Owner 经 Windows 用户环境注入）。可解析时该通道不再拷贝
// ~/.claude/.credentials.json——凭据拷贝与 OAuth 续期令牌单次轮换互斥（副本内
// 续期后新 refresh token 只落副本随目录销毁，原件留下已作废旧令牌，下一次拷贝
// 续期失败、CLI 清空登录；机制与物证见 claudeCode.js 头注释）。OPTIONAL：缺席
// 永不阻断派发（回退旧拷贝路径）。决定 0106 起这是 claude-code 的唯一通道，
// 无条件继承。
export const CLAUDE_OAUTH_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";

// 0047 嵌套派发豁免变量名（Lead 命令级授权，审计协议见 docs/usage/consult.md 场景 4e）。
// P4 分层修（2026-10-10 摩擦处置批）：SSOT 从 nestedDispatchGuard.js（core 层）
// 迁此——backends 层（processBackend 注入拒收）消费该名字不再产生上向依赖边；
// 守卫侧 re-export 保持既有消费方零改动。名字单一来源：改名必须两处语义同步。
export const NESTED_DISPATCH_BYPASS_ENV = "WAO_ALLOW_NESTED_DISPATCH";

/**
 * All env names a backend MAY inherit into the worker child process: required
 * credential names plus optional backend-wide names. Used by ProcessBackend for
 * child-env inheritance + the secret redactor. Missing optional names never
 * block dispatch.
 * @param {object} agent — normalized agent from registry
 * @returns {string[]} inherited env names (deduped, may be empty)
 */
export function inheritedEnvNames(agent) {
  if (!agent || typeof agent !== "object") return [];
  const backend = agent.backend;
  const names = new Set(requiredCredentialNames(agent));
  // TD-229：claude-code 无条件继承长期令牌名（决定 0106：native OAuth 是唯一通道）。
  if (backend === "claude-code") names.add(CLAUDE_OAUTH_TOKEN_ENV);
  const staticNames = INHERITED_ENV_NAMES[backend];
  if (Array.isArray(staticNames)) {
    for (const n of staticNames) if (typeof n === "string" && n.length > 0) names.add(n);
  }
  return [...names];
}
