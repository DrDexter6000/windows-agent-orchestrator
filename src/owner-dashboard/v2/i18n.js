// src/owner-dashboard/v2/i18n.js
//
// The v2 string table (English and Chinese) and the formatting that needs it.
// No DOM, no globals: importable from Node.
//
// Only interface text lives here. Project names, task titles, worker output,
// event codes, commit hashes, run numbers and the references copied for the Lead
// are data: they never pass through this table, so they read identically in both
// languages. Templates therefore carry no placeholder for any of them.
//
// Lookup: unknown language -> English; a key missing from the chosen language ->
// the English text; a key missing everywhere -> the key itself (a visible
// marker, never a crash). English decides the widths of the grid; Chinese sits
// left-aligned in the same grid (see styles.css).

import { tpsValueOf } from "./model.js";

export const LANGS = Object.freeze(["en", "zh"]);
export const DEFAULT_LANG = "en";
export const LANG_STORAGE_KEY = "wao_v2_lang";

// The visual theme, next to the language: the same closed set + resolve-from-storage pattern.
// Dark is the default and the fallback (an unreadable record never flips the page to light).
export const THEMES = Object.freeze(["dark", "light"]);
export const DEFAULT_THEME = "dark";
export const THEME_STORAGE_KEY = "wao_v2_theme";
export const isTheme = (value) => THEMES.includes(value);
export const resolveTheme = (value) => (isTheme(value) ? value : DEFAULT_THEME);

// A lane id is drawn as its brand's logo plus the id itself, upper case by CSS only (views.laneNameNode):
// the text on screen keeps the id's own characters, so copying, search and screen readers read the wire value.

const EN = {
  "nav.label": "Main navigation",
  "nav.now": "Lanes",
  "nav.map": "Projects",
  "nav.hist": "History",
  "top.brandSub": "Dashboard",
  "top.menu": "More",
  "top.alerts": "Alerts",
  "top.live": "Live",
  "top.polling": "Auto-refresh",
  "top.off": "Offline · last {time}",
  "top.offNoTime": "Offline",
  "top.lag": "Not updating since {time}",
  "top.lagNoTime": "Not updating",
  "menu.theme": "Theme",
  "top.access": "Access",
  "fresh.loading": "Loading…",
  "fresh.polling": "Refreshing every 5s",
  "fresh.stale": "Stale since {time}",
  "fresh.staleNoTime": "Stale",
  "fresh.live": "Live",
  "lang.label": "Language",


  "state.loading": "Loading…",
  "state.unavailable": "No data yet: the dashboard cannot read the run records.",
  "state.unauthorized": "The dashboard server did not answer this page. Reload it; if that keeps failing, run wao dashboard restart in a terminal on this computer.",
  "state.network": "Cannot reach the dashboard server.",
  "state.server": "The dashboard server returned an unusable answer.",

  "lock.title": "Dashboard locked",
  "lock.note": "LAN access needs the passcode shown in the terminal on this computer.",
  "lock.placeholder": "passcode",
  "lock.submit": "Unlock",
  "lock.submitting": "Checking…",
  "lock.error.passcode": "Wrong passcode; try again.",
  "lock.error.rateLimited": "Too many attempts; wait a moment and try again.",
  "lock.error.network": "Cannot reach the dashboard server; try again later.",
  "lock.error.server": "The dashboard server returned an unusable answer.",
  "lock.error.ticketExpired": "That scan has expired; enter the passcode.",
  "qr.title": "Access & Mobile QR",
  "qr.scan": "Scan with a phone to open the dashboard: one scan unlocks it, and the code carries a one-time ticket valid for 10 minutes.",
  "qr.nets": "Network",
  "qr.local": "Local URL",
  "qr.address": "LAN URL",
  "qr.lanQuickHint": "Copied link carries a 10-minute one-time sign-in ticket.",
  "qr.passcode": "Backup passcode",
  "qr.passHint": "Use if the quick link expires.",
  "qr.refresh": "Refresh the code",
  "qr.refreshing": "Fetching a new ticket…",
  "qr.loading": "Fetching a one-time ticket…",
  "qr.unavailable": "The connection facts cannot be read right now.",
  "qr.none": "No LAN address is available right now; the passcode still works.",
  "qr.close": "Close",
  "qr.trust": "Use this only on a network you trust.",
  "qr.badge.physical": "Local + LAN",
  "qr.badge.tunnel": "Local + Remote",
  "qr.badge.virtual": "Local + Virtual",
  "qr.badge.none": "Local only (no LAN)",
  "qr.badge.local": "Local only",
  "qr.kind.physical": "LAN",
  "qr.kind.tunnel": "Remote",
  "qr.kind.virtual": "Virtual",
  "qr.kindNote.physical": "Same Wi-Fi or local network",
  "qr.kindNote.tunnel": "Private encrypted tunnel (reachable remotely)",
  "qr.kindNote.virtual": "Local VM bridge only (not reachable from phones)",
  "qr.localOnly": "LAN sharing and the phone QR are turned off on this server.",
  "qr.localOnlyHint": "To turn them on, run this in a terminal on this computer:",
  "qr.copy": "Copy",
  "qr.copyQuick": "Copy quick link",
  "qr.copied": "Copied",
  "qr.copyFail": "Copy failed",
  "qr.copy.local": "Copy local address",
  "qr.copy.lan": "Copy LAN quick link",
  "qr.copy.passcode": "Copy backup passcode",
  "qr.copy.restart": "Copy command",

  "map.runs.one": "{n} run",
  "map.runs.other": "{n} runs",
  "map.none": "No runs listed in the default range.",
  "map.emptyProjects": "{n} more projects had no runs in this period",
  "ov.projects.one": "{n} project",
  "ov.projects.other": "{n} projects",
  "ov.running.one": "{n} worker running",
  "ov.running.other": "{n} workers running",
  "ov.starting": "{n} starting",
  "ov.truncated": "Only the most recent workers were returned; the rows below may be incomplete.",
  "ov.empty": "No projects yet.",
  "since.visit": "Since your last visit ({ago}): {counts}",
  "since.visitTruncated": "Since your last visit ({ago}; only the last 24h are counted): {counts}",
  "since.first": "No earlier visit on record · last 24h: {counts}",
  "count.finished": "{n} finished",
  "count.failed": "{n} failed",
  "count.stopped": "{n} stopped",
  "ov.alert.one": "{n} alert",
  "ov.alert.other": "{n} alerts",
  "ov.longest": "longest {d}",
  "ov.startingRow": "{n} starting",
  "ov.seats": "{in}/{total} answered",
  "ov.runningNoDetail": "{n} running",
  "ov.idle": "idle",
  "health.silent": "No activity",
  "health.process_only": "Process running, no new activity",
  "type.research": "Research",
  "type.code": "Coding",
  "type.test": "Testing",
  "type.plan_review": "Plan review",
  "type.delivery_review": "Delivery review",
  "type.image": "Image",
  "type.untyped": "Untyped",

  "filter.project": "Project: {name}",
  "filter.clear": "Clear filter",

  "dial.run": "running {d}",
  "dial.wait": "waiting {d}",
  "st.dispatch": "Dispatch",
  "st.work": "Work",
  "st.deliver": "Deliver",
  "st.verify": "Verify",
  "st.decide": "Lead's turn",
  "st.now.dispatch": "dispatching",
  "st.now.work": "working",
  "st.now.deliver": "delivering",
  "st.now.verify": "verifying",
  "st.now.decide": "waiting for the Lead",
  "st.dead.failed": "failed",
  "st.dead.stopped": "stopped",
  "track.label": "Stage: {state}",
  "seat.pass": "pass",
  "seat.notes": "pass · notes",
  "seat.fix": "fix first",
  "seat.wait": "no answer yet",
  "seat.unfinished": "Did not finish",
  // 240: a seat that ended with an answer — "answered" when the review declared no Q1, so an
  // absent Q1 is never called a failure; the declared-but-unfilled case says exactly that.
  "seat.answered": "Answered",
  "seat.answeredNoVerdict": "Answered, no verdict",
  "say.active": "active {ago}",
  "say.none": "no activity yet",
  "say.quiet": "no activity {d}",
  "say.wait": "{state} — waiting for the Lead to accept it or send it back",
  "say.quota": "The lane's quota ran out; waiting for the Lead to handle it",
  "say.split": "the reviewers disagree — waiting for the Lead",
  "say.sub": "{lane} · {name} · last active {ago}",
  "say.subAfterLane": "{name} · last active {ago}",
  "need.quote.consult_split": "Look into the split review of \"{name}\"",
  "need.quote.verification_failed": "Look into the failed verification of \"{name}\"",
  "need.quote.verification_unavailable": "Handle the delivery of \"{name}\"",
  "need.quote.verification_pending": "Look into the verification of \"{name}\": still no result",
  "need.quote.delivery_ambiguous": "Handle the delivery of \"{name}\"",
  "need.quote.awaiting_decision": "Handle the delivery of \"{name}\"",
  "need.quote.worker_question": "Answer the worker's question in \"{name}\"",
  "need.quote.quota_exhausted": "Look into \"{name}\": its quota is used up",
  "need.copyHint": "Copy for the Lead, the reference rides along",
  "card.started": "Started",
  "tps.pending": "No speed yet: some lanes (Claude, for one) report it only when a turn ends.",
  "row.more.one": "{n} more · Show",
  "row.more.other": "{n} more · Show",
  "row.less": "Show less",
  "sec.open": "Show more",
  // 240: "Just finished" hands everything older to History instead of expanding in place.
  "row.moreHist.one": "{n} more · History ›",
  "row.moreHist.other": "{n} more · History ›",
  "lane.throttled": "throttled · last seen {time}",
  "lane.quota": "quota used up · last seen {time}",

  // The lanes page: the subscription quota cells at the top of the page.
  "now.lanes": "Local lanes",
  "now.none": "No task is running here right now",
  "now.nonePostWork.one": "No worker is working; {n} more task is being verified or awaiting acceptance (see Projects)",
  "now.nonePostWork.other": "No worker is working; {n} more tasks are being verified or awaiting acceptance (see Projects)",
  "q.run.one": "{n} busy",
  "q.run.other": "{n} busy",
  "q.look.one": "{n} to check",
  "q.look.other": "{n} to check",
  "q.money": "Balance",
  "q.money.stop": "Stopped",
  "q.lag.hours": "{n}h ahead",
  "q.lag.days": "{n}d ahead",
  "q.lag.title": "Used faster than an even pace: about {n} over",
  "q.surplus": "Surplus",
  "q.surplus.title": "Used slower than an even pace: about {n} to spare",
  "q.surplus.regen": "Quota is nearly full: best use it soon",
  "q.span.hours": "{n}h",
  "q.span.days": "{n}d",
  "q.read.failed": "Quota unreadable",
  "q.read.never": "Not read yet",
  "q.read.ago": "Read {ago}",
  "q.refresh": "Refresh",
  "q.refreshing": "Reading…",
  "q.legend.hours5": "5-hour",
  "q.legend.week": "Weekly",
  "q.legend.month": "Monthly",
  "q.legend.time": "Time left",
  "q.reset.in": "resets in {t}",
  "q.reset.at": "resets {t}",
  "q.reset.date": "resets {d} {t}",
  "q.regen": "refills every hour",
  "q.notStarted": "timer not started",
  "wd.0": "Sun",
  "wd.1": "Mon",
  "wd.2": "Tue",
  "wd.3": "Wed",
  "wd.4": "Thu",
  "wd.5": "Fri",
  "wd.6": "Sat",

  "wk.search": "Search title, lane, run or commit",
  "wk.filters": "Filters",
  "wk.filter.project": "Project",
  "wk.filter.lane": "Lane",
  "wk.filter.type": "Type",
  "wk.filter.status": "Status",
  "wk.filter.health": "Health",
  "wk.chip.lane": "Lane: {name}",
  "wk.chip.type": "Type: {name}",
  "wk.chip.status": "Status: {name}",
  "wk.chip.health": "Health: {name}",
  "wk.clear": "Clear this filter",
  "wk.status.decide": "Waiting for the Lead",
  "wk.question.asked": "Asked the Lead",
  "wk.question.answered": "Question answered",
  "wk.status.starting": "Starting",
  "wk.status.expired": "Unresolved",
  "wk.status.running": "Running",
  "wk.status.completed": "Completed",
  "wk.status.failed": "Failed",
  "wk.status.stopped": "Stopped",
  "wk.status.unknown": "State unknown",
  "wk.status.reviewing": "In review",
  "health.progress": "progressing",
  "health.unknown": "unknown",
  "wk.running": "Working",
  "wk.finished": "Just finished",
  "wk.starting.one": "{n} starting",
  "wk.starting.other": "{n} starting",
  "wk.all": "All",
  "wk.matched": "{n} of {total} shown",
  "wk.empty.none": "Nothing running, waiting or finished in the last 24h.",
  "wk.empty.filtered": "No matches.",
  "wk.stage.active": "Running",
  "wk.stage.starting": "Starting",
  "wk.stage.stage_unknown": "Stage unknown",
  "wk.stage.other": "State unknown",
  "wk.lastProgress": "last progress {ago}",
  "wk.noProgress": "no progress yet",
  "wk.out.completed": "Done",
  "wk.out.failed": "Failed",
  "wk.out.stopped": "Stopped",
  "wk.verify.passed": "verify passed",
  "wk.verify.failed": "verify failed",
  "wk.verify.unavailable": "not verifiable",
  "wk.verify.pending": "verifying",
  "wk.decision.adopted": "accepted",
  "wk.decision.rejected": "rejected",
  "wk.decision.awaiting": "waiting for the Lead",
  "wk.delivery.notTaken": "not accepted yet",
  "wk.delivery.hidden": "delivery not visible",
  // 238: the delivery commit is already on the default branch, but nobody recorded the decision.
  "wk.delivery.landed": "Landed · not recorded",
  // 255: a later round took the delivery over / whether it did cannot be told; the verification waits
  // behind the machine test gate.
  "wk.delivery.superseded": "superseded by a later round",
  "wk.delivery.relationUnknown": "delivery relation unclear",
  "wk.delivery.verifyQueued": "verification queued",
  // 255r2: the verification/reverification result is still missing and there is no evidence it queues.
  "wk.delivery.verifyPending": "awaiting verification",
  "wk.handling": "Being handled",
  "wk.handling.newerRun": "Being handled: newer round",
  "wk.handling.mergedElsewhere": "Being handled: in {name}",
  "wk.seatFailed.one": "{n} reviewer didn't finish",
  "wk.seatNeeds.one": "{n} reviewer waiting for the Lead",
  "wk.seatNeeds.other": "{n} reviewers waiting for the Lead",
  "wk.seatFailed.other": "{n} reviewers didn't finish",
  "wk.seatUnfinished.one": "{n} reviewer didn't finish",
  "wk.seatUnfinished.other": "{n} reviewers didn't finish",
  "wk.problem.packaging_failed": "packaging failed",
  "wk.problem.isolation_failed": "isolation violation",
  "wk.round": "Round {n}",
  "wk.roundAtLeast": "Round ≥ {n}",
  "wk.filesDeclared.one": "declared {n} file",
  "wk.filesDeclared.other": "declared {n} files",

  "sb.label": "Worker detail",
  "sb.back": "Back",
  "sb.empty": "Pick a card on the left to see it here",
  "sb.copyLead": "Copy for the Lead",
  // 273: the whole unresolved list of one project, copied for the Lead (the map's rows and History's filter).
  "copy.open.one": "Project {name} has {n} unresolved failed task in WAO. Please look at it and report back in plain words: what it was doing, why it failed, whether it is still needed, and what you suggest. If it is no longer needed, close it with a written reason (wao runs lineage-close); leave it open while it is still running or waiting for a decision.",
  "copy.open.other": "Project {name} has {n} unresolved failed tasks in WAO. Please look at each one and report back in plain words: what it was doing, why it failed, whether it is still needed, and what you suggest. Close any that are no longer needed with a written reason (wao runs lineage-close); leave open whatever is still running or waiting for a decision.",
  "copy.titles": "The titles are only labels:",
  "copy.leadFor": "Copy for the Lead: {name}",
  "copy.tip": "Copy this list for the Lead",
  "copy.failed": "Copy failed. Select the full list below and press Ctrl+C.",
  "sb.close": "Close",
  "sb.loading": "Loading…",
  "sb.notFound": "This worker is not available: it is not in the run directory, or its record cannot be read.",
  "sb.unavailable": "No data yet: the dashboard cannot read the run records.",
  "sb.error": "The worker detail could not be read.",
  "sb.stale": "The last refresh failed; this is the data from before.",
  "sb.note.outOfRange": "Not in the default range: it finished more than 24 hours ago and has nothing waiting for the Lead.",
  "sb.note.filtered": "Hidden from the list by the current filters.",
  "sb.note.unlisted": "Not in the current list (the filters or the default range).",
  "sb.note.projectHidden": "Hidden by the project filter: this worker belongs to another project.",
  "sb.runningFor": "Running {d}",
  "sb.ranFor": "Ran {d}",
  "sb.lastProgress": "last progress {ago}",
  "sb.lastHeartbeat": "last signal {ago}",
  "sb.diag": "Diagnosis",
  "sb.iso.reason": "Violation",
  "sb.iso.destination": "Went to",
  "sb.iso.reported": "Reported path",
  "sb.iso.resolved": "Resolved path",
  "sb.iso.physicalLanding": "Physical landing",
  "sb.iso.escapedAt": "Escaped at",
  "sb.axis.run": "RUN",
  "sb.axis.delivery": "DELIVERY",
  "sb.axis.review": "REVIEW",
  "sb.step.starting": "Starting",
  "sb.step.running": "Running",
  "sb.step.completed": "Completed",
  "sb.step.failed": "Failed",
  "sb.step.stopped": "Stopped",
  "sb.step.timed_out": "Timed out",
  "sb.step.commit": "Commit",
  "sb.step.verify": "Verify",
  "sb.step.awaiting": "Waiting for the Lead",
  "sb.step.adopted": "Accepted",
  "sb.step.rejected": "Rejected",
  "sb.step.superseded": "A newer round exists",
  "sb.mark.done": "done",
  "sb.mark.current": "now",
  "sb.mark.future": "not yet",
  "sb.mark.unknown": "not observed",
  "sb.mark.bad": "problem",
  "sb.mark.ended": "ended",
  "sb.startingFor": "starting for {d}",
  "sb.stageUnknown": "stage unknown",
  "sb.round": "Round {n}",
  "sb.roundAtLeast": "Round ≥ {n}",
  "sb.prev.accepted": "accepted",
  "sb.prev.rejected": "rejected",
  "sb.prev.superseded": "a newer round exists",
  "sb.prev.pending": "Not handled by the Lead yet",
  "sb.delivery.problem.packaging_failed": "The delivery could not be packaged.",
  "sb.delivery.problem.isolation_failed": "The worker broke its isolation; nothing was delivered.",
  "sb.delivery.problem.ambiguous": "The delivery cannot be told apart from another candidate.",
  "sb.reverify": "re-verification",
  "sb.review.thisSeat": "This reviewer: {state}",
  "sb.review.replied": "replied",
  "sb.review.noReply": "no reply yet",
  "sb.review.complete": "all reviewers in",
  "sb.review.incomplete": "waiting for reviewers",
  "sb.tabs": "Worker detail sections",
  "sb.tab.activity": "Activity",
  "sb.tab.deliverable": "Deliverable",
  "sb.tab.brief": "Brief",
  "sb.a.filters": "Activity filter",
  "sb.a.filter.all": "All",
  "sb.a.filter.messages": "Messages",
  "sb.a.filter.commands": "Actions",
  "sb.a.filter.errors": "Errors",
  "sb.a.newEvents": "↑ {n} new events",
  "sb.a.newEventsPlus": "↑ {n}+ new events",
  "sb.a.newEventsHole": "some events in between were not loaded",
  "sb.a.replaced": "Transcript updated — click to view",
  "sb.a.ended": "Ended · {n} events",
  "sb.a.empty": "No events in this filter.",
  "sb.a.filtered": "{n} events hidden by this filter.",
  "sb.a.missing": "missing",
  "sb.a.unloadedPrefix": "Events ",
  "sb.a.unloaded": "not loaded",
  "sb.a.reload": "Reload",
  "sb.a.seqConflict": "event number reused",
  "sb.a.more": "more",
  "sb.a.openFull": "Open full",
  "sb.a.closeFull": "Close full text",
  "sb.a.lines.one": "{n} line",
  "sb.a.lines.other": "{n} lines",
  "sb.a.rtEvents.one": "{n} event",
  "sb.a.rtEvents.other": "{n} events",
  "sb.a.omitted": "… {n} lines omitted",
  "sb.a.omittedUnknown": "… some lines omitted",
  "sb.a.error": "Error",
  "sb.a.phase": "phase",
  "sb.a.writeUnknown": "line counts unknown",
  "sb.a.thinking": "Thinking",
  "sb.a.truncated": "Truncated",
  "sb.tps.span.recent": "last 5 min",
  "sb.tps.span.overall": "run average",
  "sb.tps.basis.decode": "decode",
  "sb.tps.basis.step": "per step",
  "sb.a.fullLoading": "Loading the full text…",
  "sb.a.fullFailed": "The full text could not be read.",
  "sb.a.page": "{n} / {total}",
  "sb.a.prev": "Previous",
  "sb.a.next": "Next",
  "sb.a.olderUnnumbered": "Older events have no event numbers, so they cannot be paged.",
  "sb.a.olderCapped": "Even older events are beyond the route's page limit.",
  "sb.a.loadOlder": "Load older events",
  "sb.a.rt.initialized": "initialized",
  "sb.a.rt.streaming": "Generating a reply",
  "sb.a.rt.provider_retry": "waiting on the provider",
  "sb.a.rt.process_active": "Process running",
  "sb.a.rt.files_changed": "files changed",
  "sb.a.rt.serve_active": "server active",
  "sb.a.rt.unknown": "Other activity",
  "sb.d.none": "No delivery seen yet",
  "sb.d.commit": "Commit",
  "sb.d.files.one": "{n} file",
  "sb.d.files.other": "{n} files",
  "sb.d.filesTruncated": "Showing the first {n} of {total} files.",
  "sb.d.binary": "binary",
  "sb.d.noStats": "—",
  "sb.d.verification": "Verification",
  "sb.d.source.system_observed": "checked by Agent Union",
  "sb.d.source.worker_reported": "Reported by the run",
  "sb.d.source.unknown": "Source not stated",
  "sb.d.vstatus.passed": "Passed",
  "sb.d.vstatus.failed": "Failed",
  "sb.d.vstatus.unavailable": "Unavailable",
  "sb.d.vstatus.pending": "Pending",
  "sb.d.vstatus.none": "No verification",
  "sb.d.commands": "Commands",
  "sb.d.setup": "Setup commands",
  "sb.d.exit": "exit {n}",
  "sb.d.timedOut": "timed out",
  "sb.d.noResult": "no result",
  "sb.d.failure": "Failure",
  "sb.d.unavailable.delivery_facts_conflict": "The delivery facts contradict each other, or the repository.",
  "sb.d.unavailable.repository_unknown": "The project repository is not known.",
  "sb.d.unavailable.git_read_failed": "Git could not be read, or the object is gone.",
  "sb.d.unavailable.other": "The delivery object cannot be read.",
  "sb.d.unavailableNote": "The delivery is unavailable; the details below come from the run record",
  "sb.d.unavailableNoFacts": "A delivery was recorded, but it cannot be shown.",
  "sb.d.decision.awaiting": "Waiting for the Lead",
  "sb.d.decision.adopted": "Accepted by the Lead",
  "sb.d.decision.rejected": "Rejected by the Lead",
  "sb.d.decision.superseded": "A newer round exists",
  "sb.d.reviews": "Delivery review",
  "sb.d.review.early": "reviewed an earlier candidate",
  "sb.d.split": "Reviewers disagree",
  "sb.d.fixFirst": "A reviewer suggests fixing it first",
  "sb.d.noVerdicts": "No review verdicts were given",
  "sb.d.seatsCut": "Some reviewers are not listed.",
  "sb.d.consult": "Reviewers",
  "sb.d.thisSeat": "this reviewer",
  "sb.d.answer": "Answer",
  "sb.d.answerCut": "Showing the first {n} of {total} characters.",
  "sb.d.images": "Images",
  "sb.d.imageLoading": "Loading image…",
  "sb.d.imageFailed": "The image could not be loaded.",
  "sb.d.imageBigger": "Show larger",
  "sb.d.imageSmaller": "Show smaller",
  "sb.d.noImages": "No image files in this delivery.",
  "sb.d.mediaOutputs": "Generated files",
  "sb.d.mediaKind.image": "Image",
  "sb.d.mediaKind.video": "Video",
  "sb.d.mediaKind.audio": "Audio",
  "sb.brief.missing": "The brief is missing from this run's record.",
  "sb.brief.cut": "Showing the first {n} of {total} characters.",
  "sb.brief.source.original": "Original brief",
  "sb.brief.source.continuation": "Continuation",
  "sb.brief.source.stop_then_continue": "Stop then continue",
  "sb.brief.source.correction": "Correction",
  "sb.brief.source.correctionPending": "Correction · not delivered yet",
  "sb.brief.source.correctionFailed": "Correction · not delivered",
  "sb.brief.source.unknown": "Prompt",
  "sb.brief.delivery.delivered": "Delivered",
  "sb.brief.delivery.pending": "Not delivered yet",
  "sb.brief.delivery.failed": "Not delivered",
  "sb.brief.correctionIdLabel": "Correction id:",
  "sb.brief.noBody": "This correction's text was not stored in the run record; nothing is guessed.",
  "sb.brief.omitted": "The oldest {n} of {total} prompts are not shown.",
  "sb.brief.incomplete": "Earlier rounds could not be read; the list may be incomplete.",
  "sb.brief.current": "this round",

  "at.legacy": "Older than 7 days ({n})",
  "at.d.project": "Project",
  "at.noSeq": "no event number",
  "at.runState.running": "running",
  "at.runState.pending": "starting",
  "at.runState.submitted": "starting",
  "at.runState.completed": "completed",
  "at.runState.failed": "failed",
  "at.runState.aborted": "stopped",
  "at.runState.timed_out": "timed out",
  "at.runState.unknown": "state unknown",
  "at.copy": "Copy",
  "at.copied": "Copied",
  "at.copyFailed": "Copy failed. The reference is selected: press Ctrl+C.",

  "kind.consult_split": "Reviewers disagree on the delivery",
  "kind.verification_failed": "Verification failed",
  "kind.verification_unavailable": "Verification unavailable",
  "kind.verification_pending": "Verification still pending",
  "kind.delivery_ambiguous": "Delivery unclear",
  "kind.awaiting_decision": "Waiting for the Lead",
  "kind.worker_question": "Worker has a question",
  "kind.quota_exhausted": "Quota used up",
  "kind.failed": "Failed",
  "kind.silent": "No activity",
  "kind.process_only": "Process running, no new activity",
  "kind.rate_limited": "Throttled",
  "kind.other": "Other",

  "dur.lt1m": "<1m",
  "dur.m": "{m}m",
  "dur.h": "{h}h",
  "dur.hm": "{h}h {m}m",
  "dur.d": "{d}d",
  "dur.dh": "{d}d {h}h",
  "ago.min": "{n}m ago",
  "ago.hour": "{n}h ago",
  "ago.day": "{n}d ago",
  "ago.now": "just now",
  // 236b
  "need.quote.failed": "Look into why \"{name}\" failed; if you won't pursue it, close its lineage",
  "need.quote.silent": "Look into \"{name}\": it has gone quiet",
  "need.quote.process_only": "Look into \"{name}\": the process is running, but there is no new activity",
  "need.quote.rate_limited": "Handle the throttling of \"{name}\"",
  "need.quote.look": "Look at \"{name}\"",
  "theme.toLight": "Switch to light",
  "theme.toDark": "Switch to dark",
  "dial.oldest": "longest wait {d}",
  "dial.dh": "{d}d {h}h",
  "now.wait": "Waiting for the Lead",
  // 238: a task the Lead is already on (a newer round, or the commit is in another branch).
  "now.handling": "Being handled",
  "card.copyDetail": "Copy for the Lead · Details",
  "card.review.one": "Review · {n} reviewer",
  "card.review.other": "Review · {n} reviewers",
  // 240f (Owner): a review-only card names its reviewers beside the hat that says which kind of review it is.
  "card.reviewers.one": "{n} reviewer",
  "card.reviewers.other": "{n} reviewers",
  "stt.split": "Reviewers disagree",
  "stt.delivered": "Delivered",
  "stt.verifying": "Verifying",
  "stt.failed": "Failed",
  // 243 — a failed run's reason in plain words (failureWords, below). The codes are members of
  // src/deliveryFailureCodes.js's PACKAGING_FAILURE_CODES (what the delivery axis projects); the categories are
  // src/diagnosis.js's DIAGNOSIS_CATEGORIES, their meanings taken from src/application/runSemanticsNotes.js.
  // Never the raw code: "unrecognized" is the fallback outside the closed set, and its raw value travels in the
  // element's title only.
  "wk.fail.emptyDiff": "No changes to deliver",
  "wk.fail.disallowedPath": "Changed files outside allowed paths",
  "wk.fail.preStagedChanges": "Changes staged before packaging",
  "wk.fail.deliveryPackagingFailed": "Delivery packaging failed",
  "wk.fail.providerAuth": "Model service login denied",
  "wk.fail.providerCapacity": "Model service rate-limited, out of quota or overloaded",
  "wk.fail.providerPolicy": "Model service refused the content",
  "wk.fail.configConflict": "Conflicting configuration",
  "wk.fail.timeout": "Timed out",
  "wk.fail.budget": "Over budget",
  "wk.fail.scorecardFail": "Scorecard check failed",
  "wk.fail.permissionDenied": "Permission refused",
  "wk.fail.evidencePassedBackendFailed": "Backend failed after evidence passed",
  "wk.fail.providerDisconnect": "Model service disconnected",
  "wk.fail.noEffect": "No result",
  "wk.fail.crash": "Backend crashed",
  "wk.fail.abortedManual": "Stopped by hand",
  "wk.fail.workdirEscape": "Isolation check failed",
  "wk.fail.workerQuestion": "Stopped to ask the Lead",
  "wk.fail.causeUnknown": "Cause unknown",
  "wk.fail.unrecognized": "Something went wrong",
  "say.anomaly": "{kind} — waiting for the Lead",
  "sb.seatsw": "Reviewers:",
  "sb.openReviewed": "Open the reviewed run",
  "sb.openNewer": "Open the newer round",
  // 236c
  "dd.type": "Type",
  "dd.status": "Status",
  "dd.project": "Project",
  "dd.lane": "Lane",
  "dd.all.type": "All types",
  "dd.all.status": "All statuses",
  "dd.all.project": "All projects",
  "dd.all.lane": "All lanes",
  // 237: the platform map
  "pz.asOf": "as of {time}",
  "pz.cap": "Right now · where each task is",
  "pz.day.dispatched": "Dispatched",
  "pz.day.planReview": "Plan reviews",
  "pz.day.planDone": "Work done",
  "pz.day.deliveryReview": "Work reviews",
  "pz.day.errors": "Errors",
  // The History usage card: its window, the token line, the three views and their words.
  "tk.menu": "Usage period",
  "tk.days.1": "Past 24h",
  "tk.days.7": "Past 7 days",
  "tk.days.30": "Past 30 days",
  "tk.title": "token usage",
  "tk.cached": "{p}% cached",
  "tk.row.cached": "{p}% cached",
  "tk.row.tip.fresh": "New {t}",
  "tk.row.tip.cached": "Cached {t}",
  "tk.row.tip.cachedUnknown": "Cached not reported",
  "tk.row.tip.hit": "Cache hit {p}%",
  "tk.row.tip.hitUnknown": "Cache hit —",
  "tk.row.tip.partial": "Hit rate counts only runs with cache data",
  "tk.none": "no records",
  "tk.by.lane": "By lane",
  "tk.by.proj": "By project",
  "tk.by.sub": "By subscription",
  "tk.by.tps": "TPS",
  "tk.tps.group.decode": "Decode: model token generation time only",
  "tk.tps.group.step": "Per step: each step's output ÷ step duration",
  "tk.tps.ttft": "TTFT {t}s",
  "tk.tps.empty": "No speed records available for this period.",
  "tk.legend.fresh": "New",
  "tk.legend.cached": "Cached",
  "tk.note.runs": "{n} of {runs} runs had no usage record and were left out.",
  "tk.note.sub": "Counted from each subscription's last weekly reset (past 7 days if none is usable); hidden lanes are excluded from the token subtotals, and other channels' tokens are not counted.",
  "tk.used": "quota {p}% used",
  "tk.sub.pastWeek": "past 7 days",
  "tk.moreLanes": "{n} others",
  "tk.moreProjects": "{n} others",
  "tk.unassigned": "Unassigned",
  "pz.moving.one": "{n} in motion",
  "pz.moving.other": "{n} in motion",
  "pz.wrong.one": "{n} went wrong",
  "pz.wrong.other": "{n} went wrong",
  // 270: one project's unresolved failures (the row's link to History).
  "pz.unresolved.one": "{n} unresolved",
  "pz.unresolved.other": "{n} unresolved",
  "pz.reviewers.one": "{n} reviewer",
  "pz.reviewers.other": "{n} reviewers",
  "pz.reviewing": "in review · {in}/{total}",
  "pz.fresh": "just dispatched",
  "pz.none": "Nothing is moving right now.",
  // 273: the one line over every project's unresolved failures ({n} projects, {m} failures).
  "pz.rests": "{m} unresolved in {n} projects",
  "pz.lg.run": "In progress",
  "pz.lg.wait": "Waiting for the Lead",
  "pz.lg.fresh": "Delivered, not taken yet",
  "pz.lg.quiet": "No activity",
  "pz.lg.bad": "Went wrong",
  "pz.lg.future": "Station not reached",
  "pz.delivered": "delivered · {ago}",
};

/**
 * THE one duration clock (Owner 237b, 240e): hours and minutes only, floored, the hour zero padded — "00:12",
 * "01:05", "23:59" — and the "N days H hours" words from a day on. Every duration on the board reads this
 * function: a run's elapsed time, a wait, the section's oldest wait. Nothing shows seconds, so no digit can
 * jump between them ("12 分 08 秒" reads "00:12", "1 小时 5 分" reads "01:05"); a duration under a minute keeps
 * the word form ("不到 1 分钟"). Unreadable → "".
 */
export function formatDurationClock(lang, ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  const clamped = Math.max(0, ms);
  if (clamped < 60_000) return t(lang, "dur.lt1m");
  if (clamped < 86_400_000) {
    const minutes = Math.floor(clamped / 60_000);
    const two = (n) => String(n).padStart(2, "0");
    return `${two(Math.floor(minutes / 60))}:${two(minutes % 60)}`;
  }
  const seconds = Math.floor(clamped / 1000);
  return t(lang, "dial.dh", { d: Math.floor(seconds / 86_400), h: Math.floor((seconds % 86_400) / 3_600) });
}

const ZH = {
  "nav.label": "主导航",
  "nav.now": "车道",
  "nav.map": "项目",
  "nav.hist": "历史",
  "top.brandSub": "看板",
  "top.menu": "更多",
  "top.alerts": "异常",
  "top.live": "实时",
  "top.polling": "自动刷新",
  "top.off": "已断开 · 最后 {time}",
  "top.offNoTime": "已断开",
  "top.lag": "数据未更新 · 自 {time} 起",
  "top.lagNoTime": "数据未更新",
  "menu.theme": "深浅色",
  "top.access": "连接",
  "fresh.loading": "载入中…",
  "fresh.polling": "每 5 秒刷新",
  "fresh.stale": "过期自 {time}",
  "fresh.staleNoTime": "数据过期",
  "fresh.live": "实时",
  "lang.label": "语言",


  "state.loading": "载入中…",
  "state.unavailable": "暂时没有数据：看板还读不到运行记录。",
  "state.unauthorized": "看板服务没有应答这个页面。刷新一次；还不行就在这台电脑的终端运行 wao dashboard restart。",
  "state.network": "连不上看板服务。",
  "state.server": "看板服务返回了无法使用的内容。",

  "lock.title": "看板已上锁",
  "lock.note": "局域网访问需要口令。请输入这台电脑终端里显示的口令。",
  "lock.placeholder": "口令",
  "lock.submit": "解锁",
  "lock.submitting": "核对中",
  "lock.error.passcode": "口令不对，请再试。",
  "lock.error.rateLimited": "尝试太频繁，请稍等再试。",
  "lock.error.network": "连不上看板服务，请稍后再试。",
  "lock.error.server": "看板服务返回了无法使用的内容。",
  "lock.error.ticketExpired": "这次扫码已过期，请输入口令。",
  "qr.title": "访问地址与扫码",
  "qr.scan": "手机扫码直达看板：扫一次自动解锁，码里是一次性票据，10 分钟内有效。",
  "qr.nets": "切换网络",
  "qr.local": "本机地址",
  "qr.address": "局域网地址",
  "qr.lanQuickHint": "复制时自动附带 10 分钟一次性免密票据，打开即进。",
  "qr.passcode": "备用口令",
  "qr.passHint": "免密链接过期或手输地址时使用。",
  "qr.refresh": "刷新二维码",
  "qr.refreshing": "正在取新票据…",
  "qr.loading": "正在取一次性票据…",
  "qr.unavailable": "暂时读不到局域网连接信息。",
  "qr.none": "暂无可用的局域网地址；口令仍然可用。",
  "qr.close": "关闭",
  "qr.trust": "请只在信任的网络里使用。",
  "qr.badge.physical": "本机 + 内网",
  "qr.badge.tunnel": "本机 + 外网",
  "qr.badge.virtual": "本机 + 虚拟",
  "qr.badge.none": "仅本机（无局域网）",
  "qr.badge.local": "仅本机",
  "qr.kind.physical": "内网",
  "qr.kind.tunnel": "外网",
  "qr.kind.virtual": "虚拟",
  "qr.kindNote.physical": "同一局域网直连",
  "qr.kindNote.tunnel": "私人加密隧道，在外可远程访问",
  "qr.kindNote.virtual": "仅本机虚拟机桥接，手机不可连",
  "qr.localOnly": "这台服务当前没有开启局域网共享与手机扫码。",
  "qr.localOnlyHint": "要开启，请在这台电脑的终端运行：",
  "qr.copy": "复制",
  "qr.copyQuick": "复制免密链接",
  "qr.copied": "已复制",
  "qr.copyFail": "复制失败",
  "qr.copy.local": "复制本机地址",
  "qr.copy.lan": "复制局域网免密链接",
  "qr.copy.passcode": "复制备用口令",
  "qr.copy.restart": "复制命令",

  "map.runs.one": "{n} 个运行",
  "map.runs.other": "{n} 个运行",
  "map.none": "默认范围内没有列出的运行。",
  "map.emptyProjects": "另有 {n} 个项目这段时间没有运行",
  "ov.projects.one": "{n} 个项目",
  "ov.projects.other": "{n} 个项目",
  "ov.running.one": "{n} 个运行中",
  "ov.running.other": "{n} 个运行中",
  "ov.starting": "{n} 个启动中",
  "ov.truncated": "只返回了最近的一部分运行，下面各行可能不完整。",
  "ov.empty": "还没有项目。",
  "since.visit": "上次来访（{ago}）后：{counts}",
  "since.visitTruncated": "上次来访（{ago}；只统计最近 24 小时）后：{counts}",
  "since.first": "没有更早的来访记录 · 最近 24 小时：{counts}",
  "count.finished": "完成 {n} 项",
  "count.failed": "失败 {n} 项",
  "count.stopped": "停止 {n} 项",
  "ov.alert.one": "{n} 项异常",
  "ov.alert.other": "{n} 项异常",
  "ov.longest": "最长 {d}",
  "ov.startingRow": "{n} 个启动中",
  "ov.seats": "{in}/{total} 人已答",
  "ov.runningNoDetail": "{n} 个运行中",
  "ov.idle": "空闲",
  "health.silent": "没动静",
  "health.process_only": "程序在跑，没有新动态",
  "type.research": "调研",
  "type.code": "写代码",
  "type.test": "测试",
  "type.plan_review": "方案会审",
  "type.delivery_review": "交付会审",
  "type.image": "生图",
  "type.untyped": "未分类",

  "filter.project": "项目：{name}",
  "filter.clear": "清除筛选",

  "dial.run": "已运行 {d}",
  "dial.wait": "已等 {d}",
  "st.dispatch": "派活",
  "st.work": "干活",
  "st.deliver": "交付",
  "st.verify": "验证",
  "st.decide": "主控处理",
  "st.now.dispatch": "派活中",
  "st.now.work": "干活中",
  "st.now.deliver": "交付中",
  "st.now.verify": "验证中",
  "st.now.decide": "等主控处理",
  "st.dead.failed": "失败",
  "st.dead.stopped": "已停止",
  "track.label": "阶段：{state}",
  "seat.pass": "通过",
  "seat.notes": "通过·有意见",
  "seat.fix": "建议先改",
  "seat.wait": "还没答",
  "seat.unfinished": "没完成",
  "seat.answered": "已答",
  "seat.answeredNoVerdict": "答了，没给结论",
  "say.active": "{ago}有动静",
  "say.none": "还没有动静",
  "say.quiet": "没动静 {d}",
  "say.wait": "{state}，等主控收下或退回修改",
  "say.quota": "额度用完了，等主控处理",
  "say.split": "审查人意见不一致，等主控处理",
  "say.sub": "{lane} · {name} · 最近动静 {ago}",
  "say.subAfterLane": "{name} · 最近动静 {ago}",
  "need.quote.consult_split": "看一下「{name}」的会审分歧",
  "need.quote.verification_failed": "看一下「{name}」没通过的验证",
  "need.quote.verification_unavailable": "处理一下「{name}」的交付",
  "need.quote.verification_pending": "看一下「{name}」一直没出结果的验证",
  "need.quote.delivery_ambiguous": "处理一下「{name}」的交付",
  "need.quote.awaiting_decision": "处理一下「{name}」的交付",
  "need.quote.worker_question": "回答一下「{name}」里 worker 的问题",
  "need.quote.quota_exhausted": "处理一下「{name}」额度用完的问题",
  "need.copyHint": "复制给主控，末尾自动带引用",
  "card.started": "开始时间",
  "tps.pending": "还没有速度：有的车道一轮结束才报。",
  "row.more.one": "还有 {n} 件 · 展开",
  "row.more.other": "还有 {n} 件 · 展开",
  "row.less": "收起",
  "sec.open": "展开",
  "row.moreHist.one": "还有 {n} 件 · 去历史 ›",
  "row.moreHist.other": "还有 {n} 件 · 去历史 ›",
  "lane.throttled": "限流 · 最近观测于 {time}",
  "lane.quota": "额度用尽 · 最近观测于 {time}",

  // 车道页：页面顶上的订阅余量格。
  "now.lanes": "本机车道",
  "now.none": "这里现在没有任务在跑",
  "now.nonePostWork.one": "没有 worker 在干活；另有 {n} 个任务在验证或等验收（见 项目 页）",
  "now.nonePostWork.other": "没有 worker 在干活；另有 {n} 个任务在验证或等验收（见 项目 页）",
  "q.run.one": "{n} 在跑",
  "q.run.other": "{n} 在跑",
  "q.look.one": "{n} 份要留意",
  "q.look.other": "{n} 份要留意",
  "q.money": "余额",
  "q.money.stop": "停用",
  "q.lag.hours": "超前 {n}h",
  "q.lag.days": "超前 {n}d",
  "q.lag.title": "用得比匀速快：已多用约 {n}的量",
  "q.surplus": "富余",
  "q.surplus.title": "用得比匀速慢：还多出约 {n}的量",
  "q.surplus.regen": "额度快满了，建议尽快使用",
  "q.span.hours": "{n} 小时",
  "q.span.days": "{n} 天",
  "q.read.failed": "读不到额度",
  "q.read.never": "还没读过",
  "q.read.ago": "{ago}读取",
  "q.refresh": "刷新",
  "q.refreshing": "读取中",
  "q.legend.hours5": "5 小时",
  "q.legend.week": "每周",
  "q.legend.month": "每月",
  "q.legend.time": "时间剩余",
  "q.reset.in": "{t} 后重置",
  "q.reset.at": "{t} 重置",
  "q.reset.date": "{d} {t} 重置",
  "q.regen": "逐时回补",
  "q.notStarted": "未开始计时",
  "wd.0": "周日",
  "wd.1": "周一",
  "wd.2": "周二",
  "wd.3": "周三",
  "wd.4": "周四",
  "wd.5": "周五",
  "wd.6": "周六",

  "wk.search": "搜标题、车道、提交、引用",
  "wk.filters": "筛选",
  "wk.filter.project": "项目",
  "wk.filter.lane": "车道",
  "wk.filter.type": "类型",
  "wk.filter.status": "状态",
  "wk.filter.health": "健康",
  "wk.chip.lane": "车道：{name}",
  "wk.chip.type": "类型：{name}",
  "wk.chip.status": "状态：{name}",
  "wk.chip.health": "健康：{name}",
  "wk.clear": "清除这个筛选",
  "wk.status.decide": "等主控处理",
  "wk.question.asked": "在等主控答复",
  "wk.question.answered": "问题已答复",
  "wk.status.starting": "启动中",
  "wk.status.expired": "未收尾",
  "wk.status.running": "运行中",
  "wk.status.completed": "已完成",
  "wk.status.failed": "失败",
  "wk.status.stopped": "已停止",
  "wk.status.unknown": "状态未知",
  "wk.status.reviewing": "会审中",
  "health.progress": "有进展",
  "health.unknown": "未知",
  "wk.running": "工作中",
  "wk.finished": "刚结束",
  "wk.starting.one": "{n} 个启动中",
  "wk.starting.other": "{n} 个启动中",
  "wk.all": "全部",
  "wk.matched": "显示 {n} / {total} 个",
  "wk.empty.none": "默认范围内没有运行：没有在跑的，没有等主控处理的，最近 24 小时也没有结束的。",
  "wk.empty.filtered": "没有运行符合筛选条件。",
  "wk.stage.active": "运行中",
  "wk.stage.starting": "启动中",
  "wk.stage.stage_unknown": "阶段未知",
  "wk.stage.other": "状态未知",
  "wk.lastProgress": "最后进展 {ago}",
  "wk.noProgress": "还没有实质进展",
  "wk.out.completed": "完成",
  "wk.out.failed": "失败",
  "wk.out.stopped": "已停止",
  "wk.verify.passed": "验证通过",
  "wk.verify.failed": "验证失败",
  "wk.verify.unavailable": "无法验证",
  "wk.verify.pending": "验证中",
  "wk.decision.adopted": "已收下",
  "wk.decision.rejected": "已拒收",
  "wk.decision.awaiting": "等主控处理",
  "wk.delivery.notTaken": "主控还没收下",
  "wk.delivery.hidden": "交付看不到",
  // 238：交付提交已经在默认分支上，只是没人记裁决。
  "wk.delivery.landed": "已落地 · 没记收下",
  // 255：后续轮已取代这份交付 / 判不出是否被取代；验证在测试闸后排队。
  "wk.delivery.superseded": "已被后续轮取代",
  "wk.delivery.relationUnknown": "交付关系看不清",
  "wk.delivery.verifyQueued": "验证排队中",
  // 255r2：验证/复验还没有结果，且没有"在等闸"的证据。
  "wk.delivery.verifyPending": "验证待结果",
  "wk.handling": "主控在处理",
  "wk.handling.newerRun": "主控在处理：已有新一轮",
  "wk.handling.mergedElsewhere": "主控在处理：已收进 {name}",
  "wk.seatFailed.one": "{n} 位审查人没完成",
  "wk.seatNeeds.one": "{n} 位审查人等主控处理",
  "wk.seatNeeds.other": "{n} 位审查人等主控处理",
  "wk.seatFailed.other": "{n} 位审查人没完成",
  "wk.seatUnfinished.one": "{n} 位审查人没完成",
  "wk.seatUnfinished.other": "{n} 位审查人没完成",
  "wk.problem.packaging_failed": "打包失败",
  "wk.problem.isolation_failed": "隔离违规",
  "wk.round": "第 {n} 轮",
  "wk.roundAtLeast": "至少第 {n} 轮",
  "wk.filesDeclared.one": "声明 {n} 个文件",
  "wk.filesDeclared.other": "声明 {n} 个文件",

  "sb.label": "运行详情",
  "sb.back": "返回",
  "sb.empty": "点左边一张卡看详情",
  "sb.copyLead": "复制给主控",
  "copy.open.one": "项目 {name} 在 WAO 里有 {n} 件失败的任务还没收尾。请逐件查看，用大白话向我汇报：每件当时在做什么、为什么失败、现在还要不要做、你建议怎么处理。确定不再需要的，写明理由后用 wao runs lineage-close 关掉；还在跑或等裁决的先别关。",
  "copy.open.other": "项目 {name} 在 WAO 里有 {n} 件失败的任务还没收尾。请逐件查看，用大白话向我汇报：每件当时在做什么、为什么失败、现在还要不要做、你建议怎么处理。确定不再需要的，写明理由后用 wao runs lineage-close 关掉；还在跑或等裁决的先别关。",
  "copy.titles": "标题只作标识：",
  "copy.leadFor": "复制给主控：{name}",
  "copy.tip": "复制这份清单，发给主控",
  "copy.failed": "复制失败。请选中下方全文，按 Ctrl+C。",
  "sb.close": "关闭",
  "sb.loading": "载入中…",
  "sb.notFound": "这个运行看不到：它不在这个运行目录里，或者它的记录读不出来。",
  "sb.unavailable": "暂时没有数据：看板还读不到运行记录。",
  "sb.error": "读不到这个运行的详情。",
  "sb.stale": "最近一次刷新失败，下面是之前的数据。",
  "sb.note.outOfRange": "不在默认范围内：它结束已超过 24 小时，也没有要了结的事。",
  "sb.note.filtered": "被当前筛选条件挡在列表之外。",
  "sb.note.unlisted": "不在当前列表里（筛选或默认范围）。",
  "sb.note.projectHidden": "被项目筛选隐藏：这个运行属于另一个项目。",
  "sb.runningFor": "已运行 {d}",
  "sb.ranFor": "运行了 {d}",
  "sb.lastProgress": "最后进展 {ago}",
  "sb.lastHeartbeat": "最后收到信号：{ago}",
  "sb.diag": "诊断",
  "sb.iso.reason": "违规",
  "sb.iso.destination": "去向",
  "sb.iso.reported": "上报路径",
  "sb.iso.resolved": "解析后路径",
  "sb.iso.physicalLanding": "物理落点",
  "sb.iso.escapedAt": "越界时刻",
  "sb.axis.run": "运行",
  "sb.axis.delivery": "交付",
  "sb.axis.review": "会审",
  "sb.step.starting": "启动",
  "sb.step.running": "运行",
  "sb.step.completed": "完成",
  "sb.step.failed": "失败",
  "sb.step.stopped": "停止",
  "sb.step.timed_out": "超时",
  "sb.step.commit": "提交",
  "sb.step.verify": "验证",
  "sb.step.awaiting": "等主控处理",
  "sb.step.adopted": "已收下",
  "sb.step.rejected": "已拒收",
  "sb.step.superseded": "有更新的一轮",
  "sb.mark.done": "已完成",
  "sb.mark.current": "进行中",
  "sb.mark.future": "未到",
  "sb.mark.unknown": "未观测到",
  "sb.mark.bad": "有问题",
  "sb.mark.ended": "已终止",
  "sb.startingFor": "已启动 {d}",
  "sb.stageUnknown": "阶段未知",
  "sb.round": "第 {n} 轮",
  "sb.roundAtLeast": "至少第 {n} 轮",
  "sb.prev.accepted": "已收下",
  "sb.prev.rejected": "已拒收",
  "sb.prev.superseded": "有更新的一轮",
  "sb.prev.pending": "主控还没处理",
  "sb.delivery.problem.packaging_failed": "交付没能打包。",
  "sb.delivery.problem.isolation_failed": "运行越过了隔离，没有交付。",
  "sb.delivery.problem.ambiguous": "这份交付与别的候选分不清。",
  "sb.reverify": "复验",
  "sb.review.thisSeat": "这位审查人：{state}",
  "sb.review.replied": "已答复",
  "sb.review.noReply": "还没有答复",
  "sb.review.complete": "审查人都答完了",
  "sb.review.incomplete": "还有审查人没答",
  "sb.tabs": "运行详情分页",
  "sb.tab.activity": "动态",
  "sb.tab.deliverable": "交付",
  "sb.tab.brief": "任务书",
  "sb.a.filters": "实时事件筛选",
  "sb.a.filter.all": "全部",
  "sb.a.filter.messages": "说",
  "sb.a.filter.commands": "操作",
  "sb.a.filter.errors": "出错",
  "sb.a.newEvents": "↑ {n} 条新动态",
  "sb.a.newEventsPlus": "↑ {n}+ 条新动态",
  "sb.a.newEventsHole": "中间有未载入的事件",
  "sb.a.replaced": "转录已更新，点击查看",
  "sb.a.ended": "已结束，共 {n} 条",
  "sb.a.empty": "这个筛选下没有事件。",
  "sb.a.filtered": "{n} 条事件被这个筛选隐藏。",
  "sb.a.missing": "缺失",
  "sb.a.unloadedPrefix": "中间 ",
  "sb.a.unloaded": "未载入",
  "sb.a.reload": "重新载入",
  "sb.a.seqConflict": "事件号冲突",
  "sb.a.more": "更多",
  "sb.a.openFull": "查看全文",
  "sb.a.closeFull": "收起全文",
  "sb.a.lines.one": "{n} 行",
  "sb.a.lines.other": "{n} 行",
  "sb.a.rtEvents.one": "{n} 条",
  "sb.a.rtEvents.other": "{n} 条",
  "sb.a.omitted": "… 省略 {n} 行",
  "sb.a.omittedUnknown": "… 省略了部分行",
  "sb.a.error": "错误",
  "sb.a.phase": "阶段",
  "sb.a.writeUnknown": "增删行未知",
  "sb.a.thinking": "思考",
  "sb.a.truncated": "已截断",
  "sb.tps.span.recent": "最近 5 分钟",
  "sb.tps.span.overall": "全程平均",
  "sb.tps.basis.decode": "纯生成",
  "sb.tps.basis.step": "步均",
  "sb.a.fullLoading": "全文载入中…",
  "sb.a.fullFailed": "读不到全文。",
  "sb.a.page": "第 {n} / {total} 页",
  "sb.a.prev": "上一页",
  "sb.a.next": "下一页",
  "sb.a.olderUnnumbered": "更早的事件没有事件号，无法继续翻页。",
  "sb.a.olderCapped": "更早的事件超出了接口的分页上限。",
  "sb.a.loadOlder": "载入更早的事件",
  "sb.a.rt.initialized": "已初始化",
  "sb.a.rt.streaming": "正在生成回复",
  "sb.a.rt.provider_retry": "等待服务商",
  "sb.a.rt.process_active": "程序在跑",
  "sb.a.rt.files_changed": "文件有变化",
  "sb.a.rt.serve_active": "服务端在跑",
  "sb.a.rt.unknown": "其他活动",
  "sb.d.none": "还没有看到交付内容",
  "sb.d.commit": "提交",
  "sb.d.files.one": "{n} 个文件",
  "sb.d.files.other": "{n} 个文件",
  "sb.d.filesTruncated": "只显示前 {n} 个，共 {total} 个文件。",
  "sb.d.binary": "二进制",
  "sb.d.noStats": "—",
  "sb.d.verification": "验证",
  "sb.d.source.system_observed": "Agent Union 核对过",
  "sb.d.source.worker_reported": "运行自己报的",
  "sb.d.source.unknown": "来源未标明",
  "sb.d.vstatus.passed": "通过",
  "sb.d.vstatus.failed": "失败",
  "sb.d.vstatus.unavailable": "无法验证",
  "sb.d.vstatus.pending": "验证中",
  "sb.d.vstatus.none": "没有验证",
  "sb.d.commands": "命令",
  "sb.d.setup": "准备命令",
  "sb.d.exit": "退出码 {n}",
  "sb.d.timedOut": "超时",
  "sb.d.noResult": "没有结果",
  "sb.d.failure": "失败原因",
  "sb.d.unavailable.delivery_facts_conflict": "交付事实自相矛盾，或与仓库对不上。",
  "sb.d.unavailable.repository_unknown": "不知道这个项目的仓库在哪。",
  "sb.d.unavailable.git_read_failed": "读不了 Git，或者对象已被清掉。",
  "sb.d.unavailable.other": "读不到这份交付对象。",
  "sb.d.unavailableNote": "交付内容读不到了；下面按运行记录原样显示",
  "sb.d.unavailableNoFacts": "记录里有交付，但无法显示。",
  "sb.d.decision.awaiting": "等主控处理",
  "sb.d.decision.adopted": "主控已收下",
  "sb.d.decision.rejected": "主控已拒收",
  "sb.d.decision.superseded": "有更新的一轮",
  "sb.d.reviews": "交付会审",
  "sb.d.review.early": "审的是更早的候选",
  "sb.d.split": "审查意见不一",
  "sb.d.fixFirst": "有审查人建议先改",
  "sb.d.noVerdicts": "审查人没有给出结论",
  "sb.d.seatsCut": "还有审查人没列出来。",
  "sb.d.consult": "审查人",
  "sb.d.thisSeat": "这位审查人",
  "sb.d.answer": "答复",
  "sb.d.answerCut": "只显示前 {n} 个字符，共 {total} 个。",
  "sb.d.images": "图片",
  "sb.d.imageLoading": "图片载入中…",
  "sb.d.imageFailed": "图片没能载入。",
  "sb.d.imageBigger": "放大",
  "sb.d.imageSmaller": "缩小",
  "sb.d.noImages": "这份交付里没有图片文件。",
  "sb.d.mediaOutputs": "生成文件",
  "sb.d.mediaKind.image": "图片",
  "sb.d.mediaKind.video": "视频",
  "sb.d.mediaKind.audio": "音频",
  "sb.brief.missing": "这个运行的记录里没有任务书。",
  "sb.brief.cut": "只显示前 {n} 个字符，共 {total} 个。",
  "sb.brief.source.original": "原任务书",
  "sb.brief.source.continuation": "续修",
  "sb.brief.source.stop_then_continue": "先停再续",
  "sb.brief.source.correction": "纠偏",
  "sb.brief.source.correctionPending": "纠偏 · 还没送达",
  "sb.brief.source.correctionFailed": "纠偏 · 没送达",
  "sb.brief.source.unknown": "提示",
  "sb.brief.delivery.delivered": "已送达",
  "sb.brief.delivery.pending": "还没送达",
  "sb.brief.delivery.failed": "没送达",
  "sb.brief.correctionIdLabel": "纠偏编号：",
  "sb.brief.noBody": "这次纠偏的正文没有落盘，不猜内容。",
  "sb.brief.omitted": "更早的 {n} 条提示没有列出，共 {total} 条。",
  "sb.brief.incomplete": "更早的轮次没能全部读到，列表可能不全。",
  "sb.brief.current": "当前打开的这一轮",

  "at.legacy": "超过 7 天的遗留事项（{n}）",
  "at.d.project": "项目",
  "at.noSeq": "缺事件号",
  "at.runState.running": "运行中",
  "at.runState.pending": "启动中",
  "at.runState.submitted": "启动中",
  "at.runState.completed": "已完成",
  "at.runState.failed": "失败",
  "at.runState.aborted": "已停止",
  "at.runState.timed_out": "超时",
  "at.runState.unknown": "状态未知",
  "at.copy": "复制",
  "at.copied": "已复制",
  "at.copyFailed": "复制失败，引用已选中，请按 Ctrl+C。",

  "kind.consult_split": "交付会审意见不一",
  "kind.verification_failed": "验证失败",
  "kind.verification_unavailable": "无法验证",
  "kind.verification_pending": "验证一直没有结果",
  "kind.delivery_ambiguous": "交付状态不明",
  "kind.awaiting_decision": "等主控处理",
  "kind.worker_question": "worker 有问题要问",
  "kind.quota_exhausted": "额度用尽",
  "kind.failed": "失败",
  "kind.silent": "没动静",
  "kind.process_only": "程序在跑，没有新动态",
  "kind.rate_limited": "限流",
  "kind.other": "其他",

  "dur.lt1m": "不到 1 分钟",
  "dur.m": "{m} 分钟",
  "dur.h": "{h} 小时",
  "dur.hm": "{h} 小时 {m} 分钟",
  "dur.d": "{d} 天",
  "dur.dh": "{d} 天 {h} 小时",
  "ago.min": "{n} 分钟前",
  "ago.hour": "{n} 小时前",
  "ago.day": "{n} 天前",
  "ago.now": "刚刚",
  // 236b
  "need.quote.failed": "看一下「{name}」失败的原因；如果不再追，就关掉这条线",
  "need.quote.silent": "看一下「{name}」，它没动静了",
  "need.quote.process_only": "看一下「{name}」：程序在跑，但没有新动态",
  "need.quote.rate_limited": "处理一下「{name}」的限流",
  "need.quote.look": "看一下「{name}」",
  "theme.toLight": "切换到浅色",
  "theme.toDark": "切换到深色",
  "dial.oldest": "最久已等 {d}",
  "dial.dh": "{d} 天 {h} 小时",
  "now.wait": "等主控处理",
  // 238：主控已经在处理的事（有更新的一轮，或提交已收进别的分支）。
  "now.handling": "主控在处理",
  "card.copyDetail": "复制给主控 · 细节",
  "card.review.one": "会审 · {n} 人",
  "card.review.other": "会审 · {n} 人",
  // 240f（Owner）：只有会审的卡片，左边写审查人数，右边帽子说清是哪类会审。
  "card.reviewers.one": "{n} 位审查人",
  "card.reviewers.other": "{n} 位审查人",
  "stt.split": "审查意见不一",
  "stt.delivered": "交付了",
  "stt.verifying": "验证中",
  "stt.failed": "失败",
  // 243 —— 失败原因的白话（failureWords，见文件末尾）。词条与英文表一一对应。
  "wk.fail.emptyDiff": "这一轮没有改动可交付",
  "wk.fail.disallowedPath": "改到了不许改的路径",
  "wk.fail.preStagedChanges": "工作树里有预先暂存的改动",
  "wk.fail.deliveryPackagingFailed": "交付打包失败",
  "wk.fail.providerAuth": "模型服务认证被拒",
  "wk.fail.providerCapacity": "模型方限流、额度用尽或满载",
  "wk.fail.providerPolicy": "模型方拒绝了内容",
  "wk.fail.configConflict": "配置冲突",
  "wk.fail.timeout": "超时了",
  "wk.fail.budget": "超出预算",
  "wk.fail.scorecardFail": "评分卡没通过",
  "wk.fail.permissionDenied": "权限被拒",
  "wk.fail.evidencePassedBackendFailed": "证据已通过，但后端失败",
  "wk.fail.providerDisconnect": "模型服务连接断了",
  "wk.fail.noEffect": "没有产出",
  "wk.fail.crash": "后端崩了",
  "wk.fail.abortedManual": "被手动中止了",
  "wk.fail.workdirEscape": "没通过工作树隔离检查",
  "wk.fail.workerQuestion": "停下来问主控",
  "wk.fail.causeUnknown": "查不出失败原因",
  "wk.fail.unrecognized": "出错",
  "say.anomaly": "{kind}，等主控处理",
  "sb.seatsw": "审查人：",
  "sb.openReviewed": "看被审的运行",
  "sb.openNewer": "看更新的一轮",
  // 236c
  "dd.type": "类型",
  "dd.status": "状态",
  "dd.project": "项目",
  "dd.lane": "车道",
  "dd.all.type": "全部类型",
  "dd.all.status": "全部状态",
  "dd.all.project": "全部项目",
  "dd.all.lane": "全部车道",
  // 237: the platform map
  "pz.asOf": "截至 {time}",
  "pz.cap": "此刻 · 每件事走到哪一站",
  "pz.day.dispatched": "派发",
  "pz.day.planReview": "方案会审",
  "pz.day.planDone": "方案执行",
  "pz.day.deliveryReview": "交付会审",
  "pz.day.errors": "出错",
  "tk.menu": "统计时段",
  "tk.days.1": "过去 24 小时",
  "tk.days.7": "过去 7 天",
  "tk.days.30": "过去 30 天",
  "tk.title": "token 用量",
  "tk.cached": "其中缓存 {p}%",
  "tk.row.cached": "缓存 {p}%",
  "tk.row.tip.fresh": "新读写 {t}",
  "tk.row.tip.cached": "缓存 {t}",
  "tk.row.tip.cachedUnknown": "缓存 未上报",
  "tk.row.tip.hit": "命中率 {p}%",
  "tk.row.tip.hitUnknown": "命中率 —",
  "tk.row.tip.partial": "命中率只统计上报了缓存的运行",
  "tk.none": "没有记录",
  "tk.by.lane": "按车道",
  "tk.by.proj": "按项目",
  "tk.by.sub": "按订阅 · 本周额度",
  "tk.by.tps": "速度",
  "tk.tps.group.decode": "纯生成：只算模型吐字的时间",
  "tk.tps.group.step": "步均：每一步的输出 ÷ 这一步的时长",
  "tk.tps.ttft": "首字 {t}s",
  "tk.tps.empty": "当前时段没有可用的速度记录。",
  "tk.legend.fresh": "新读写",
  "tk.legend.cached": "缓存",
  "tk.note.runs": "{runs} 次运行里 {n} 次没有用量记录，没算进来。",
  "tk.note.sub": "从各自上次每周重置算起（无可用周重置时按过去 7 天）；隐藏车道不计入 token 小计，其它渠道用量不计入。",
  "tk.used": "额度用掉 {p}%",
  "tk.sub.pastWeek": "过去 7 天",
  "tk.moreLanes": "其他 {n} 条",
  "tk.moreProjects": "其他 {n} 个",
  "tk.unassigned": "未归属",
  "pz.moving.one": "{n} 件在动",
  "pz.moving.other": "{n} 件在动",
  "pz.wrong.one": "{n} 件出了状况",
  "pz.wrong.other": "{n} 件出了状况",
  "pz.unresolved.one": "{n} 件未收尾",
  "pz.unresolved.other": "{n} 件未收尾",
  "pz.reviewers.one": "{n} 位审查人",
  "pz.reviewers.other": "{n} 位审查人",
  "pz.reviewing": "会审中 · 已答 {in}/{total}",
  "pz.fresh": "刚派出",
  "pz.none": "这会儿没有在动的事。",
  "pz.rests": "{n} 个项目共 {m} 件未收尾",
  "pz.lg.run": "正在办",
  "pz.lg.wait": "等主控处理",
  "pz.lg.fresh": "交付了，还没收下",
  "pz.lg.quiet": "没动静",
  "pz.lg.bad": "出了状况",
  "pz.lg.future": "还没到的站",
  "pz.delivered": "交付了 · {ago}",
};

export const STRINGS = Object.freeze({ en: Object.freeze(EN), zh: Object.freeze(ZH) });

export const isLang = (value) => LANGS.includes(value);
export const resolveLang = (value) => (isLang(value) ? value : DEFAULT_LANG);

const PLACEHOLDER_RE = /\{([A-Za-z0-9_]+)\}/g;

/** Fill {name} placeholders; a placeholder without a value stays as written. */
function fill(template, params) {
  if (params === undefined || params === null) return template;
  return template.replace(PLACEHOLDER_RE, (whole, name) => (Object.hasOwn(params, name) ? String(params[name]) : whole));
}

/** The text for a key in a language (with the fallbacks described at the top). */
export function t(lang, key, params) {
  const table = STRINGS[resolveLang(lang)];
  let template = key;
  if (Object.hasOwn(table, key)) template = table[key];
  else if (Object.hasOwn(STRINGS.en, key)) template = STRINGS.en[key];
  return fill(template, params);
}

/** A counted text: key.one for exactly 1, key.other for everything else; {n} is filled. */
export function tn(lang, base, n, params) {
  return t(lang, n === 1 ? `${base}.one` : `${base}.other`, { n, ...params });
}

// 243 — the ONE failure-reason lookup of the board. The two closed sets are kept here (the views hold no copy):
//   - the delivery PACKAGING codes the board gives its own words to — a strict subset of
//     src/deliveryFailureCodes.js's PACKAGING_FAILURE_CODES (the code the delivery axis projects); another member
//     reads by the category, and a value outside the set falls through to the category, then to the fallback,
//   - every diagnosis CATEGORY (src/diagnosis.js's DIAGNOSIS_CATEGORIES; a category that carries a label code —
//     provider_auth's unauthorized etc. — still reads by its category: the code is a label, not the reason).
// A value outside both sets is never echoed as the reason: it reads "something went wrong" and only its raw value
// (code first, category otherwise) travels in the returned `title` (the element's title attribute, read on hover).
const FAILURE_CODE_KEYS = Object.freeze({
  empty_diff: "wk.fail.emptyDiff",
  disallowed_path: "wk.fail.disallowedPath",
  pre_staged_changes: "wk.fail.preStagedChanges",
});

const FAILURE_CATEGORY_KEYS = Object.freeze({
  provider_auth: "wk.fail.providerAuth",
  provider_capacity: "wk.fail.providerCapacity",
  provider_policy: "wk.fail.providerPolicy",
  config_conflict: "wk.fail.configConflict",
  timeout: "wk.fail.timeout",
  budget: "wk.fail.budget",
  scorecard_fail: "wk.fail.scorecardFail",
  permission_denied: "wk.fail.permissionDenied",
  evidence_passed_backend_failed: "wk.fail.evidencePassedBackendFailed",
  provider_disconnect: "wk.fail.providerDisconnect",
  no_effect: "wk.fail.noEffect",
  crash: "wk.fail.crash",
  aborted_manual: "wk.fail.abortedManual",
  workdir_escape: "wk.fail.workdirEscape",
  delivery_packaging_failed: "wk.fail.deliveryPackagingFailed",
  worker_question: "wk.fail.workerQuestion",
  unknown: "wk.fail.causeUnknown",
  // `none` is the closed-set word for "no failure": on a run that DID fail it is contradictory data, so it has no
  // reason to tell — failureWords answers null and the caller's own "failed" word stands.
  none: null,
});

const failureText = (value) => (typeof value === "string" && value.length > 0 ? value : null);

/**
 * A failed run's reason in the interface's own words, for every page that shows it (the map's track line, the
 * detail panel's diagnosis row): `{text, title}`. `text` is the plain sentence; `title` is null when the reason is
 * a closed-set member (the text itself is the hover text) and the RAW value when it is not — the raw code is never
 * the reason. A failure that carries neither a code nor a category, or whose category says "no failure", has
 * nothing to say: null.
 * @param {string} lang
 * @param {{category?: string|null, code?: string|null}|null|undefined} failure
 * @returns {{text: string, title: string|null}|null}
 */
export function failureWords(lang, failure) {
  const facts = failure !== null && typeof failure === "object" ? failure : {};
  const code = failureText(facts.code);
  const category = failureText(facts.category);
  if (code !== null && Object.hasOwn(FAILURE_CODE_KEYS, code)) {
    return { text: t(lang, FAILURE_CODE_KEYS[code]), title: null };
  }
  if (category !== null && Object.hasOwn(FAILURE_CATEGORY_KEYS, category)) {
    const key = FAILURE_CATEGORY_KEYS[category];
    return key === null ? null : { text: t(lang, key), title: null };
  }
  const raw = code ?? category;
  if (raw === null) return null;
  return { text: t(lang, "wk.fail.unrecognized"), title: raw };
}

/** A span of time in whole minutes ("38m", "2h 5m", "3d"); an unreadable span is a dash. */
export function formatDuration(lang, ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  const minutes = Math.max(0, Math.floor(ms / 60000));
  if (minutes < 1) return t(lang, "dur.lt1m");
  if (minutes < 60) return t(lang, "dur.m", { m: minutes });
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  if (hours < 24) return restMinutes === 0 ? t(lang, "dur.h", { h: hours }) : t(lang, "dur.hm", { h: hours, m: restMinutes });
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours === 0 ? t(lang, "dur.d", { d: days }) : t(lang, "dur.dh", { d: days, h: restHours });
}

/** "3h ago" / "3 小时前"; under a minute reads "just now". An unreadable span is a dash. */
export function formatAgo(lang, ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  if (ms < 60000) return t(lang, "ago.now");
  // One unit only: minutes under an hour, hours under a day, days beyond — a row never wraps on the time.
  const minutes = Math.floor(ms / 60000);
  if (minutes < 60) return t(lang, "ago.min", { n: minutes });
  const hours = Math.floor(ms / 3600000);
  if (hours < 24) return t(lang, "ago.hour", { n: hours });
  return t(lang, "ago.day", { n: Math.floor(ms / 86400000) });
}

/** Group a number's thousands with commas ("131700000" -> "131,700,000"); no locale data, the same everywhere. */
export const groupedNumber = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** A token count's units, biggest first: size, decimals, the figure's suffix, the spoken one. */
const TOKEN_UNITS = {
  zh: [[1e8, 2, " 亿", " 亿"], [1e4, 0, " 万", " 万"], [1, 0, "", ""]],
  en: [[1e9, 2, "B", " billion"], [1e6, 1, "M", " million"], [1e3, 0, "K", " thousand"], [1, 0, "", ""]],
};

/**
 * A token count as the usage card draws it, and the complete words for a screen reader (label). `of` is
 * the count that picks the unit: a list passes the longest bar's, so one list reads in one unit. A count
 * too small for that unit says so instead of reading 0. Unreadable -> a dash.
 */
export function formatTokens(lang, n, of = n) {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return { text: "—", label: "—" };
  const units = TOKEN_UNITS[resolveLang(lang)];
  const [size, digits, suffix, spoken] = units.find(([from]) => of >= from) ?? units.at(-1);
  const least = 10 ** -digits;
  const figure = n > 0 && n / size < least ? `<${least}` : groupedNumber((n / size).toFixed(digits));
  return { text: figure + suffix, label: figure + spoken };
}

/** Local wall-clock HH:MM of an epoch-ms value; unreadable -> "--:--". Same in both languages. */
export function formatClock(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "--:--";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "--:--";
  const two = (n) => String(n).padStart(2, "0");
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

/**
 * A clock time that carries its date once it is not today ("12-01 11:01"), so a time six days back does not read
 * like one from this morning. `nowMs` is the client clock; unreadable -> "--:--". Same in both languages.
 */
export function formatWhen(ms, nowMs = Date.now()) {
  const clock = formatClock(ms);
  if (clock === "--:--") return clock;
  const date = new Date(ms);
  const today = new Date(nowMs);
  if (date.toDateString() === today.toDateString()) return clock;
  return `${date.getMonth() + 1}-${String(date.getDate()).padStart(2, "0")} ${clock}`;
}

/**
 * A month and day in the language's own words ("Jan 13" / "1月13日"), so a date far from today still
 * says which one it is; unreadable -> "--:--". Used where "Wednesday" no longer says WHICH Wednesday
 * (a quota reset over a week away).
 */
export function formatMonthDay(lang, ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || Number.isNaN(new Date(ms).getTime())) return "--:--";
  return new Intl.DateTimeFormat(resolveLang(lang), { month: "short", day: "numeric" }).format(new Date(ms));
}

/** Local wall-clock HH:MM:SS (the Activity column); unreadable -> "--:--:--". Same in both languages. */
export function formatClockSeconds(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "--:--:--";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "--:--:--";
  const two = (n) => String(n).padStart(2, "0");
  return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

/**
 * The clock of an event (HH:MM:SS), with its date in front once it is not today: "12-06 11:51:29", and the
 * year too when it is not this year's. `nowMs` is the reader's clock. Unreadable -> "--:--:--".
 */
export function formatEventTime(ms, nowMs = Date.now()) {
  const clock = formatClockSeconds(ms);
  if (typeof ms !== "number" || !Number.isFinite(ms) || Number.isNaN(new Date(ms).getTime())) return clock;
  const date = new Date(ms);
  const now = new Date(nowMs);
  if (date.toDateString() === now.toDateString()) return clock;
  const two = (n) => String(n).padStart(2, "0");
  const day = `${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  return `${date.getFullYear() === now.getFullYear() ? "" : `${date.getFullYear()}-`}${day} ${clock}`;
}

/** Format token generation rate as "82 tok/s" (integer from 10 up, 1 decimal below); null for invalid/out-of-range (< 0.05 or > 100000). */
export function formatTps(rate) {
  if (tpsValueOf(rate) === null) return null;
  const rounded = rate >= 10 ? Math.round(rate) : Math.round(rate * 10) / 10;
  return `${rounded} tok/s`;
}

/** Build accessible tooltip/aria-label for a detail TPS readout ("318 tok/s · 最近 5 分钟 · 纯生成"). */
export function formatTpsNote(lang, tpsText, spanKey, basis) {
  const parts = [tpsText];
  if (spanKey === "recent" || spanKey === "overall") parts.push(t(lang, `sb.tps.span.${spanKey}`));
  if (basis === "decode" || basis === "step") parts.push(t(lang, `sb.tps.basis.${basis}`));
  return parts.join(" · ");
}

/** Format decode TTFT median latency ("首字 1.4s" / "TTFT 1.4s"); null for invalid/missing. */
export function formatTtft(lang, ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  return t(lang, "tk.tps.ttft", { t: (ms / 1000).toFixed(1) });
}

/** Format a file size in bytes ("512 B", "1.5 KB", "12.0 MB", "1.00 GB"); unreadable -> "—". */
export function formatBytes(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
