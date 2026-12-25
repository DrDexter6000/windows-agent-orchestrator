// src/commands/registry.js
//
// TD-98 阶段 1：registry 命令族从 cli.js 拆出（行为不变，纯搬迁）。
//
// 依赖：
//   - 外部模块：../registry.js（registryFromDoc/validateRegistryBlocks 等）
//   - 共享工具：./shared.js（parseOptions，纯函数）
//   - node built-in：fs/promises（readFile）、path（join/resolve）

import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { certMigrationAdvisories, registryFromDoc, readRegistry, validateRegistryBlocks } from "../registry.js";
import { validateEntryWithRole } from "../application/registryEntryValidate.js";
// TD-317: registry 键名是磁盘上的不可信数据——validate 输出绝不回显非法键名
// （换行可在文本输出里伪造一行）。既定做法同 normalizeAgent 的固定文案 throw。
import { isValidCanonicalAgentId } from "../canonicalAgentId.js";
// TD-318: 解析报错不带源文本（safeJsonParse）；文本输出里拼进配置来源值的地方
// （issues/warnings/✔ 行的 backend 与 model/角色合同失败行）先过控制字符转义，
// 值里的换行不能再伪造一行。--format json 不变（JSON.stringify 自带转义）。
import { safeJsonParse, escapeControlChars } from "../safeText.js";
import { backendCapabilitySnapshot } from "../backends/factory.js";
// 决定 0072：requireCommands × backend 能力判定与派发面共用同一处（scorecard.js）。
import { requireCommandsExitCodeWarning } from "../scorecard.js";
// TD-98 阶段 2a：parseOptions 从 cli.js 抽到 ./shared.js，消除 ESM 循环 import。
import { parseOptions, lanesDocForCall } from "./shared.js";
// M9-0: registry list data logic delegated to shared application service.
import { getRegistryInventory, getCertificationEvidenceInventory } from "../application/registryInventory.js";

// TD-186（2026-09-22）：registry list --cert-evidence 的只读证据详情渲染。
// 五列（声明 / 组件观测 / 组合结果 / 证据适用性 / 限制与来源）只陈述事实：
// 适用性是三态闭集（匹配/不匹配/无法判断），"无法判断"绝不算绿；本渲染
// 绝不派生"总体可用=true"之类的合并绿——适用性永远与组合结果并列呈现。
// 简表（表头 + 行）字节不变：默认调用（不带 flag）输出与旧行为完全一致。
// TD-318（二）：声明/观测/组合/限制四列的值来自 registry 与两本台账（磁盘上
// 的不可信数据）——拼行前先过 escapeControlChars，值里的换行不能再伪造一行。
// applicability 与 sources 的 file/state 是本仓库计算出的闭集字面量，不过转义。
function renderCertEvidence(rows) {
  for (const row of rows) {
    const d = row.declared ?? {};
    const c = row.componentObserved ?? {};
    const b = row.combined ?? {};
    const rec = b.record ?? {};
    const las = row.limitationsAndSources ?? {};
    console.log(`cert-evidence ${row.id}`);
    console.log(`  声明: backend=${escapeControlChars(d.backend ?? "-")} model=${escapeControlChars(d.modelId ?? "-")} provider=${escapeControlChars(d.providerID ?? "-")} providerKey=${escapeControlChars(d.providerKey ?? "null")} effort=${escapeControlChars(d.effort ?? "null")}`);
    // B2（2026-09-22）：保留取证时间——组件观测行渲染 lastVerifiedAt（审计清单
    // "保留取证时间"；服务行本就携带，此前渲染层丢弃）。缺失/形状外 → "?"（与
    // result/codeRef 的缺席约定一致：缺席是事实，不得静默隐去）。
    const compLine = (list) => list.length === 0
      ? "-"
      : list.map((r) => `${r.result ?? "?"}@${r.codeRef ?? "?"}@${r.lastVerifiedAt ?? "?"}${r.runtimeFingerprint ? `#${r.runtimeFingerprint}` : ""}${r.advisoryCode ? `(${r.advisoryCode})` : ""}`).join(", ");
    console.log(`  组件观测: state=${escapeControlChars(c.state)}${c.llmKeyDerivable === false ? " llm键不可派生(无providerID)" : ""} backend=[${escapeControlChars(compLine(c.backend ?? []))}] llm=[${escapeControlChars(compLine(c.llm ?? []))}]${c.truncated ? " (截断)" : ""}`);
    // B2-audit11 缺口 2：lastFullHealthyRunAt 缺席渲染 "?"（与 lastVerifiedAt/
    // capturedAt 的"缺席显示 ?、不静默隐去"约定一致）——有记录但缺全绿时间戳
    // 是事实，不得整项省略被读成"无此维度"；无记录仍由"无记录"整体标记承载。
    console.log(`  组合结果: state=${escapeControlChars(b.state)}${rec.status ? ` status=${escapeControlChars(rec.status)}` : " 无记录"}${rec.executionProfile ? ` effort=${escapeControlChars(rec.executionProfile.effort ?? "null")} codeRef=${escapeControlChars(rec.executionProfile.codeRef ?? "?")} capturedAt=${escapeControlChars(rec.executionProfile.capturedAt ?? "?")}` : " 画像=未记录(legacy)"}${b.record != null ? ` lastFullHealthy=${escapeControlChars(rec.lastFullHealthyRunAt ?? "?")}` : ""}`);
    console.log(`  证据适用性: ${row.applicability}`);
    const sources = (las.sources ?? []).map((s) => `${s.file}(${s.state})`).join(" ");
    const limits = (las.limitations ?? []).length > 0 ? (las.limitations ?? []).join(" | ") : "无";
    console.log(`  限制与来源: ${escapeControlChars(limits)} — 来源: ${escapeControlChars(sources)}`);
  }
}

async function registryCommand(args, config) {
  const [sub, ...tail] = args;
  if (sub === "validate") {
    await registryValidateCommand(tail, config);
    return;
  }

  const options = parseOptions(args);
  // M9-0: data logic (registry read + summary join + model label) lives in
  // the shared application service. This command only handles I/O: option
  // parsing, path resolution, and text/JSON output formatting.
  const registryPath = resolve(options.registry ?? config.registry);
  const runDir = resolve(options.runDir ?? config.runDir);
  // 车道表：一次调用恰读一次（config.lanesDocFn 是测试缝——夹具车道表注入，
  // 生产缺省真实表），同一份交给合成器——任何 --registry 都与本安装车道表合并，
  // 清单走生效条目（四轴按车道表合并）。
  const lanesDoc = lanesDocForCall(options, config, config?.lanesDocFn);
  // 一次调用恰合成一个注册表句柄：简表与（opt-in 的）认证明细共用它。
  const registry = await readRegistry(registryPath, lanesDoc);
  const agents = await getRegistryInventory({
    registry,
    runDir,
  });
  // TD-186: opt-in 只读证据详情（默认路径零改动；简表/JSON 另带用途键）。
  const certEvidence = options.certEvidence === true
    ? await getCertificationEvidenceInventory({
      registry,
      runDir,
    })
    : null;
  // F17: --format json 输出机器可读 JSON（dogfood round 4 实证：原接受参数但静默忽略）。
  if (options.format === "json") {
    console.log(JSON.stringify(certEvidence ? { agents, certificationEvidence: certEvidence } : agents, null, 2));
    return;
  }
  // R5-B：人类输出加表头行（保持 tab 分隔；--format json 不变）。
  // TD-283：dispatchHold 列条件出现——任一车道带 Owner 暂停说明才加列（无暂停
  // 时输出与旧表逐字节一致）；JSON 面恒带该字段（null=无）。暂停说明来自句柄的
  // 暂停映射投影（清单条目自带该字段）。
  const anyHold = agents.some((a) => typeof a.dispatchHold === "string");
  console.log(`id\tbackend\tmodel\tcertification\tcwd${anyHold ? "\tdispatchHold" : ""}`);
  for (const agent of agents) {
    // TD-318（二）：表行值全部来自 registry/台账（model.id、cwd、certification
    // 状态是自由文本）——先过转义再拼行，值里的换行不能再伪造一行检查结果。
    // id 已是合法 canonical agent id（TD-317 面），不过转义。
    console.log(`${agent.id}\t${escapeControlChars(agent.backend)}\t${escapeControlChars(agent.model)}\t${escapeControlChars(agent.certification ?? "-")}\t${escapeControlChars(agent.cwd)}${anyHold ? `\t${escapeControlChars(agent.dispatchHold ?? "-")}` : ""}`);
  }
  if (certEvidence) renderCertEvidence(certEvidence);
}

/**
 * ADR-0025 批次 2（TD-87）：registry 配置 × backend 类闭集能力声明的
 * 静态交叉校验。输入 capabilities 为 backendCapabilitySnapshot 的产物（或测试
 * 注入的伪造形状）；null（未知 backend）时零 warning——"unknown backend" 是
 * hard issue，由 validate 主循环另行报告。
 *
 * 两条都是 ⚠ warning（不 block）：validate 是提示层，tokenBudget 的运行时闸门
 * 与 sessionReuse 的 spawn 前 fail-closed 门（runManager.js）语义保留不动。
 * 纯函数（不构造 backend、不 spawn）——加载路径在调用方，每个 agent 构造一次
 * backend 实例、两条校验共用同一快照。
 *
 * @param {object} agent — registry 原始条目（只读 backend/tokenBudget/sessionReuse/scorecard）
 * @param {{reportsTokenUsage:boolean, supportsSessionReuse:boolean, reportsCommandExitCode?:boolean}|null} capabilities
 * @returns {string[]} warnings（空数组 = 无交叉不符）
 */
export function capabilityCrossCheckWarnings(agent, capabilities) {
  const warnings = [];
  if (!capabilities) return warnings;
  // TD-87（tokenBudget 静默无效陷阱，泛化）：backend 类声明不上报
  // usage/token（reportsTokenUsage 非 true）× 配了 tokenBudget → 闸门收不到
  // token 事实，配置静默无效。沿用既有 warning 输出模式（不 block）。
  if (typeof agent?.tokenBudget === "number" && capabilities.reportsTokenUsage !== true) {
    warnings.push(
      `${agent.backend} 配了 tokenBudget 但不生效——该 backend 类能力声明未上报 usage/token（reportsTokenUsage 非 true，WAO 预算闸门收不到 token 事实）。成本兜底靠 backend 自带控制 + WAO waitTimeout，不靠 WAO tokenBudget`,
    );
  }
  // sessionReuse 配置 × backend 类未声明
  // supportsSessionReuse（未声明按 false 读，fail-closed）→ 派发会在 spawn 前
  // 被运行时硬门拒绝。这里只把失败提前到 validate 静态阶段，不改运行时行为。
  if (agent?.sessionReuse != null && capabilities.supportsSessionReuse !== true) {
    warnings.push(
      `${agent.backend} 配了 sessionReuse 但该 backend 类未声明 supportsSessionReuse（未声明按 false 读）——派发会在 spawn 前被运行时 fail-closed 门拒绝；换声明支持的 backend 或移除 sessionReuse 配置`,
    );
  }
  // 决定 0072：scorecard.rules.requireCommands × backend 类未声明能产出命令退出码
  // 证据（reportsCommandExitCode 非 true）→ 命令事件不带数值退出码时评分不推断，这条
  // 规则通不过。判定与文案由 scorecard.js 的同一函数给出（派发面的提示同源），validate
  // 在静态阶段先提示（⚠，不改变 ok 与退出码）。
  const requireCommandsWarning = requireCommandsExitCodeWarning(agent, capabilities);
  if (requireCommandsWarning !== null) warnings.push(requireCommandsWarning);
  return warnings;
}

/**
 * registry validate（M6 worker 配置）：
 * 配置完整性检查（不连服务，纯静态校验）。
 *
 * 检查三层：
 *   1. JSON 可解析
 *   2. 每个 agent 字段齐全（复用 normalizeAgent）
 *   3. scorecard rules 形状正确（如有配置）
 */
async function registryValidateCommand(args, config) {
  const options = parseOptions(args);
  // TD-86（D2 A1）：--format json 输出 {checked, valid, agents:[{id,ok,issues[],warnings[]}]}。
  // 逐行 console.log 的既有计算结果（issues / kimi warning / 角色合同失败）原样入对象，
  // text 路径字节不变；JSON 模式维持 exit code 契约（invalid → exit 1）。
  const asJson = options.format === "json";
  const registryPath = resolve(options.registry ?? config.registry);
  // 首次安装尚未创建 config/agents.json 是正常初态：ENOENT 不外抛裸异常栈，
  // 按输出模式给可行动提示（onboarding）；其余读取失败仍按原行为抛出。
  let raw;
  try {
    raw = await readFile(registryPath, "utf8");
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
    if (asJson) {
      console.log(JSON.stringify({
        checked: 0,
        valid: false,
        agents: [],
        issues: ["未找到注册表文件（ENOENT）：如为首次安装，请先运行 npm run cli -- wao onboarding --agent <id> --apply"],
        infos: [],
      }, null, 2));
    } else {
      console.log(`✖ 未找到注册表文件（${escapeControlChars(registryPath)}）。如为首次安装，请先运行：npm run cli -- wao onboarding --agent <id> --apply`);
    }
    process.exitCode = 1;
    return;
  }

  let parsed;
  try {
    // TD-318: 安全解析——V8 报错自带源文本片段，旧实现原样转出会把 registry
    // 原文拼进 issues/文本行。新错误只有固定文案 + 行列号（src/safeText.js）。
    parsed = safeJsonParse(raw, "registry 文件");
  } catch (e) {
    if (asJson) {
      console.log(JSON.stringify({ checked: 0, valid: false, agents: [], issues: [e.message], infos: [] }, null, 2));
    } else {
      console.log(`✖ ${e.message}`);
    }
    process.exitCode = 1;
    return;
  }

  // 本次请求的车道表（一次读一次）+ 注册表两块的归属校验。
  // 块级配置错误（形状、覆盖里的四轴/认证字段、agents 撞车道 id 的
  // registry_migration_required、矩阵悬空/多行）与 JSON 解析失败同一早失败面。
  const lanesDoc = lanesDocForCall(options, config, config?.lanesDocFn);
  const rawBlockCheck = validateRegistryBlocks(parsed, lanesDoc, { registryPath });
  // 已退役旧键的可删提示只在 validate 里与其它 INFO 一起报（doctor 不报）。
  const blockCheck = { ...rawBlockCheck, infos: [...rawBlockCheck.infos, ...rawBlockCheck.retiredInfos] };
  let handle = null;
  let handleError = null;
  try {
    handle = registryFromDoc(parsed, lanesDoc);
  } catch (e) {
    handleError = e;
  }
  // 去重：合成器抛的 registry_migration_required 与块级校验是同一形状（同一文案）。
  const blockIssues = [...new Set([...blockCheck.issues, ...(handleError ? [handleError.message] : [])])];
  if (blockIssues.length > 0) {
    if (asJson) {
      console.log(JSON.stringify({ checked: 0, valid: false, agents: [], issues: blockIssues, infos: blockCheck.infos }, null, 2));
    } else {
      for (const i of blockIssues) console.log(`✖ ${escapeControlChars(i)}`);
      for (const i of blockCheck.infos) console.log(`ℹ ${escapeControlChars(i)}`);
    }
    process.exitCode = 1;
    return;
  }
  // 退役覆盖（laneOverrides 键不在车道表：这条不生效、可删）是 INFO——不进
  // valid/退出码，但它必须被说出来（registry validate 与 doctor 都报）。
  if (!asJson) {
    for (const i of blockCheck.infos) console.log(`ℹ ${escapeControlChars(i)}`);
  }
  const agents = parsed.agents ?? {};
  // 逐条校验的对象 = 生效条目（启用的车道 + 自包含条目）；车道条目的四轴与默认
  // 接线来自车道表，注册表只给本机差异。
  const effectiveAgents = new Map(handle.effectiveEntries());
  const ids = [...effectiveAgents.keys()];
  if (ids.length === 0) {
    if (asJson) {
      console.log(JSON.stringify({ checked: 0, valid: true, agents: [], infos: blockCheck.infos }, null, 2));
    } else {
      console.log("⚠  No agents in registry.");
    }
    return;
  }

  // R23-C §5: best-effort read of the certification ledger for the migration
  // advisories below — a missing/corrupt file means no worker records, which
  // means no advisories (no ledger to migrate; same fail-silent discipline as
  // registryInventory's buildCertMap). Validate stays static CONFIG
  // validation; the summary join only adds non-blocking visibility.
  let summaryWorkers;
  try {
    summaryWorkers = JSON.parse(
      await readFile(join(resolve(options.runDir ?? config.runDir), "reliability-summary.json"), "utf8"),
    )?.workers;
  } catch {
    summaryWorkers = undefined;
  }

  // TD-161: 闭集 SSOT——本地 KNOWN_BACKENDS 字面量已删，改用顶部 import 自
  // ../registry.js 的同名常量（加第六个 backend 只改 core 一处，不再两份手工拷贝）。
  let allOk = true;
  let checked = 0;
  const agentResults = [];

  for (const id of ids) {
    // 自包含条目读原文（raw 的 _comment*/id/seatRole 等 advisory 只对它们有意义）；
    // 车道条目没有 raw——生效条目就是它在这份文件里的全部事实。
    const agent = agents[id] ?? effectiveAgents.get(id);
    // 字段校验与展示用生效条目（车道条目的四轴与默认接线来自车道表）。
    const effective = agent !== null && typeof agent === "object" && !Array.isArray(agent)
      ? (effectiveAgents.get(id) ?? agent)
      : agent;
    // 硬校验与迁移/onboarding 共用同一实现（validateEntryWithRole）：条目形状、
    // backend 闭集、cwd、scorecard、args/prependArgs/env、normalizeAgent + 角色合同
    // 文件。validate 显示具体诊断原因；写盘方只显示固定文案。
    const roleCheck = (agent === null || typeof agent !== "object" || Array.isArray(agent))
      ? { issues: ["条目内容不是对象"], diagnostics: [], warnings: [] }
      : validateEntryWithRole(id, effective);
    const issues = roleCheck.issues;
    checked += 1;
    if (issues.length === 0) {
      const model = effective.model ? `${effective.model.id}` : (effective.backend === "claude-code" ? "claude" : "default");
      // TD-87（tokenBudget 静默无效陷阱）等能力 × 配置交叉提示：
      // ADR-0025 批次 2 起泛化：不硬编码 backend 名分支，读 backend 类闭集能力
      // 声明交叉校验。backendCapabilitySnapshot 构造 backend 实例本身零副作用（不
      // spawn、不联网），validate 保持纯静态。
      // TD-86：warning 文本（不含 `  ⚠ ${id}: ` 前缀，id 已是独立字段）进 JSON 的 warnings[]。
      const warnings = capabilityCrossCheckWarnings(effective, backendCapabilitySnapshot(effective));
      // 0065（0045 §1.2 终局）：seatRole 弃用 advisory——raw 在场即提示（不回显值，
      // 固定安全形状；不拒载不改变 valid/退出码）。归一化已 strip 该字段。
      if (agent && typeof agent === "object" && Object.prototype.hasOwnProperty.call(agent, "seatRole")) {
        warnings.push("seatRole 已废弃（对抗性按审者×作者车道派生；读取面忽略）——可从 registry 删除该字段");
      }
      // TD-318 复核：条目自带的 id 字段不再生效（normalizeAgent 恒以键名为 id）。
      // 与键名不一致时给固定文案 warning——不回显那个值（它可能携带换行/敏感串，
      // 换行在文本模式可伪造一行），只让配置者知道键名说了算。
      if (Object.prototype.hasOwnProperty.call(agent, "id") && agent.id !== id) {
        warnings.push("条目里的 id 字段与键名不一致，已按键名处理（条目自带 id 不生效）");
      }
      // R23-C §5: half-migration visibility — a registered lane whose summary
      // worker record predates the R23-C schema (missing providerKey /
      // lastFullHealthyRunAt) gets NON-BLOCKING advisories. certMigrationAdvisories
      // returns bare lines (NO id prefix — the render below / the JSON id field
      // carries the id exactly once), never echoes record values (disk data may
      // be tampered), and no record at all means no ledger → no advisory. This
      // does not change validate's pass/fail semantics.
      warnings.push(...certMigrationAdvisories(summaryWorkers?.[id]));

      if (asJson) {
        agentResults.push({ id, ok: true, issues: [], warnings });
      } else {
        // TD-318: backend/model 与 warning 文案都携带配置来源值——转义防伪造行
        //（✔ 分支的 backend 虽必属闭集、model.id 仍是自由配置值）。
        console.log(`✔ ${id}\t${escapeControlChars(effective.backend)}\t${escapeControlChars(model)}`);
        for (const w of warnings) {
          console.log(`  ⚠ ${id}: ${escapeControlChars(w)}`);
        }
      }
    } else {
      // 角色合同等硬错误：registry validate 作为诊断命令显示具体原因；写盘方
      // （迁移/onboarding）只用固定文案。诊断文本进输出前同样过控制字符转义。
      const shownIssues = roleCheck.diagnostics.length > 0 ? roleCheck.diagnostics : issues;
      // TD-317: 非法键名的条目绝不回显键名（敏感串进输出、换行在文本模式伪造
      // 一行），改用它在 agents 里的 1 起序号指代。normalizeAgent 的非法 id 检查
      // 在所有字段检查之前（固定文案 throw，src/registry.js），所以这类条目必然
      // 走本分支——✔ 行/角色合同失败行/warnings 对其不可达，issues 里也只有
      // 固定文案（不会出现 `Agent <非法键名> ...` 消息）。
      if (isValidCanonicalAgentId(id)) {
        if (asJson) {
          agentResults.push({ id, ok: false, issues: shownIssues, warnings: [] });
        } else {
          // TD-318: issues 携带配置来源值（unknown-backend 指路里的 backend、env 键名）——转义。
          console.log(`✖ ${id}\t${escapeControlChars(shownIssues.join("; "))}`);
        }
      } else {
        const position = ids.indexOf(id) + 1;
        if (asJson) {
          agentResults.push({ id: null, position, ok: false, issues: shownIssues, warnings: [] });
        } else {
          // TD-318: 序号指代写法保持现状（TD-317）；issues 部分同样过转义。
          console.log(`✖ #${position}\t键名不是合法 agent id，不回显（本条以 1 起序号指代）\t${escapeControlChars(shownIssues.join("; "))}`);
        }
      }
      allOk = false;
    }
  }

  if (asJson) {
    // 退役覆盖 INFO 恒在 JSON 里（空数组也带）——自动化不必靠"零条目"分支才能读到。
    console.log(JSON.stringify({ checked, valid: allOk, agents: agentResults, infos: blockCheck.infos }, null, 2));
  } else {
    console.log(`\n${checked} agent(s) checked, ${allOk ? "all valid" : "has errors"}`);
  }
  if (!allOk) process.exitCode = 1;
}

export { registryCommand, registryValidateCommand };
