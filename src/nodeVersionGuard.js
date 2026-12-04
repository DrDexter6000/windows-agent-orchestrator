// src/nodeVersionGuard.js
//
// TD-40：Node 版本校验守卫。在零依赖约束下，靠 engines + 启动校验限定 WAO 能跑的 Node 版本。
//
// 支持区间（唯一实现，其它入口只调这里的 checkNodeVersion）：
//   - Node 22 的全部小版本；
//   - Node 24 中 >= 24.23.0 的小版本。
// 其余一律拒绝：24 低于 24.23.0、v23、v25 及以后的 major、低于 22 的版本。
// 支持区间写在 package.json engines 的 node 字段（">=22 <23 || >=24.23.0 <25"），
// 拒绝文案指向那里；.nvmrc 只钉本机默认（22），不是区间来源。
//
// 背景（决策依据，详见 docs/02-architecture.md §4.3 + ADR 0013）：
//   - Node 自 v18+ 经 libuv 已把 spawn 的子进程绑进 Windows Job Object
//     （JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE）：父进程退出 → OS 自动杀全部子进程。
//   - 行业最佳实践 = taskkill /T/F（WAO 现状，主动 abort）+ 复用内置 Job Object（被动：父死全杀）。
//     自定义 Job Object 违反零依赖（需 N-API/FFI 编译原生模块），且业界无人这样做（内置已够用）。
//
// 故 TD-40 重定义：不实现自定义 Job Object，而是靠 engines+启动校验确保只在上面的
// 受支持版本上跑——让 Node 内置 Job Object 提供 OS 级"进程死即会话死"保证，
// taskkill /T/F 保留为主动 abort 路径。
//
// 决定 0121 边界注记：zcode 停滞门获批一个**只观测**的作业对象
// （src/backends/processJob.js——powershell Add-Type P/Invoke，零第三方依赖），
// 用于 MSYS env 式断链后代的取证；WAO 不经它主动击杀任何进程（不设
// kill-on-close、不调 TerminateJobObject），但挂上后 app-server 之后起的子孙
// 不再静默脱离 runner 的 libuv 作业，会随 runner 一起结束——与"进程死即会话死"
// 同向（实测与如实陈述见 processJob.js 文件头）。仅限 Windows。
//
// 纯函数 checkNodeVersion(versionString) → {ok, blocked?, reason?}，可单测。

// 受支持版本的对外说法（拒绝文案只此一份）。
const SUPPORTED_NODE_TEXT = "Node 22 或 Node 24（≥24.23.0）";

// Node 24 的最低放行小版本。
const MIN_V24 = Object.freeze({ major: 24, minor: 23, patch: 0 });

/**
 * 解析 Node 版本字符串（兼容 "v22.13.1" / "22.13.1"）。
 * @returns {{major:number,minor:number,patch:number}|null}
 */
function parseVersion(s) {
  if (typeof s !== "string") return null;
  const m = s.match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3] };
}

/**
 * 受支持区间判定（v22 全部；v24 需 >= 24.23.0）。
 * @param {{major:number,minor:number,patch:number}} v
 */
function isSupportedVersion({ major, minor, patch }) {
  if (major === 22) return true;
  if (major === MIN_V24.major) {
    return minor > MIN_V24.minor || (minor === MIN_V24.minor && patch >= MIN_V24.patch);
  }
  return false;
}

/**
 * 校验当前 Node 版本是否允许跑 WAO（TD-40：守住内置 Job Object 进程隔离的可用区间）。
 * @param {string} version - process.version（如 "v22.13.1"）
 * @returns {{ok:true}|{ok:false, blocked:true, reason:string}}
 */
export function checkNodeVersion(version) {
  const parsed = parseVersion(version);

  if (!parsed) {
    return {
      ok: false,
      blocked: true,
      reason: `无法解析 Node 版本 "${version}"。WAO 支持 ${SUPPORTED_NODE_TEXT}（见 package.json 的 engines.node）。`,
    };
  }

  if (isSupportedVersion(parsed)) return { ok: true };

  const verStr = `v${parsed.major}.${parsed.minor}.${parsed.patch}`;
  return {
    ok: false,
    blocked: true,
    reason: `Node ${verStr} 不受支持：WAO 支持 ${SUPPORTED_NODE_TEXT}（见 package.json 的 engines.node）。`,
  };
}
