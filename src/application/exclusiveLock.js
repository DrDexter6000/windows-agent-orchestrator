// src/application/exclusiveLock.js
//
// 兼容再导出（第 186 批，TD-398 第一步）：命名管道独占锁已下沉到 src/exclusiveLock.js
// ——转录追加锁在 core 层（src/transcript.js），core 不能上向 import application。
// 唯一实现在 src/exclusiveLock.js；本文件只为既有调用方（src/application/consultLineage.js、
// test/run-lifecycle/consultLineage*.test.js）保留原模块路径，不承载任何逻辑。
// 新代码请直接从 ../exclusiveLock.js 取。

export {
  EXCLUSIVE_LOCK_DEFAULT_TIMEOUT_MS,
  ExclusiveLockTimeoutError,
  acquireExclusiveLock,
  exclusiveLockName,
  probeExclusiveLock,
  withExclusiveLock,
} from "../exclusiveLock.js";
