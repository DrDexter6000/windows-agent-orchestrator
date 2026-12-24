// src/platform/sameDirectory.js
//
// git 报出的路径总是展开过软链接（Windows 上含 junction）的真实路径，WAO 手里的常是用户给
// 的原路径——按字符串比会把同一个目录当成两个。

import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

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

/**
 * 记录路径的真实路径。末尾几段还没建出来（或已删掉）时，展开最近的存在的上级、接上剩余段。
 * 展不开（没有存在的上级、路上有悬空链接）→ null；别的解析失败（I/O、权限、非法路径）抛出。
 */
export function realPathAllowingMissingTail(path, realpath = realpathSync) {
  const tail = [];
  for (let head = path; ;) {
    try {
      return join(realpath(head), ...tail);
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
    }
    try {
      lstatSync(head);
      return null; // 条目在、却解析不出：悬空链接，指向哪里判断不了
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
    }
    const parent = dirname(head);
    if (parent === head) return null;
    tail.unshift(basename(head));
    head = parent;
  }
}
