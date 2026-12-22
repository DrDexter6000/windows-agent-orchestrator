// src/owner-dashboard/v2/sidebarview.js
//
// Draws the worker detail (detail.js's view model) into the detail column. DOM code, same
// text-safety rule as every v2 view: plain text nodes only. A brief, an answer, a path or a
// command is drawn as the text the server sent (already redacted, folded and bounded there);
// the column is read-only — its buttons only open another run, pick a tab, fold a list, or copy
// a reference.
//
// Batch 235a: the drawer is gone. Narrow, the column is the whole screen (‹ 返回 on top); wide,
// it is the right column beside the list. The top panel is the status square + one sentence + the
// dial, one line of 车道 · 项目 · 最近动静, the five-cell stage track (a review's facts beside it),
// the continuation chain, and the failure diagnosis. A reviewer's detail starts with the switch bar of
// the review's reviewers (batch 236b). Below it the segmented control 01 任务书 / 02 动态 /
// 03 交付 keeps the three tabs' content unchanged; the Activity list inside it keeps its own
// stable frame.

import { askQuote, chevron, dialNode, h, invalidateRegion, laneNameNode, mount, seatToneOf, seatWordOf, silentSquare, skeletonNodes, stageTrack, SYM_CLASS } from "./views.js";
import { formatAgo, formatBytes, formatDurationClock, formatTps, formatTpsNote, formatWhen, failureWords, t, tn } from "./i18n.js";
import { TABS, activeTab } from "./detail.js";
import { newestRowHeight, renderActivity } from "./activityview.js";
import { renderMarkdown } from "./markdown.js";

/**
 * The stage track's cells whose mark changed since the last draw (done / current / bad / ended):
 * only they animate (300 ms). The first draw of a panel animates nothing: a state arriving is not
 * the panel opening.
 */
const lastMarks = new WeakMap();
/** The four stable regions of an open detail (head / top / tabs / panel), per root. */
const frames = new WeakMap();
/** The stable Activity host inside the panel region, so its list is never rebuilt wholesale. */
const activityHosts = new WeakMap();
/** Bumped whenever a detail frame is (re)created, so an old message signature can never suppress it. */
const frameEpoch = new WeakMap();

function arrivedCells(root, vm) {
  const previous = lastMarks.get(root);
  const sameRun = previous !== undefined && previous.runId === vm.runId;
  const next = new Map();
  const arrived = new Set();
  for (const cell of vm.track.cells) {
    next.set(cell.id, cell.mark);
    if (sameRun && previous.marks.get(cell.id) !== cell.mark && cell.mark !== "future" && cell.mark !== "unknown") arrived.add(cell.id);
  }
  lastMarks.set(root, { runId: vm.runId, marks: next });
  return arrived;
}

// ===== the top panel =====

/**
 * The one status sentence: the words of the run's status (detail.js vm.status — the same function the
 * list rows read), so the panel says what the row beside it says.
 */
function statusWords(vm, lang) {
  return vm.status.voice.map((key) => t(lang, key)).join(" · ");
}

/** The dial of the top panel (the cards' own words): waiting for the Lead counts from the
 * delivery's settle moment (the decision's own clock), still running from its start, ended does
 * not tick. A wait without a settle clock is not invented: it keeps the run dial. Owner 240e: every
 * duration here is the board's one clock format (时:分, no seconds; the words only under a minute). */
function panelDial(vm, lang) {
  const waitingMs = vm.status.waiting && Number.isFinite(vm.deliverable?.decision?.awaitingForMs) ? vm.deliverable.decision.awaitingForMs : null;
  if (waitingMs !== null) {
    const ref = typeof vm.refMs === "number" ? vm.refMs : Date.now();
    return dialNode("wait", ref - waitingMs, lang);
  }
  if (vm.health.terminal) return h("span", { class: "dur mono", text: t(lang, "sb.ranFor", { d: formatDurationClock(lang, vm.elapsedMs ?? 0) }) });
  if (typeof vm.elapsedMs !== "number") return null;
  const since = (typeof vm.refMs === "number" ? vm.refMs : Date.now()) - vm.elapsedMs;
  return dialNode("run", since, lang);
}

function trackArrived(track, arrived, lang) {
  const node = stageTrack(track, lang, true);
  for (const cell of node.querySelectorAll?.("[data-st]") ?? []) {
    if (arrived.has(cell.getAttribute("data-st"))) cell.className = `${cell.className} st-arrive`;
  }
  return node;
}

function failureNode(failure, lang) {
  const rows = [];
  // 243: the reason in the interface's own words — the same lookup the map reads (i18n.failureWords). The packaging
  // code comes from the DELIVERY axis here: this body's failure.code is the diagnosis code only (the diagnosis of a
  // packaging failure carries none — see ownerWorkerDetail.failureBlock), while the delivery axis projects it
  // through the closed set. A value outside the closed set says only that something went wrong and keeps its raw
  // value in the title.
  const words = failureWords(lang, { category: failure.category, code: failure.packagingFailure ?? failure.code });
  if (words !== null) {
    // The reason is prose now, not a code: no mono face.
    rows.push(h("div", { class: "detail-row" }, h("dt", { text: t(lang, "sb.diag") }), h("dd", { title: words.title ?? undefined, text: words.text })));
  }
  const iso = failure.isolation;
  if (iso !== null) {
    for (const [key, label] of [["reason", "sb.iso.reason"], ["destination", "sb.iso.destination"], ["reportedPath", "sb.iso.reported"], ["resolvedPath", "sb.iso.resolved"], ["physicalLanding", "sb.iso.physicalLanding"], ["escapedAt", "sb.iso.escapedAt"]]) {
      const value = iso[key];
      if (value !== null) rows.push(h("div", { class: "detail-row" }, h("dt", { text: t(lang, label) }), h("dd", { class: "mono", text: value })));
    }
  }
  for (const entry of failure.evidence) {
    rows.push(h("div", { class: "detail-row" }, h("dt", { class: "mono", text: entry.eventType ?? "" }), h("dd", { class: "evidence-fact", text: entry.fact ?? "" })));
  }
  return rows.length === 0 ? null : h("dl", { class: "detail-list sb-failure" }, rows);
}

/** The continuation chain: 第 1 轮 · 已退回 → 第 2 轮 · 进行中 (the previous round opens). */
function roundChain(vm, lang, actions) {
  // The task's rounds as the list knows them: every one a node (the open one marked, the others buttons that open that round).
  if (vm.rounds.length > 1) {
    const nodes = [];
    vm.rounds.forEach((round, index) => {
      if (index > 0) nodes.push(h("span", { class: "chain-ar", "aria-hidden": "true", text: "→" }));
      const name = t(lang, round.complete ? "wk.round" : "wk.roundAtLeast", { n: round.number });
      if (round.current) {
        const words = vm.health.terminal ? statusWords(vm, lang) : t(lang, "wk.stage.active");
        nodes.push(h("span", { class: "chain-node chain-cur", text: `${name} · ${words}` }));
      } else {
        nodes.push(h("span", { class: "chain-node" }, h("button", { type: "button", class: "link-btn", "data-fk": `round:${round.runId}`, on: { click: () => actions.openWorker(round.runId) }, text: `${name} · ${t(lang, round.word)}` })));
      }
    });
    return h("div", { class: "chain" }, nodes);
  }
  const round = vm.round;
  if (round === null) return null;
  const nodes = [];
  if (round.continues !== null) {
    // 上一轮的结局只在服务端给得出时才算数（第 262 批：等不等主控读交付轴，谱系关线后不再答 pending）。
    // 读不出的结局不补词：只写轮次，不替它说"主控还没处理"。
    const continued = ["accepted", "rejected", "superseded", "pending"].includes(round.continuesDecision)
      ? ` · ${t(lang, `sb.prev.${round.continuesDecision}`)}`
      : "";
    nodes.push(
      h("span", { class: "chain-node" },
        h("button", { type: "button", class: "link-btn", "data-fk": "prev-round", on: { click: () => actions.openWorker(round.continues) }, text: `${t(lang, "wk.round", { n: round.number - 1 })}${continued}` })),
      h("span", { class: "chain-ar", "aria-hidden": "true", text: "→" }),
    );
  }
  const current = vm.health.terminal
    ? `${t(lang, "wk.round", { n: round.number })} · ${statusWords(vm, lang)}`
    : `${t(lang, "wk.round", { n: round.number })} · ${t(lang, "wk.stage.active")}`;
  nodes.push(h("span", { class: "chain-node chain-cur", text: current }));
  return h("div", { class: "chain" }, nodes);
}

/** The review seat's facts line (本席 … · 已到 N / M 席 · 被审的运行). */
function consultLine(consult, lang, actions) {
  const state = consult.seatState === null ? t(lang, "at.runState.unknown") : t(lang, `at.runState.${["running", "pending", "submitted", "completed", "failed", "aborted", "timed_out"].includes(consult.seatState) ? consult.seatState : "unknown"}`);
  return h(
    "p",
    { class: "sb-consult" },
    h("span", { text: t(lang, "sb.review.thisSeat", { state }) }),
    consult.replied === null ? null : h("span", { text: ` · ${t(lang, consult.replied ? "sb.review.replied" : "sb.review.noReply")}` }),
    h("span", { text: ` · ${t(lang, "ov.seats", { in: consult.seatsIn, total: consult.seatsTotal })}` }),
    h("span", { class: consult.complete ? "muted" : "tone-warn", text: ` · ${t(lang, consult.complete ? "sb.review.complete" : "sb.review.incomplete")}` }),
    consult.reviewedRunId === null
      ? null
      : [
        h("span", { text: " · " }),
        h("button", { type: "button", class: "link-btn", "data-fk": "reviewed-run", on: { click: () => actions.openWorker(consult.reviewedRunId) }, text: t(lang, "sb.openReviewed") }),
      ],
  );
}

/**
 * One reviewer of the review this run sits in, a button each, the one on screen pressed: a click opens THAT
 * reviewer's detail (through the fragment, like every other way to a run). A reviewer with no run to open is text.
 * `q1Declared` is the review's own fact: whether a Q1 verdict was asked for at all (batch 240).
 */
function seatSwitchNode(vm, lang, actions, brands) {
  const d = vm.deliverable;
  if (d.kind !== "consult" || d.seats.length === 0) return null;
  return h(
    "div",
    { class: "seatsw" },
    h("span", { text: t(lang, "sb.seatsw") }),
    d.seats.map((seat) => {
      const seatFacts = { replied: seat.replied, runState: seat.runState, q1Declared: d.q1Declared };
      const words = h("span", { text: ` · ${seatWordOf(seat.q1, lang, seatFacts)}` });
      const name = seat.lane === null || seat.lane === undefined || seat.lane === ""
        ? h("span", { text: "—" })
        : laneNameNode(seat.lane, brands);
      if (seat.runId === null) return h("span", { class: `seatsw-off ${seatToneOf(seat.q1, seatFacts)}` }, name, words);
      return h("button", { type: "button", class: seatToneOf(seat.q1, seatFacts), "aria-pressed": seat.current ? "true" : "false", "data-fk": `seatsw:${seat.runId}`, on: { click: () => actions.openWorker(seat.runId) } }, name, words);
    }),
  );
}

function topPanelNodes(vm, lang, actions, arrived, brands) {
  const health = vm.health;
  const tps = formatTps(vm.tokensPerSec);
  const tpsNote = tps === null ? null : formatTpsNote(lang, tps, vm.tokensPerSecWindow, vm.tokensPerSecBasis);
  return [
    seatSwitchNode(vm, lang, actions, brands),
    h(
      "div",
      { class: "panel" },
      h("div", { class: "stat" },
        h("span", { class: `sym ${SYM_CLASS[vm.status.tone] ?? "sym-unknown"}`, role: "img", "aria-label": t(lang, vm.status.mark) }),
        h("span", { text: statusWords(vm, lang) }),
        h("span", { class: "stat-right" },
          tps !== null ? h("span", { class: "stat-tps", title: tpsNote, "aria-label": tpsNote, text: tps })
            : vm.tpsPending === true ? h("span", { class: "stat-tps", title: t(lang, "tps.pending"), "aria-label": t(lang, "tps.pending"), text: "TPS —" }) : null,
          h("span", { class: "stat-dial" }, panelDial(vm, lang)))),
      h("p", { class: "panel-sub" },
        vm.lane === null || vm.lane === undefined || vm.lane === ""
          ? h("span", { text: "—" })
          : laneNameNode(vm.lane, brands),
        // 最近动静（第 240e 批）：只有服务端给出事件时刻时才写；读不到就只留车道与项目，不拿"现在"兜底。
        ` · ${health.progressAgoMs === null
          ? vm.projectName ?? "—"
          : t(lang, "say.subAfterLane", { name: vm.projectName ?? "—", ago: formatAgo(lang, health.progressAgoMs) })}`),
      trackArrived(vm.track, arrived, lang),
      vm.consult === null ? null : consultLine(vm.consult, lang, actions),
      roundChain(vm, lang, actions),
      vm.notes.stageUnknown ? h("p", { class: "sb-note", role: "status", text: t(lang, "sb.stageUnknown") }) : null,
      vm.notes.startingAgeMs !== null
        ? h("p", { class: `sb-note${vm.notes.startingSlow ? " tone-warn" : ""}`, role: "status", text: t(lang, "sb.startingFor", { d: formatDurationClock(lang, vm.notes.startingAgeMs) }) })
        : null,
      vm.problem !== null ? h("p", { class: "sb-note tone-warn", role: "status", text: t(lang, `sb.delivery.problem.${vm.problem}`) }) : null,
      health.failure === null ? null : failureNode(health.failure, lang),
      vm.note === null ? null : h("p", { class: "sb-note", role: "status", text: t(lang, `sb.note.${vm.note}`) }),
      vm.stale ? h("p", { class: "sb-note tone-warn", role: "status", text: t(lang, "sb.stale") }) : null,
    ),
  ];
}

// ===== header (‹ 返回 + title) =====

function copyWorkerFallback(vm, lang, copy) {
  if (copy !== "fail") return null;
  const quote = askQuote(vm.ask ?? { kind: null, name: vm.title, ref: vm.ref ?? vm.runId }, lang);
  return h(
    "div",
    { class: "copy-fail sb-copy-fail", role: "status" },
    h("span", { text: t(lang, "at.copyFailed") }),
    h("code", { class: "ref copy-ref mono", "data-ref": `worker:${vm.runId}`, text: quote }),
  );
}

function headNodes(vm, lang, actions, copy = null) {
  const copied = copy === "ok";
  const tip = t(lang, "sb.copyLead");
  const ariaLabel = t(lang, copied ? "at.copied" : "sb.copyLead");
  return [
    h(
      "div",
      { class: "dhead" },
      h("button", { type: "button", class: "back", "data-fk": "sb-back", on: { click: () => actions.closeRun() }, text: `‹ ${t(lang, "sb.back")}` }),
      h("span", { class: "dhead-ttl", title: vm.title }, h("span", { text: vm.title }), vm.subtitle === null ? null : h("span", { class: "sb-subtitle", text: vm.subtitle })),
      h(
        "button",
        {
          type: "button",
          class: copied ? "btn sb-copy-lead copy-lead-btn copied" : "btn sb-copy-lead copy-lead-btn",
          "aria-label": ariaLabel,
          "data-fk": "sb-copy-lead",
          on: { click: () => actions.copyWorkerRef(vm) },
        },
        h("span", { class: "copy-ico", "aria-hidden": "true" }),
        h("span", { class: "copy-tip", "aria-hidden": "true", text: tip }),
      ),
    ),
    copyWorkerFallback(vm, lang, copy),
  ];
}

function messageNodes(vm, lang, actions) {
  let key = "sb.error";
  if (vm.message === "loading") key = "sb.loading";
  else if (vm.message === "notFound" || vm.message === "unavailable") key = `sb.${vm.message}`;
  else if (vm.problem === "unauthorized") key = "state.unauthorized";
  return [
    h(
      "div",
      { class: "dhead" },
      h("button", { type: "button", class: "back", "data-fk": "sb-back", on: { click: () => actions.closeRun() }, text: `‹ ${t(lang, "sb.back")}` }),
      h("span", { class: "dhead-ttl mono", text: vm.runId }),
    ),
    vm.note === null ? null : h("p", { class: "sb-note", role: "status", text: t(lang, `sb.note.${vm.note}`) }),
    vm.message === "loading" ? skeletonNodes() : null,
    h("div", { class: "sb-body" }, h("p", { class: "message", role: "status", text: t(lang, key) })),
  ];
}

const sourceWord = (source, lang) => t(lang, source === "system_observed" || source === "worker_reported" ? `sb.d.source.${source}` : "sb.d.source.unknown");

function sectionHead(label, ...extra) {
  return h("h3", { class: "sb-h" }, h("span", { text: label }), extra);
}

function fileRow(file, lang) {
  const stats = file.binary
    ? t(lang, "sb.d.binary")
    : file.added === null || file.deleted === null ? t(lang, "sb.d.noStats") : `+${file.added} −${file.deleted}`;
  return h("li", { class: "file-row" }, h("span", { class: "file-path mono", text: file.path }), h("span", { class: "file-stats mono", text: stats }));
}

function filesNode(files, lang, sui, actions) {
  if (files === null) return null;
  const total = tn(lang, "sb.d.files", files.total);
  const sums = files.added === null ? null : `+${files.added} −${files.deleted}`;
  const open = !files.collapsed || sui.filesOpen === true;
  const list = open ? h("ul", { class: "files" }, files.items.map((file) => fileRow(file, lang))) : null;
  const cut = files.truncated ? h("p", { class: "muted", text: t(lang, "sb.d.filesTruncated", { n: files.items.length, total: files.total }) }) : null;
  if (!files.collapsed) {
    return h("div", { class: "sb-files" }, h("p", { class: "sb-line" }, h("span", { text: total }), sums === null ? null : h("span", { class: "mono", text: ` · ${sums}` })), list, cut);
  }
  return h(
    "div",
    { class: "sb-files" },
    h(
      "button",
      { type: "button", class: "disclosure", "aria-expanded": open ? "true" : "false", "data-fk": "files", on: { click: () => actions.toggleFiles() } },
      chevron(open),
      h("span", { text: total }),
      sums === null ? null : h("span", { class: "mono", text: sums }),
    ),
    list,
    open ? cut : null,
  );
}

function commandRow(command, lang) {
  let result = t(lang, "sb.d.noResult");
  if (command.ran) {
    result = command.timedOut ? t(lang, "sb.d.timedOut") : command.exitCode === null ? t(lang, "sb.d.noResult") : t(lang, "sb.d.exit", { n: command.exitCode });
    if (command.durationMs !== null) result += ` · ${formatDurationClock(lang, command.durationMs)}`;
  }
  return h("li", { class: "cmd-row" }, h("span", { class: "mono cmd", text: command.command ?? "" }), h("span", { class: "mono cmd-result", text: result }));
}

function verificationNode(verification, lang) {
  if (verification === null) return null;
  const status = verification.status === null ? t(lang, "sb.d.vstatus.none") : t(lang, `sb.d.vstatus.${verification.status}`);
  const tone = verification.status === "failed" || verification.status === "unavailable" ? "tone-warn" : "";
  return h(
    "div",
    { class: "sb-verify" },
    sectionHead(t(lang, "sb.d.verification")),
    h(
      "p",
      { class: "sb-line" },
      h("strong", { class: tone, text: status }),
      verification.boundCommit === null ? null : h("span", { class: "mono", text: ` · ${verification.boundCommit}` }),
    ),
    // Whose word it is, bound to which commit.
    h("p", { class: "muted", text: sourceWord(verification.source, lang) }),
    verification.unavailableReason === null ? null : h("p", { class: "sb-line", text: verification.unavailableReason }),
    verification.failure === null
      ? null
      : h("p", { class: "sb-line tone-warn" }, h("span", { text: `${t(lang, "sb.d.failure")}: ` }), h("span", { class: "mono", text: [verification.failure.code, verification.failure.phase, verification.failure.commandIndex === null ? null : String(verification.failure.commandIndex + 1)].filter((part) => part !== null).join(" · ") })),
    verification.setupCommands.length > 0 ? [h("p", { class: "muted", text: t(lang, "sb.d.setup") }), h("ul", { class: "cmds" }, verification.setupCommands.map((command) => commandRow(command, lang)))] : null,
    verification.commands.length > 0 ? [h("p", { class: "muted", text: t(lang, "sb.d.commands") }), h("ul", { class: "cmds" }, verification.commands.map((command) => commandRow(command, lang)))] : null,
  );
}

/**
 * One reviewer of a review list (Owner 240; its columns aligned in batch 354): the arrow column, then three cells of
 * the grid the LIST owns — the name, the verdict word, the run's own state and whether it answered — so a long name
 * never pushes its verdict aside and every row's state starts at the same line. A list too narrow for the four
 * columns puts the state on a second line under the name (CSS). Every row starts with the same small column; the
 * reviewer on screen has an arrow in it, and a reviewer with a run to open is a button around its cells.
 */
function seatRow(seat, scope, q1Declared, lang, actions, brands) {
  const seatFacts = { replied: seat.replied, runState: seat.runState, q1Declared };
  const verdict = seatWordOf(seat.q1, lang, seatFacts);
  const tone = seatToneOf(seat.q1, seatFacts);
  const state = t(lang, `at.runState.${["running", "pending", "submitted", "completed", "failed", "aborted", "timed_out"].includes(seat.runState) ? seat.runState : "unknown"}`);
  const cells = [
    laneNameNode(seat.lane, brands, "seat-lane"),
    h("span", { class: `seat-q1 ${tone === "seat-unfinished" || seat.q1 === "FIX_FIRST" ? "tone-bad" : ""}`.trim(), text: verdict }),
    h("span", { class: "seat-state muted", text: seat.replied === null ? state : `${state} · ${t(lang, seat.replied ? "sb.review.replied" : "sb.review.noReply")}` }),
  ];
  const word = t(lang, "sb.d.thisSeat");
  const mark = seat.current
    ? h("span", { class: "seat-mark", title: word }, chevron(false), h("span", { class: "sr-only", text: word }))
    : h("span", { class: "seat-mark" });
  if (seat.runId === null || seat.current) return h("li", { class: "seat-row" }, mark, cells);
  return h("li", { class: "seat-row" }, mark, h("button", { type: "button", class: "seat-btn", "data-fk": `seat:${scope}:${seat.runId}`, on: { click: () => actions.openWorker(seat.runId) } }, cells));
}

/**
 * The notes under a review's heading: "the reviewers did not give a verdict" only when the review DECLARED Q1 and
 * not one reviewer gave one (batch 240 — a review that asked for no verdict is not a failing review); then the
 * disagreement and the fix-first notes the declared verdicts carry.
 */
function verdictNotes(group, lang) {
  if (!group.q1Declared) return [];
  if (group.seats.every((seat) => seat.q1 === null)) return [h("span", { class: "muted", text: t(lang, "sb.d.noVerdicts") })];
  const notes = [];
  if (group.verdictsDiffer === true) notes.push(h("span", { class: "tag tag-warn", text: t(lang, "sb.d.split") }));
  if (group.anyFixFirst === true) notes.push(h("span", { class: "tag tag-bad", text: t(lang, "sb.d.fixFirst") }));
  return notes;
}

function reviewsNode(reviews, lang, actions, brands) {
  if (reviews.length === 0) return null;
  return h(
    "div",
    { class: "sb-reviews" },
    reviews.map((review, index) => {
      const notes = verdictNotes(review, lang);
      const early = review.afterCurrentDelivery === false ? h("span", { class: "tag", text: t(lang, "sb.d.review.early") }) : null;
      return h(
        "div",
        { class: "sb-review" },
        sectionHead(t(lang, "sb.d.reviews"), review.consultId === null ? null : h("span", { class: "mono", text: ` ${review.consultId}` })),
        notes.length === 0 && early === null ? null : h("p", { class: "sb-line seats-notes" }, notes, early),
        h("ul", { class: "seats" }, review.seats.map((seat) => seatRow(seat, `r${index}`, review.q1Declared, lang, actions, brands))),
        review.rowsTruncated ? h("p", { class: "muted", text: t(lang, "sb.d.seatsCut") }) : null,
      );
    }),
  );
}

function decisionNode(decision, lang, actions) {
  if (decision === null || decision.result === null) return null;
  const text = t(lang, `sb.d.decision.${decision.result}`);
  return h(
    "p",
    { class: `sb-line sb-decision ${decision.result === "awaiting" ? "tone-warn" : ""}`.trim() },
    silentSquare(decision.result === "awaiting" ? "warn" : decision.result === "rejected" ? "bad" : decision.result === "superseded" ? "idle" : "ok"),
    h("strong", { text }),
    decision.awaitingForMs === null ? null : h("span", { class: "mono", text: ` · ${formatDurationClock(lang, decision.awaitingForMs)}` }),
    decision.supersededBy === null ? null : [h("span", { text: " " }), h("button", { type: "button", class: "link-btn", "data-fk": "superseded-by", on: { click: () => actions.openWorker(decision.supersededBy) }, text: t(lang, "sb.openNewer") })],
  );
}

function imageNode(image, spec, views, sui, lang, actions) {
  const view = views[spec.id];
  const open = sui.imageOpen === spec.id;
  let body;
  if (view === undefined || view.state === "loading") body = h("span", { class: "muted", text: t(lang, "sb.d.imageLoading") });
  else if (view.state === "failed" || view.url === null) body = h("span", { class: "tone-warn", text: t(lang, "sb.d.imageFailed") });
  else {
    body = h(
      "button",
      { type: "button", class: open ? "thumb-btn thumb-open" : "thumb-btn", "aria-pressed": open ? "true" : "false", "aria-label": t(lang, open ? "sb.d.imageSmaller" : "sb.d.imageBigger"), "data-fk": `thumb:${spec.index}`, on: { click: () => actions.toggleImage(spec.id) } },
      h("img", { class: "thumb", src: view.url, alt: image.path }),
    );
  }
  return h("li", { class: "image-row" }, body, h("span", { class: "file-path mono", text: image.path }));
}

function imagesNode(d, wanted, views, sui, lang, actions) {
  const byIndex = new Map(wanted.map((spec) => [spec.fileIndex, spec]));
  const rows = d.images.filter((image) => image.index !== null && byIndex.has(image.index)).map((image) => imageNode(image, { ...byIndex.get(image.index), index: image.index }, views, sui, lang, actions));
  return h(
    "div",
    { class: "sb-images" },
    sectionHead(t(lang, "sb.d.images")),
    rows.length > 0 ? h("ul", { class: "images" }, rows) : h("p", { class: "muted", text: t(lang, "sb.d.noImages") }),
  );
}

function mediaOutputRow(item, lang) {
  const kindWord = item.kind === "video" || item.kind === "audio" || item.kind === "image"
    ? t(lang, `sb.d.mediaKind.${item.kind}`)
    : null;
  const typeText = [kindWord, item.mime].filter((v) => typeof v === "string" && v.length > 0).join(" · ");
  const meta = [typeText, formatBytes(item.bytes)].filter((v) => v.length > 0).join(" · ");
  return h(
    "li",
    { class: "file-row media-output-row" },
    h("span", { class: "file-path mono", text: item.name }),
    h("span", { class: "file-stats mono", text: meta }),
  );
}

function mediaOutputsNode(d, lang) {
  return h(
    "div",
    { class: "sb-media-outputs" },
    sectionHead(t(lang, "sb.d.mediaOutputs")),
    h("ul", { class: "files" }, d.media.map((item) => mediaOutputRow(item, lang))),
  );
}

function deliverableNodes(vm, lang, sui, wanted, views, actions, brands) {
  const d = vm.deliverable;
  if (d.kind === "none") return [h("p", { class: "empty", text: t(lang, "sb.d.none") })];
  if (d.kind === "research") {
    return [
      sectionHead(t(lang, "sb.d.answer")),
      h("p", { class: "muted", text: sourceWord(d.answer.source, lang) }),
      renderMarkdown(d.answer.text, h),
      d.answer.truncated ? h("p", { class: "muted", text: t(lang, "sb.d.answerCut", { n: d.answer.keptChars, total: d.answer.totalChars }) }) : null,
    ];
  }
  if (d.kind === "consult") {
    const notes = verdictNotes(d, lang);
    return [
      sectionHead(t(lang, "sb.d.consult"), d.consultId === null ? null : h("span", { class: "mono", text: ` ${d.consultId}` })),
      // A review that asked for no verdict says nothing here: "运行自述" was unclear, and the seat rows below
      // already carry their own run facts (Owner 240).
      notes.length === 0 && d.reviewedRunId === null ? null : h(
        "p",
        { class: "sb-line seats-notes" },
        notes,
        d.reviewedRunId === null
          ? null
          : h("button", { type: "button", class: "link-btn", "data-fk": "reviewed", on: { click: () => actions.openWorker(d.reviewedRunId) }, text: t(lang, "sb.openReviewed") }),
      ),
      h("ul", { class: "seats" }, d.seats.map((seat) => seatRow(seat, "c", d.q1Declared, lang, actions, brands))),
      d.rowsTruncated ? h("p", { class: "muted", text: t(lang, "sb.d.seatsCut") }) : null,
    ];
  }
  // code | image: a git delivery, bound to its commit — Commit, then Verification, then the Lead's decision
  // (and the review beside it), as in the design. An unavailable delivery always says why; with no commit at
  // all (the facts contradict each other) that is ALL there is: it is not "no deliverable".
  const reason = t(lang, `sb.d.unavailable.${["delivery_facts_conflict", "repository_unknown", "git_read_failed"].includes(d.reason) ? d.reason : "other"}`);
  const hasMedia = d.kind === "image" && Array.isArray(d.media) && d.media.length > 0;
  const showImages = d.kind === "image"
    && (d.state === "bound" || (d.state === "unavailable" && d.images.some((image) => image.output !== undefined)))
    && (d.images.length > 0 || !hasMedia);
  return [
    d.state === "unavailable" ? h("p", { class: "sb-line tone-warn" }, t(lang, d.commit === null ? "sb.d.unavailableNoFacts" : "sb.d.unavailableNote")) : null,
    d.state === "unavailable" ? h("p", { class: "sb-line tone-warn" }, reason) : null,
    d.commit === null ? null : sectionHead(t(lang, "sb.d.commit"), d.commit.short === null ? null : h("span", { class: "mono sb-hash", text: ` ${d.commit.short}` })),
    d.commit === null ? null : h("p", { class: "muted", text: sourceWord(d.commit.source, lang) }),
    filesNode(d.files, lang, sui, actions),
    showImages ? imagesNode(d, wanted, views, sui, lang, actions) : null,
    hasMedia ? mediaOutputsNode(d, lang) : null,
    verificationNode(d.verification, lang),
    decisionNode(d.decision, lang, actions),
    reviewsNode(d.reviews, lang, actions, brands),
  ];
}

// ===== the panel =====

const BRIEF_SOURCE_WORDS = new Set(["original", "continuation", "stop_then_continue", "correction"]);

/** Pending / claimed: the worker has not got it yet. Failed / rejected: it never got it. */
const correctionNotYet = (status) => status === "pending" || status === "claimed";
const correctionNever = (status) => status === "delivery_failed" || status === "rejected";
/** The status grouping the view speaks in: delivered | pending | failed (an unknown state invents nothing). */
const correctionGroup = (status) => (correctionNotYet(status) ? "pending" : correctionNever(status) ? "failed" : status === "delivered" ? "delivered" : null);

function briefSourceWord(entry, lang) {
  if (entry.source === "correction") {
    if (correctionNotYet(entry.status)) return t(lang, "sb.brief.source.correctionPending");
    if (correctionNever(entry.status)) return t(lang, "sb.brief.source.correctionFailed");
    return t(lang, "sb.brief.source.correction");
  }
  return t(lang, `sb.brief.source.${BRIEF_SOURCE_WORDS.has(entry.source) ? entry.source : "unknown"}`);
}

/** The one-word delivery state a lone correction shows (it has no title strip to carry it). */
function briefDeliveryNode(entry, lang) {
  if (entry.source !== "correction") return null;
  const group = correctionGroup(entry.status);
  if (group === null) return null;
  const word = { delivered: "sb.brief.delivery.delivered", pending: "sb.brief.delivery.pending", failed: "sb.brief.delivery.failed" }[group];
  return h(
    "p",
    { class: `brief-entry-status${group === "failed" ? " tone-bad" : ""}` },
    h("span", { text: t(lang, "sb.brief.source.correction") }),
    h("span", { text: ` · ${t(lang, word)}` }),
  );
}

/** "第 2 轮 · 续修 · 12-07 09:01" — the same title for every entry of a multi-entry brief. */
function briefEntryTitle(entry, refMs, lang) {
  const round = t(lang, entry.complete ? "sb.round" : "sb.roundAtLeast", { n: entry.round });
  // The whole lineage is listed; the round the panel is open on says so (Owner 240b).
  return `${round} · ${briefSourceWord(entry, lang)} · ${formatWhen(entry.atMs, refMs)}${entry.current ? ` · ${t(lang, "sb.brief.current")}` : ""}`;
}

/** The bad colour rides on the title only when the correction was never delivered. */
const briefTitleClass = (entry) => (entry.source === "correction" && correctionNever(entry.status) ? "brief-entry-ttl tone-bad" : "brief-entry-ttl");

/** The correction id is data: a label from the table plus the id as its own text node, never a placeholder. */
const correctionIdNode = (entry, lang) => (entry.correctionId === null
  ? null
  : h("p", { class: "brief-entry-meta" }, h("span", { text: t(lang, "sb.brief.correctionIdLabel") }), h("span", { class: "mono", text: ` ${entry.correctionId}` })));

/** One prompt: its Markdown body, or the truthful "the text was not stored" for a bodyless correction. */
function briefEntryBody(entry, lang) {
  if (!entry.present) return [correctionIdNode(entry, lang), h("p", { class: "muted", text: t(lang, "sb.brief.noBody") })];
  return [
    renderMarkdown(entry.text, h),
    correctionIdNode(entry, lang),
    entry.truncated ? h("p", { class: "muted", text: t(lang, "sb.brief.cut", { n: entry.keptChars, total: entry.totalChars }) }) : null,
  ];
}

/** The entries left out by the server's caps (the oldest), said in words — never a silent cut. */
function briefCutNodes(brief, lang) {
  return [
    brief.omitted > 0 ? h("p", { class: "muted brief-omitted", text: t(lang, "sb.brief.omitted", { n: brief.omitted, total: brief.total }) }) : null,
    brief.complete === false ? h("p", { class: "muted brief-incomplete", text: t(lang, "sb.brief.incomplete") }) : null,
  ];
}

/**
 * The Brief tab: the task's whole lineage, oldest first.
 *   - one entry: drawn exactly as the old brief was (Markdown directly, no title strip);
 *   - several: one header per entry — "第 N 轮 · 原任务书 / 续修 / 先停再续 / 纠偏 · 时间" — latest
 *     expanded, the earlier ones folded; a header click opens or folds its own body.
 */
function briefNodes(vm, lang, sui, actions) {
  const brief = vm.brief;
  if (!brief.present) return [h("p", { class: "empty", text: t(lang, "sb.brief.missing") })];
  const entries = brief.entries;
  if (entries.length === 1) return [...briefCutNodes(brief, lang), briefDeliveryNode(entries[0], lang), ...briefEntryBody(entries[0], lang)];
  const opens = sui.briefOpen ?? {};
  const latest = entries[entries.length - 1].key;
  return [
    ...briefCutNodes(brief, lang),
    ...entries.map((entry) => {
      const open = typeof opens[entry.key] === "boolean" ? opens[entry.key] : entry.key === latest;
      return h(
        "section",
        { class: "brief-entry" },
        h(
          "button",
          { type: "button", class: "brief-entry-head", "aria-expanded": open ? "true" : "false", "data-fk": `brief:${entry.key}`, on: { click: () => actions.toggleBrief(entry.key, !open) } },
          chevron(open),
          h("span", { class: briefTitleClass(entry), text: briefEntryTitle(entry, vm.refMs, lang) }),
        ),
        open ? h("div", { class: "brief-entry-body" }, briefEntryBody(entry, lang)) : null,
      );
    }),
  ];
}

// The footer is gone (235b acceptance): the machine reference is not shown and copying has ONE
// entry, the head's Copy for the Lead (its copied text still carries the reference).

// ===== the column's stable regions =====

/**
 * Five direct children of the aside, created once and updated separately afterwards: the head
 * (‹ 返回 + title), the top panel, the segmented control and the tab body. A quiet poll
 * may redraw the panel (its ages tick) without touching the Activity list, a selection or the
 * scroll position.
 */
function ensureFrame(root) {
  const current = frames.get(root);
  if (current !== undefined && root.children.length === 4 && root.children[0] === current.head) {
    current.created = false;
    return current;
  }
  const head = h("div", { class: "sb-head" });
  const top = h("div", { class: "sb-top" });
  const tabs = h("nav", { class: "sb-tabs" });
  const panel = h("div", { class: "sb-panel" });
  root.replaceChildren(head, top, tabs, panel);
  const next = { head, top, tabs, panel, created: true };
  frames.set(root, next);
  frameEpoch.set(root, (frameEpoch.get(root) ?? 0) + 1);
  return next;
}

/**
 * Where the Activity list begins, in the column's own scroll units — the one place 动 and 静 are judged from:
 *   pin  the scroll position at which the tab bar sits against the top of the column, just under the sticky head
 *        (the newest event is then right under it); 0 when the column cannot tell;
 *   row  how tall the newest event is, so that "the newest is still showing" is a position, not a guess.
 * Nothing is read from the sticky bars themselves (their offsets move while they stick): the panel above the
 * tab bar is not sticky, and the tab bar starts where it ends.
 */
export function followZone(root) {
  const frame = frames.get(root);
  if (frame === undefined) return { pin: 0, row: 0 };
  const known = (value) => Number.isFinite(value);
  const below = known(frame.top.offsetTop) && known(frame.top.offsetHeight) ? frame.top.offsetTop + frame.top.offsetHeight : null;
  const head = known(frame.head.offsetHeight) ? frame.head.offsetHeight : 0;
  const host = activityHosts.get(frame.panel);
  return { pin: below === null ? 0 : Math.max(0, below - head), row: host === undefined ? 0 : newestRowHeight(host) };
}

/**
 * A tab / Activity-filter click keeps the column where the Owner was:
 *   - the tab bar was already at the top of the column, or higher (scrollTop >= pin): after the draw
 *     the column sits exactly at the pinned place — the tab bar against the top, never the very top;
 *   - it was not scrolled that far: the scroll is not touched.
 * A direct assignment (guard G7: no scrollTo, no smooth motion); the same on narrow and wide columns.
 */
export function keepTabBarPlace(root, draw) {
  const before = root.scrollTop;
  const pin = followZone(root).pin;
  draw();
  // A direct assignment either way: at/after the pin the column lands on the pin; higher up it stays
  // exactly where the reader was (a redraw that would reset it is put back).
  root.scrollTop = pin > 0 && before >= pin ? pin : before;
}

/** The Activity tab's own stable host inside the panel; the Deliverable / Brief tabs replace the panel. */
function ensureActivityHost(panel) {
  const host = activityHosts.get(panel);
  if (host !== undefined && host.parentNode === panel) return host;
  const next = h("div", { class: "act-host" });
  panel.replaceChildren(next);
  activityHosts.set(panel, next);
  return next;
}

/** The segmented control: the three numbered sections in the Owner's order; the sliding block is positioned by [data-tab], CSS only. */
function segNode(tab, lang, actions) {
  return h(
    "nav",
    { class: "seg", "data-tab": tab, "aria-label": t(lang, "sb.tabs") },
    h("span", { class: "hl", "aria-hidden": "true" }),
    TABS.map((id, index) => h("button", {
      type: "button",
      class: "seg-btn",
      "aria-pressed": tab === id ? "true" : "false",
      "data-fk": `tab:${id}`,
      on: { click: () => actions.setTab(id) },
      // The two-digit number of the sections elsewhere on the board (01 / 02 / 03), then the section's name.
      text: `${String(index + 1).padStart(2, "0")} ${t(lang, `sb.tab.${id}`)}`,
    })),
  );
}

const headSignature = (vm, lang, copy = null) => JSON.stringify(["head", vm.runId, vm.note, vm.title, vm.subtitle, vm.ask, copy, lang]);
const topSignature = (vm, lang, brands) => JSON.stringify(["top", vm.runId, vm.note, vm.title, vm.type, vm.lane, vm.projectName, vm.elapsedMs, vm.tokensPerSec ?? null, vm.tokensPerSecBasis ?? null, vm.tokensPerSecWindow ?? null, vm.tpsPending === true, vm.health, vm.status, vm.track, vm.notes, vm.round, vm.rounds, vm.consult, vm.problem, vm.refMs, vm.stale, vm.deliverable.kind === "consult" ? vm.deliverable.seats : null, lang, brands]);
const tabsSignature = (tab, lang) => JSON.stringify(["tabs", tab, lang]);
const panelSignature = (vm, tab, lang, sui, wanted, views, brands) => (tab === "deliverable"
  ? JSON.stringify(["deliverable", vm.deliverable, sui.filesOpen, sui.imageOpen, wanted, views, lang, brands])
  : JSON.stringify(["brief", vm.brief, sui.briefOpen, lang]));

/**
 * Draw the detail into `root` (an <aside>): hidden and empty while no run is open. `sui` is
 * { tab, filesOpen, imageOpen, copy, eventCopy }; `wanted` the images the Deliverable needs
 * (detail.imagesWanted), `views` the image store's view (id -> { state, url }) and `activity` the
 * Activity tab's view model (activity.buildActivityView of the feed).
 *
 * Closing hides the column at once: it is a column now, not a drawer that slides back.
 */
export function renderSidebar(root, vm, lang, sui, wanted, views, actions, activity = null, brands = {}) {
  if (vm === null) {
    root.setAttribute("hidden", "");
    lastMarks.delete(root);
    return mount(root, "closed", () => []);
  }
  root.removeAttribute("hidden");
  root.setAttribute("aria-label", t(lang, "sb.label"));

  if (vm.kind !== "detail") {
    return mount(root, JSON.stringify(["message", vm, lang, frameEpoch.get(root) ?? 0]), () => messageNodes(vm, lang, actions));
  }

  const frame = ensureFrame(root);
  let changed = frame.created;
  const tab = activeTab(sui.tab, vm.defaultTab);

  const copy = sui.copy !== null && sui.copy !== undefined ? sui.copy : null;
  changed = mount(frame.head, headSignature(vm, lang, copy), () => headNodes(vm, lang, actions, copy)) || changed;

  const arrived = arrivedCells(root, vm);
  changed = mount(frame.top, topSignature(vm, lang, brands), () => topPanelNodes(vm, lang, actions, arrived, brands)) || changed;

  frame.tabs.setAttribute("aria-label", t(lang, "sb.tabs"));
  changed = mount(frame.tabs, tabsSignature(tab, lang), () => [segNode(tab, lang, actions)]) || changed;

  if (tab === "activity") {
    if (activity === null) {
      changed = mount(frame.panel, JSON.stringify(["activity-loading", lang]), () => [h("p", { class: "empty", text: t(lang, "sb.loading") })]) || changed;
    } else {
      changed = renderActivity(ensureActivityHost(frame.panel), activity, lang, sui, actions) || changed;
    }
    // The panel is owned by the Activity frame now; a later Deliverable / Brief mount must not trust an
    // older signature for this node (switching Brief -> Activity -> Brief must draw Brief again).
    invalidateRegion(frame.panel);
  } else {
    changed = mount(frame.panel, panelSignature(vm, tab, lang, sui, wanted, views, brands), () => (tab === "deliverable"
      ? deliverableNodes(vm, lang, sui, wanted, views, actions, brands)
      : briefNodes(vm, lang, sui, actions))) || changed;
  }

  return changed;
}
