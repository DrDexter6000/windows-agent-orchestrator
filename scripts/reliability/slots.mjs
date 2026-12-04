// scripts/reliability/slots.mjs
//
// 第 219 批（TD-370）：可靠性门的实例槽。
//
// 事故形态：run-reliability.mjs 曾把单个 scripts/reliability-tmp 同时当 worker 的
// --cwd 与哨兵文件位置，收尾整个删除再重建空目录。两个实例同时跑 → 一个覆盖另一个
// 的哨兵文件；先结束的 rmSync 掉另一个还在用的目录。
//
// 现状：
//   - scripts/reliability-tmp/ 根目录保留且**永不删除**；
//   - 每个实例启动时在根下取一个槽 slot-1 … slot-4：src/exclusiveLock.js 的命名管道
//     锁（进程退出或被杀时系统自动释放；没有锁文件，也就没有残锁）；
//   - 依次试每个槽、每槽只等 timeoutMs（默认 50ms），用第一个空闲的；四个都忙 =
//     已有 4 个实例在跑，调用方拒跑（零 case）；槽路径被普通文件占着（同名文件
//     slot-N）时跳过该槽试下一个，并说明一行；
//   - 槽目录本身也保留，只清空其中的内容：worker 的 --cwd（= 槽目录）一旦消失，
//     kimi-web 的 workspace root 绑定报 40409（0045 窗口门 4 实证）。
//
// 第 219 批续修（第二席会审）：开跑前清空槽目录的返回值不能再丢——槽里有上一轮没删
// 掉的残留（如半个 .git）时，ensureTmpGitRepo 只看 .git 在不在就会跳过 init，隔离
// drill 可能因此假红。prepareSlotDirectory 把"清空 + 残留判定"收成可测小函数，入口
// 遇残留即拒跑（零 case）；收尾那次清空仍只记一行、不影响退出码。

import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  ExclusiveLockTimeoutError,
  acquireExclusiveLock,
  exclusiveLockName,
} from "../../src/exclusiveLock.js";

/** 槽数：同时最多 4 个可靠性门实例。 */
export const RELIABILITY_SLOT_COUNT = 4;
/** 每个槽的取锁等待预算（毫秒）：只试一次空闲槽，不排队。 */
export const RELIABILITY_SLOT_LOCK_TIMEOUT_MS = 50;

// 用途字符串是锁名的一部分：改它等于换一批锁（跨版本互斥失效），别改。
const SLOT_LOCK_PURPOSE = "reliability-instance-slot";

/** 第 slot 个槽的目录（slot 从 1 起）。 */
export function reliabilitySlotDir(rootDir, slot) {
  return join(rootDir, `slot-${slot}`);
}

/** 槽全被占时的固定一行（只报事实，不掺别的输出）。 */
export function reliabilitySlotsBusyLine(count = RELIABILITY_SLOT_COUNT) {
  return `[reliability] 已有 ${count} 个可靠性门实例在跑（槽目录全被锁住）——本次拒跑，不跑任何 case。`;
}

/** 槽路径被普通文件占着时的说明一行（跳过该槽，试下一个）。 */
export function slotPathOccupiedLine(dir) {
  return `[reliability] 槽路径 ${dir} 被普通文件占用（不是目录）——跳过这个槽，试下一个。`;
}

/** 开跑前槽目录没清干净时的拒跑说明（带槽路径与残留条目名）。 */
export function reliabilitySlotResidueLine(dir, residue) {
  return `[reliability] 开跑前清不干净槽目录 ${dir}：仍有 ${residue.join(", ")}——拒跑，不跑任何 case（请手动删掉这些残留后重跑）。`;
}

/**
 * 该槽路径此刻能不能用（不是目录 = 不可用；不存在 = 可用）。
 * 只 stat 一次：普通文件占位时不能 mkdir（ENOTDIR 会让入口起不来），要跳过这个槽。
 */
function slotPathBlocked(dir) {
  try {
    return !statSync(dir).isDirectory();
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

/**
 * 取一个空闲实例槽。四个都忙 → 返回 null（调用方非零退出，零 case）。
 *
 * 锁要对根目录做 realpath，所以先建根目录（它永不删除）。返回的 release 由调用方
 * 持有到进程结束即可——进程退出/被杀时系统自动释放管道，不需要收尾代码。
 *
 * @param {object} [opts]
 * @param {string} opts.rootDir 临时区根目录（scripts/reliability-tmp）
 * @param {number} [opts.slotCount] 槽数
 * @param {number} [opts.timeoutMs] 每槽取锁预算
 * @param {Function} [opts.acquire] 取锁实现（测试注入缝；默认命名管道锁）
 * @param {(message: string) => void} [opts.warn] 跳过不可用槽时的说明出口
 * @returns {Promise<{slot:number, dir:string, release:Function}|null>}
 */
export async function acquireReliabilitySlot({
  rootDir,
  slotCount = RELIABILITY_SLOT_COUNT,
  timeoutMs = RELIABILITY_SLOT_LOCK_TIMEOUT_MS,
  acquire = acquireExclusiveLock,
  warn = (message) => console.error(message),
} = {}) {
  mkdirSync(rootDir, { recursive: true });
  for (let slot = 1; slot <= slotCount; slot += 1) {
    const dir = reliabilitySlotDir(rootDir, slot);
    // 槽路径被普通文件占着（根下有个同名文件 slot-N）：跳过这个槽，试下一个。
    if (slotPathBlocked(dir)) {
      warn(slotPathOccupiedLine(dir));
      continue;
    }
    const name = exclusiveLockName(SLOT_LOCK_PURPOSE, rootDir, `slot-${slot}`);
    try {
      const release = await acquire(name, { timeoutMs });
      return { slot, dir, release };
    } catch (error) {
      // 该槽被别的实例占着（等待预算耗尽）→ 试下一个；其它错误照抛（不吞基础设施故障）。
      if (error instanceof ExclusiveLockTimeoutError) continue;
      throw error;
    }
  }
  return null;
}

/**
 * 清空目录内容、保留目录本身。返回没清掉的条目名（Windows 文件锁下删除会失败——
 * 留给下次启动清，不阻断结果输出；目录绝不能删）。
 *
 * 收尾调用：只清内容、只记一行；开跑前的残留判定走 prepareSlotDirectory。
 *
 * @param {string} dir 槽目录（不存在则建出来）
 * @returns {string[]} 清不掉的条目名
 */
export function clearDirectoryContents(dir) {
  mkdirSync(dir, { recursive: true });
  const failed = [];
  for (const entry of readdirSync(dir)) {
    try {
      rmSync(join(dir, entry), { recursive: true, force: true });
    } catch {
      failed.push(entry);
    }
  }
  return failed;
}

/**
 * 开跑前的槽准备：清空内容并判定残留。返回 {ok, residue}——有残留时调用方必须拒跑
 * （零 case）：残留（如半个 .git）会让 ensureTmpGitRepo 只看 .git 存在就跳过 init。
 *
 * @param {string} dir 槽目录
 * @param {{clear?: (dir: string) => string[]}} [opts] 清理实现（测试注入缝）
 * @returns {{ok: boolean, residue: string[]}}
 */
export function prepareSlotDirectory(dir, { clear = clearDirectoryContents } = {}) {
  const residue = clear(dir);
  return residue.length === 0 ? { ok: true, residue } : { ok: false, residue };
}
