// src/application/routePlan.js
//
// 派工路线的计算（本批新增；两轮续修按 Lead 评审对齐任务书）：路线表（注册表
// routes 的解析结果）× 车道行 × 轮换记录 × 此刻 → 每个用途此刻该派谁、一行理由、
// 按顺序排好的轮换候选。
//
// 纯函数：不读文件、不读时钟（此刻由参数给）、不导入 laneProfile.js/modelFamily.js
// ——车道行由调用方准备好（lanesView 的 routeLaneRows）：族系已推断、高峰已判定、
// 额度状态已算好，本模块只做挑选与理由组装。
//
// 规则（Owner 定，任务书原话为准）：
//   - 能用 = 没暂停、此刻不在高峰（没声明高峰的车道永远不在高峰）、不是 exhausted；
//   - 加码富余格：某用途 escalate 里能用（没暂停、不在高峰、没用尽）且富余的车道，
//     先按车道去重后作为单独的格加进挑选与候选，排在最前（与 order 里富余格排最前
//     同一套顺序；理由写"加码车道富余，优先"）；它同时出现在 order 组格里时从原组
//     拿出来单独成格（原组剩下的成员保留）；首选、候选、轮换指针、核对都认这同一
//     份唯一格；不富余的加码车道不进挑选、行为不变；
//   - first：第一格（富余重排后的第一格，见下）"能用且不紧张"就取它；否则在全部
//     能用的格之间轮换——从轮换记录里上一单的下一格开始，紧张的格也留在池里，
//     但不紧张的优先；第一格在高峰时不固定落到第二格（轮换会换格）；
//   - rotate：从上一单的下一格开始，取第一条能用且不紧张的；都紧张时取剩得最多
//     的；富余格优先（先按原 order 算轮换顺序，再把其中能用的富余格稳定地挪到
//     最前，理由如实写"富余优先"）；
//   - 组格：组内取第一条能用的（同样不紧张优先）；
//   - 紧张车道之间（都紧张的首选、组格代表、候选末尾的紧张部分、兜底取）按剩余
//     百分比从多到少（quota.leftPct）：同值或读不出保持原顺序，读不出的排在读得出
//     的后面；不紧张车道的位置与先后不变；
//   - fallback（任务书："本路线全部候选都不能用或都紧张时，改按那条路线算"）：
//     全部能用格都紧张且写了 fallback → 算 fallback 路线，它给出真能用且不紧张
//     的 pick 才采用（两边都紧张就保留本路线的紧张 pick——同样紧张时优先本路线，
//     Lead 口径）；本路线没有可用 pick（含格被清空的空路线）且 fallback 给出
//     **真能用**的 pick 才采用——它自己兜底出来的不可用车道不压过本路线，本路线
//     自己兜底（取第一条没用尽、也没暂停的；高峰可以）；
//     借备用路线只借格与模式：整条 fallback 链的轮换读取都按发起用途的记录，
//     受理后的写入也按发起用途，绝不推进被借用途自己的轮换；
//   - 候选：从 pick 开始（pick 非 null 时 candidates[0] 恒为 pick），按本次挑选
//     顺序展开、不紧张的在前紧张的在后，再做族系去重（未知族系不去重）与条数
//     上限，供下一批多席会审按序取席；
//   - firm 只看挑选用到的车道（本路线 order 的车道 + fallback 实际采用的那条
//     路线），不看 escalate——非富余 escalate 只是列出来（富余的单独成格进候选，
//     但 firm 仍只按 order 算）；escalateSurplus 只收能用且富余的（暂停/高峰中
//     的不收）；unknown 才算额度未知（untracked=没有来源是事实，不影响）；本路线
//     一格都没有时 firm=false；
//   - 理由只说"为什么没取前面的格"：挑选顺序里排在 pick 之前的格（加 pick 所在
//     组格的其余车道）才进 reason；pick 是兜底来的就全列。skipped 字段仍是全量。

import { ROUTE_PURPOSES } from "../registry.js";

/** 公共 lanePlan.issues 的条数上限（lead_preflight 的 wire 上限是 16；留余量放
 *  汇总行，保证诊断再多也不会把整段 lanePlan 挤成 null）。完整诊断见
 *  `wao registry validate`（直接读 routesFromDoc 的完整 issues）。 */
export const LANE_PLAN_ISSUES_MAX = 12;
/** 单条诊断的字数上限（预检单条 wire 上限 512；超长截短，不让一条长诊断挤掉整段）。 */
export const LANE_PLAN_ISSUE_MAX_CHARS = 200;

/** 公共 lanePlan 的有界诊断汇总：最多前 N 条 + 末尾一条"另有 K 条，见 validate"。 */
function boundedRouteIssues(routeIssues) {
  const all = (Array.isArray(routeIssues) ? routeIssues : []).map((issue) => (
    issue.length > LANE_PLAN_ISSUE_MAX_CHARS ? `${issue.slice(0, LANE_PLAN_ISSUE_MAX_CHARS - 1)}…` : issue));
  if (all.length <= LANE_PLAN_ISSUES_MAX) return all;
  const rest = all.length - LANE_PLAN_ISSUES_MAX;
  return [
    ...all.slice(0, LANE_PLAN_ISSUES_MAX),
    `另有 ${rest} 条，见 \`wao registry validate\``,
  ];
}

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const held = (row) => row?.held === true;
const inPeak = (row) => row?.peak != null && row.peak.state === "peak";
const exhausted = (row) => row?.quota?.state === "exhausted";

/** 能用 = 没暂停、此刻不在高峰、不是 exhausted（车道行缺失=不能用）。 */
const usable = (row) => row != null && !held(row) && !inPeak(row) && !exhausted(row);
const tight = (row) => row?.quota?.state === "tight";
const surplus = (row) => row?.quota?.state === "surplus";

/** 高峰的一句原因："高峰至北京 18:00（UTC 10:00）"（untilLocal 与 UTC 同源 peakNowAt）。 */
function peakCause(peak) {
  const at = Date.parse(peak?.until ?? "");
  const p = (n) => String(n).padStart(2, "0");
  const utc = Number.isFinite(at) ? `（UTC ${p(new Date(at).getUTCHours())}:${p(new Date(at).getUTCMinutes())}）` : "";
  return `高峰至北京 ${peak.untilLocal}${utc}`;
}

/** 一条不可用车道的原因词。 */
function causeOf(row) {
  if (row == null) return "不在本机车道行";
  if (held(row)) return "暂停";
  if (inPeak(row)) return peakCause(row.peak);
  if (exhausted(row)) return "额度用尽";
  return "不可用";
}

/** 只换紧张车道之间的先后：在紧张行原来占的位置上按剩余百分比从多到少重排（稳定
 *  排序；读不出按 -1 排在读得出的后面），不紧张的原地不动。 */
function tightByLeft(rows) {
  const leftOf = (row) => row.quota.leftPct ?? -1;
  const sorted = rows.filter(tight).sort((a, b) => leftOf(b) - leftOf(a));
  let next = 0;
  return rows.map((row) => (tight(row) ? sorted[next++] : row));
}

/** 组格的代表：组内富余优先，再取第一条能用的（不紧张优先，都紧张取剩得最多的）；
 *  整组不能用=null。 */
function cellRowOf(ids, rowOf) {
  const candidates = ids.map(rowOf).filter(usable);
  const ordered = [...candidates.filter((row) => surplus(row)), ...candidates];
  return ordered.find((row) => !tight(row)) ?? tightByLeft(candidates)[0] ?? null;
}

/**
 * 一个用途的路线计算（fallback 由 fallbackOf 递归给出，本函数决定采不采用）。
 * @param {string} name 用途
 * @param {object} route 解析后的路线 {order, mode, escalate, fallback}
 * @param {object} ctx {rowOf, rotation, candidateCap}
 * @param {(name: string, rotationName: string) => object|null} fallbackOf 目标用途的结果（resolve 递归）
 * @param {string} rotationName 发起用途；fallback 整条链都读它的轮换记录
 */
function planPurpose(name, route, ctx, fallbackOf, rotationName = name) {
  const { rowOf, rotation, candidateCap } = ctx;
  const orderCellsRaw = Array.isArray(route.order) ? route.order : [];
  const rawEscalateIds = Array.isArray(route.escalate) ? route.escalate : [];
  const escalateIds = [...new Set(rawEscalateIds)]; // 先按车道去重（重复写的只认第一条）
  const escalateRows = escalateIds.map(rowOf);
  const escalate = escalateIds.filter((_, i) => escalateRows[i] != null);
  const escalateSurplus = escalateIds.filter((_, i) => escalateRows[i] != null && surplus(escalateRows[i]) && usable(escalateRows[i]));
  const escalateSurplusSet = new Set(escalateSurplus);
  const escalateIdSet = new Set(escalate);
  const isEscalateRow = (row) => row != null && escalateSurplusSet.has(row.id);
  // 唯一格：当次进候选的富余加码车道从原组格拿出来单独成一格（原组剩下的成员保留），
  // 排在最前；order 里的重复车道按首次出现去重。首选、轮换指针、候选共用这一份。
  const cells = escalateSurplus.map((id) => [id]);
  const seenLanes = new Set();
  for (const ids of orderCellsRaw) {
    const cleaned = [];
    for (const id of ids) {
      if (escalateSurplusSet.has(id) || seenLanes.has(id)) continue;
      seenLanes.add(id);
      cleaned.push(id);
    }
    if (cleaned.length > 0) cells.push(cleaned);
  }
  const cellRows = cells.map((ids) => cellRowOf(ids, rowOf));
  const escalateCellCount = escalateSurplus.length;
  const isEscalateCell = (idx) => idx < escalateCellCount;
  const allIdxs = [...cells.keys()];
  const prevLane = rotation?.[rotationName]?.lane ?? null;
  const hasRecord = prevLane != null;
  const prevIdx = allIdxs.findIndex((i) => cells[i].includes(prevLane));
  const prevInRoute = prevIdx !== -1;
  // 挑选顺序只算这一份（pick、理由的"排在前面"、候选三处共用，每格恰好一次）：
  // 能用的富余格稳定地挪到最前（富余优先；加码富余格在最前），其余格保持原顺序。
  const surplusIdxs = allIdxs.filter((i) => cellRows[i] !== null && surplus(cellRows[i]));
  const scanIdxs = [...surplusIdxs, ...allIdxs.filter((i) => !surplusIdxs.includes(i))];
  // 轮换池：从上一单的下一格开始转一圈（只有取不了第一格时才用），能用的格按
  // 轮换顺序，再把其中能用的富余格稳定地挪到最前（富余优先不被轮换甩走）；
  // 其中加码富余格始终排在最前。
  const start = prevIdx === -1 ? 0 : (prevIdx + 1) % allIdxs.length;
  const rotatedIdxs = allIdxs.length > 0 ? [...allIdxs.slice(start), ...allIdxs.slice(0, start)] : [];
  const rotSurplusIdxs = rotatedIdxs.filter((i) => surplusIdxs.includes(i));
  // 轮换顺序（富余格挪前）：pick 来自轮换池时，理由的"排在前面"与候选都按它展开。
  const rotIdxs = [
    ...rotSurplusIdxs.filter(isEscalateCell),
    ...rotSurplusIdxs.filter((i) => !isEscalateCell(i)),
    ...rotatedIdxs.filter((i) => !surplusIdxs.includes(i)),
  ];
  const pool = rotIdxs.map((i) => cellRows[i]).filter((row) => row !== null);

  const inner = route.fallback != null && route.fallback !== name
    ? fallbackOf(route.fallback, rotationName)
    : null;
  let pickRow = null;
  let pickWhy = null;
  let pickKind = null; // 内部渲染类别："head" / "rotation" / "tight-all" / "keep-own" / "nonexhausted"
  let pickedFirstHead = false; // first 取了第一格（理由与候选按 scanIdxs；其余按轮换顺序 rotIdxs）
  if (scanIdxs.length > 0) {
    // first 的第一格与轮换记录无关：第一格能用且不紧张就取它（"按首选"只在这里写）。
    const head = cellRows[scanIdxs[0]];
    if (route.mode === "first" && usable(head) && !tight(head)) {
      pickRow = head;
      pickedFirstHead = true;
      pickWhy = isEscalateRow(head) ? "加码车道富余，优先" : surplus(head) ? "富余优先" : "按首选";
      pickKind = "head";
    } else if (pool.length > 0) {
      pickRow = pool.find((row) => !tight(row)) ?? tightByLeft(pool)[0];
      if (pool.every((row) => tight(row))) {
        pickWhy = "候选都紧张，取剩得最多的";
        pickKind = "tight-all";
      } else if (surplus(pickRow) && pickRow === pool[0]) {
        pickWhy = isEscalateRow(pickRow) ? "加码车道富余，优先" : "富余优先";
        pickKind = "head";
      } else if (pool.length === 1 && hasRecord && prevInRoute) {
        pickWhy = "只有这一格能用";
        pickKind = "rotation";
      } else if (hasRecord && prevInRoute && cells[prevIdx].includes(pickRow.id)) {
        pickWhy = `上一单 ${prevLane}，其余格紧张或不可用，仍取它`;
        pickKind = "rotation";
      } else if (hasRecord && prevInRoute) {
        pickWhy = `上一单 ${prevLane}，轮到下一格`;
        pickKind = "rotation";
      } else if (hasRecord && escalateIdSet.has(prevLane) && !surplus(rowOf(prevLane))) {
        pickWhy = `上一单 ${prevLane} 是富余加码车道，已回落，从头开始`;
        pickKind = "rotation";
      } else if (hasRecord) {
        pickWhy = `上一单 ${prevLane} 不在本路线，从头开始`;
        pickKind = "rotation";
      } else {
        pickWhy = "轮换（暂无上一单记录），按顺序";
        pickKind = "rotation";
      }
    }
  }

  // ── fallback（任务书："全部候选都不能用或都紧张时，改按那条路线算"）：
  //    只有它给出**真能用**的 pick 才压过本路线；它自己兜底出来的不可用车道不采
  //    用，本路线自己兜底。
  let adopted = null; // {inner, head} —— head 进理由（"本路线候选都紧张"/"本路线全部不可用"/"本路线没有可用格"）
  if (pickRow !== null && pool.length > 0 && pool.every((row) => tight(row)) && inner !== null) {
    const innerPick = inner.plan.pick;
    const fbRow = innerPick === null ? null : rowOf(innerPick);
    if (fbRow != null && usable(fbRow) && !tight(fbRow)) adopted = { inner, head: "本路线候选都紧张" };
    else {
      pickWhy = `候选都紧张，${route.fallback} 路线也没有不紧张的 pick，保留本路线的`;
      pickKind = "keep-own";
    }
  } else if (pickRow === null && inner !== null && inner.plan.pick !== null) {
    const fbRow = rowOf(inner.plan.pick);
    if (fbRow != null && usable(fbRow)) {
      adopted = { inner, head: cells.length > 0 ? "本路线全部不可用" : "本路线没有可用格" };
    }
  }
  // 没有可用 pick（没有 fallback，或 fallback 也没给出能用的 pick）：本路线
  // "取第一条没用尽、也没暂停的"兜底（高峰可以，暂停不行）。
  if (pickRow === null && cells.length > 0) {
    const nonExhausted = tightByLeft(cells.flat().map(rowOf)
      .filter((row) => row != null && !exhausted(row) && !held(row)))[0] ?? null;
    if (nonExhausted !== null) {
      pickRow = nonExhausted;
      pickWhy = "全部不可用（高峰/暂停），取没用尽的";
      pickKind = "nonexhausted";
    }
  }

  // ── skipped：没被选中且不能用的车道带原因；能用但紧张、最终没被选中的也进
  //    skipped（原因写"紧张（<quota.reason>）"）。最终 pick（fallback 采用时是
  //    它的 pick）不算 skipped。skipped 是全量；reason 只取排在前面的格。
  const effectivePickId = adopted !== null ? adopted.inner.plan.pick : pickRow?.id ?? null;
  const skipped = [];
  for (const ids of cells) {
    for (const id of ids) {
      if (effectivePickId !== null && id === effectivePickId) continue;
      const row = rowOf(id);
      if (!usable(row)) skipped.push({ lane: id, reason: causeOf(row) });
      else if (tight(row)) skipped.push({ lane: id, reason: `紧张（${row.quota?.reason ?? "紧张"}）` });
    }
  }

  // ── 候选：从 pick 开始按本次挑选顺序展开，不紧张的在前紧张的在后，再族系去重
  //    （未知族系不去重）取前 N——下一批多席会审按这个顺序取席。
  // 挑选顺序：first 取了第一格按 scanIdxs（order 顺序），其余（轮换池里挑的）按轮换顺序。
  const pickOrder = pickedFirstHead ? scanIdxs : rotIdxs;
  // 实际采纳的格（内部派生，只给 routeCheck 用；不解析 reason 文案反推）：
  // 本路线挑出来的 pick 取它所在的格（组格含同组全部成员）；兜底取的取它所在的
  // 格；fallback 被采纳时取 fallback 递归结果里实际采纳的格（多跳 fallback 也
  // 一路带下来）。pick=null 时为空数组。
  const ownPickCell = pickRow === null
    ? []
    : pickKind === "nonexhausted"
      ? (cells.find((ids) => ids.includes(pickRow.id)) ?? [pickRow.id])
      : (cells[pickOrder.find((i) => cellRows[i] === pickRow)] ?? [pickRow.id]);
  const adoptedCell = adopted !== null ? adopted.inner.adoptedCell : ownPickCell;
  const candidates = [];
  if (pickRow !== null && adopted === null) {
    const pickAt = Math.max(0, pickOrder.findIndex((i) => cellRows[i] === pickRow));
    const fromPick = pickOrder.length > 0
      ? [...pickOrder.slice(pickAt), ...pickOrder.slice(0, pickAt)]
      : [];
    const rest = fromPick.map((i) => cellRows[i]).filter((row) => row !== null && row !== pickRow);
    const seq = [pickRow, ...rest.filter((row) => !tight(row)), ...tightByLeft(rest.filter(tight))];
    const seenFamilies = new Set();
    for (const row of seq) {
      if (row.family != null && seenFamilies.has(row.family)) continue;
      if (row.family != null) seenFamilies.add(row.family);
      candidates.push(row.id);
      if (candidates.length >= candidateCap) break;
    }
  }

  // ── firm 只看挑选用到的格（本路线唯一格：order 与进候选的富余加码单格；
  //    fallback 采用时连它的格）。非富余的 escalate 不算。
  const consulted = [...new Set(cells.flat())];
  const firmOwn = cells.length > 0 && consulted.every((id) => {
    const row = rowOf(id);
    return row != null && row.quota != null && row.quota.state !== "unknown";
  });
  const firm = adopted !== null ? firmOwn && adopted.inner.plan.firm : firmOwn;

  // ── 理由：只说"为什么没取前面的格"——同一份挑选顺序里排在 pick 之前的格（含
  //    pick 所在组格里的其余车道）；pick 不是从挑选顺序里来的（兜底）就全列。
  const pickPos = pickRow === null ? -1 : pickOrder.findIndex((i) => cellRows[i] === pickRow);
  const before = pickPos === -1 ? null : new Set(pickOrder.slice(0, pickPos + 1).flatMap((i) => cells[i]));
  const parts = skipped
    .filter(({ lane }) => before === null || before.has(lane))
    .map(({ lane, reason }) => `${lane} ${reason}，跳过`);

  if (adopted !== null) {
    const adoptedChain = [name, ...(Array.isArray(adopted.inner.adoptedChain) ? adopted.inner.adoptedChain : [])];
    const innerChainCells = Array.isArray(adopted.inner.adoptedChainCells) ? adopted.inner.adoptedChainCells : [];
    return {
      plan: {
        pick: adopted.inner.plan.pick,
        candidates: adopted.inner.plan.candidates,
        reason: `${parts.length > 0 ? `${parts.join("；")}；` : ""}${adopted.head}，按 ${route.fallback} 路线（${adopted.inner.plan.reason}）`,
        skipped,
        escalate,
        escalateSurplus,
        firm,
      },
      adoptedCell,
      adoptedChain,
      adoptedChainCells: [...cells, ...innerChainCells],
    };
  }

  const brief = pickRow === null ? "" : pickRow.quota?.brief ?? "";
  const briefText = brief !== "" ? `${pickRow.id} ${brief}` : pickRow?.id ?? "";
  const partsPrefix = parts.length > 0 ? `${parts.join("；")}；` : "";
  let reason;
  if (pickRow === null) {
    // 三种无 pick 的情况措辞分清：车道行缺失 / 全部不可用（暂停或高峰）/ 全部用尽。
    const cause = cells.length === 0
      ? "路线没有可用格"
      : cells.flat().some((id) => rowOf(id) == null)
        ? "路线的车道不在本机车道行"
        : cells.flat().map(rowOf).every((row) => row != null && exhausted(row))
          ? "全部用尽"
          : "全部不可用（暂停或高峰）";
    reason = inner !== null
      ? `${cause}，${route.fallback} 路线也没有可用的 pick`
      : `${cause}，无可用车道`;
  } else if (pickKind === "head") {
    reason = `${partsPrefix}${briefText}，${pickWhy}`;
  } else if (pickKind === "nonexhausted") {
    const fbNote = inner !== null ? `${route.fallback} 路线也没有可用的 pick；` : "";
    reason = `${partsPrefix}${fbNote}${pickWhy} ${briefText}`;
  } else if (pickKind === "keep-own") {
    reason = `${partsPrefix}${pickWhy} ${briefText}`;
  } else {
    reason = `${partsPrefix}${pickWhy}：${briefText}`;
  }

  return {
    plan: { pick: pickRow === null ? null : pickRow.id, candidates, reason, skipped, escalate, escalateSurplus, firm },
    adoptedCell,
    adoptedChain: [name],
    adoptedChainCells: cells,
  };
}

/**
 * 派工路线的计算。
 * @param {object} input
 * @param {object|null} input.routes 注册表 routes 的解析结果（null=没写或整表降级——
 *   此时只回 issues，不算任何用途）
 * @param {object[]} [input.routeIssues] 路线表的解析 issue（降级说明随输出透出）
 * @param {Map<string, object>|object} input.laneRows 车道行（routeLaneRows 的产物：
 *   { id, family, held, peak, quota }，quota=computeQuotaState 的结果）
 * @param {object} [input.rotation] 轮换记录（routeState 文件的 rotation：用途 → {lane, runId, at}）
 * @param {number} input.nowMs 此刻（纯函数：时钟由参数给）
 * @param {number} [input.candidateCap] 候选条数上限（下一批多席会审的席数；缺省 3）
 * @param {boolean} [input.includeAdoptedCells] 仅内部调用方（routeCheck / 一屏显示）用：
 *   为 true 时额外返回 `adoptedCells`（用途 → 实际采纳的格成员数组）、`adoptedChains`
 *   （用途 → 实际采纳链上的用途名数组，含当前用途；未采纳 fallback 时只有自己）与
 *   `adoptedChainCells`（用途 → 实际采纳链上的格数组，含进候选的富余加码单格），供
 *   核对层、会审席位允许集与一屏"多席依次"共用；缺省 false——公共输出形状不变
 *   （purposes 的每个用途恰七键，顶层仍只有 purposes/notes/issues 三键）。
 * @returns {{purposes: object, notes: object[], issues: object[], adoptedCells?: object,
 *   adoptedChains?: object, adoptedChainCells?: object}}
 *   purposes：用途 → { pick, candidates, reason, skipped, escalate, escalateSurplus, firm }
 *   （只含路线表写了的用途，按用途闭集顺序）；notes=路线表的 notes；issues=路线表的
 *   解析 issue 的有界汇总（最多 LANE_PLAN_ISSUES_MAX 条，超量时末尾一条"另有 K 条，
 *   见 `wao registry validate`"——完整诊断在 registry validate）；adoptedCells/
 *   adoptedChains/adoptedChainCells 仅在 includeAdoptedCells=true 时在场（用途 →
 *   实际采纳的格成员数组 / 采纳链用途数组 / 采纳链格数组）。
 */
export function computeRoutePlan({
  routes = null, routeIssues = [], laneRows, rotation = {}, nowMs, candidateCap = 3,
  includeAdoptedCells = false,
} = {}) {
  const purposes = {};
  const notes = Array.isArray(routes?.notes) ? [...routes.notes] : [];
  const issues = boundedRouteIssues(routeIssues);
  if (!isPlainObject(routes) || !isPlainObject(routes.purposes)) {
    const empty = { purposes, notes, issues };
    if (includeAdoptedCells === true) {
      empty.adoptedCells = {};
      empty.adoptedChains = {};
      empty.adoptedChainCells = {};
    }
    return empty;
  }
  const rowsById = laneRows instanceof Map ? laneRows : new Map(Object.entries(isPlainObject(laneRows) ? laneRows : {}));
  const rowOf = (id) => rowsById.get(id) ?? null;
  // fallback 的解析已保证不成环；这里仍按深度防御（链上用途至多闭集大小）。
  // 同一条被借路线可能既要按自己的记录算，又要按某个发起用途的记录算；
  // 缓存键必须带发起用途，否则先算的一种会污染另一种。
  const cache = new Map(); // 发起用途 + 路线用途 → { plan, adoptedCell }
  const cacheKey = (name, rotationName) => `${rotationName}\0${name}`;
  const resolve = (name, rotationName = name, depth = 0) => {
    const key = cacheKey(name, rotationName);
    if (cache.has(key)) return cache.get(key);
    if (depth > ROUTE_PURPOSES.length) return null;
    const route = routes.purposes[name];
    if (route == null) return null;
    const result = planPurpose(
      name,
      route,
      { rowOf, rotation, candidateCap },
      (fbName, origin) => resolve(fbName, origin, depth + 1),
      rotationName,
    );
    cache.set(key, result);
    return result;
  };
  for (const name of ROUTE_PURPOSES) {
    if (routes.purposes[name] == null) continue;
    const resolved = resolve(name, name);
    purposes[name] = resolved === null ? null : resolved.plan;
  }
  const output = { purposes, notes, issues };
  if (includeAdoptedCells === true) {
    const adoptedCells = {};
    const adoptedChains = {};
    const adoptedChainCells = {};
    for (const name of Object.keys(purposes)) {
      const cached = cache.get(cacheKey(name, name));
      const cell = cached?.adoptedCell;
      adoptedCells[name] = Array.isArray(cell) ? [...cell] : [];
      const chain = cached?.adoptedChain;
      adoptedChains[name] = Array.isArray(chain) && chain.length > 0 ? [...chain] : [name];
      const chainCells = cached?.adoptedChainCells;
      adoptedChainCells[name] = Array.isArray(chainCells)
        ? chainCells.map((ids) => (Array.isArray(ids) ? [...ids] : []))
        : [];
    }
    output.adoptedCells = adoptedCells;
    output.adoptedChains = adoptedChains;
    output.adoptedChainCells = adoptedChainCells;
  }
  return output;
}
