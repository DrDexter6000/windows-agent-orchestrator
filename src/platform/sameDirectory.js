// src/platform/sameDirectory.js
//
// git 报出的路径总是展开过软链接（Windows 上含 junction）的真实路径，WAO 手里的常是用户给
// 的原路径——按字符串比会把同一个目录当成两个。

import { realpathSync } from "node:fs";
import { resolve } from "node:path";

/**
 * 两个路径是不是同一个目录：规范化后的写法相同即是；不同再比各自的真实路径（Windows 上
 * 顺带归一大小写）；任何一边读不出 → 不是同一个。只回答"是不是同一个"——"树目录自己不许
 * 是链接"这类安全要求由调用方另查。
 */
export function sameDirectory(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a === "" || b === "") return false;
  if (resolve(a) === resolve(b)) return true;
  try {
    return realpathSync.native(a) === realpathSync.native(b);
  } catch {
    return false;
  }
}

/** 按文件名去重用的键：只在 Windows 折叠大小写，别处只差大小写的就是两个文件。 */
export function fileNameKey(path, platform = process.platform) {
  return platform === "win32" ? path.toLowerCase() : path;
}
