// src/platform/childEnvNames.js
//
// worker 子进程继承的环境变量名里随系统而异的部分（各系统共用的名单在
// src/backends/processBackend.js 的 SAFE_INHERITED_ENV）。Linux、macOS 上缺了 HOME、
// TMPDIR 等，git、npm、各家 CLI 会找错配置与临时目录。Windows 不放行：Git Bash 会设
// HOME，放行会改变 git 读哪份配置。

const POSIX_CHILD_ENV_NAMES = [
  "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TZ", "LC_CTYPE",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
];

export function platformChildEnvNames(platform = process.platform) {
  return platform === "win32" ? [] : [...POSIX_CHILD_ENV_NAMES];
}
