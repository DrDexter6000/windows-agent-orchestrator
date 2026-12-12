// test/fixtures/runManagerWithHandle.js
//
// 第 266 批：`RunManager.start` / `RunManager.resume` 只收**入口合成的注册表句柄**
// （RunManager 不再读盘，也不再接受旧的 `lanesMerge` 兜底通道——生产代码没有这个
// 参数）。生产入口（CLI run/retry/resume、后台 runner）在各自入口合成一次句柄往下传。
//
// 本文件是**测试入口**的等价形状：测试进程直接构造 RunManager 并注入 readRegistry
// 桩；这里在构造时把那个桩收成测试入口的读取器，start/resume 调用点上用它合成一次
// 句柄（读取失败按 registryError 原样下传，RunManager 在同一个读取点重放）。测试里
// "一次 start/resume 一个句柄"与生产一致；断言与行为不变。
// 需要指定车道表的用例显式传 `registryHandle`（用真实合成器
// `registryFromDoc(doc, lanesDoc)` 造句柄），不要走旧参数名。
import { RunManager as RunManagerService } from "../../src/runManager.js";

export class RunManager extends RunManagerService {
  constructor(options = {}) {
    const { readRegistry, ...rest } = options;
    super(rest);
    this.__testReadRegistry = readRegistry;
  }

  async __attemptOf(options) {
    if (options.registryHandle || options.registryError) {
      return { registry: options.registryHandle, error: options.registryError, given: true };
    }
    const registryPath = options.registry ?? this.config?.registry;
    try {
      return { registry: await this.__testReadRegistry(registryPath), error: null, given: false };
    } catch (error) {
      return { registry: null, error, given: false };
    }
  }

  async start(agentId, options = {}) {
    const attempt = await this.__attemptOf(options);
    if (attempt.given) return super.start(agentId, options);
    return super.start(agentId, {
      ...options,
      registryHandle: attempt.registry,
      ...(attempt.error ? { registryError: attempt.error } : {}),
    });
  }

  async resume(runId, options = {}) {
    const attempt = await this.__attemptOf(options);
    if (attempt.given) return super.resume(runId, options);
    return super.resume(runId, {
      ...options,
      registryHandle: attempt.registry,
      ...(attempt.error ? { registryError: attempt.error } : {}),
    });
  }
}

export default RunManager;
