// test/run-lifecycle/runNextStep.test.js
//
// 决定 0095（第 49 批）：nextStep 纯函数的分支、两面渲染与措辞纪律。
// 全部确定性、零 I/O。钉住：
//   - 每个情形闭集成员、两面（mcp/cli）各自渲染；
//   - MCP 面不落 id——唯一的例外是第 136 批补的 CLI 命令半句（派发/续修的
//     runId、consult 的 consultId），先 MCP 写法后 CLI 写法；CLI 面带 runId；
//   - ≤480（引用 LEAD_ADVISORY_WIRE_MAX_LEN）；b223（TD-366）起超长且由插入
//     的 id 造成时降级（占位 id 重渲染 + 句首固定说明，NEXT-24..27：正常 id
//     逐字节不变、600 字符 id 不抛错、贴阈值的边界），降不掉照旧抛错；
//   - 不出现宿主名；不建议 accept/reject。

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

import {
  buildNextStep,
  buildInterruptedRerunNextStep,
  diagnosisNextStep,
  quoteRunDirFlag,
  runWaitNextStep,
  NEXT_STEP_MAX_LEN,
  NEXT_STEP_SITUATIONS,
  PROVIDER_DISCONNECT_NEXT_STEP,
  PROVIDER_DISCONNECT_CONSULT_NEXT_STEP,
  PROVIDER_DISCONNECT_NEW_RUN_NEXT_STEP,
  RESUMED_CAPACITY_NEXT_STEP,
  RESUMED_CAPACITY_NO_PARENT_NEXT_STEP,
} from "../../src/application/runNextStep.js";
import { LEAD_ADVISORY_WIRE_MAX_LEN } from "../../src/application/runQuietAdvisory.js";
import { CONTINUE_INHERITED_DELIVERY_NOTE } from "../../src/application/runContinue.js";

const RUN_ID = "run_20261029210000000nextstp";

// b223（TD-366）：超长 id 降级的句首固定说明（与实现里的常量逐字一致——改措辞
// 这里要同步，钉死是为了措辞变更显式过测试）。
const LONG_ID_NOTICE = "Long ids appear as <runId>/<consultId>: use this result's ids. ";

test("NEXT-00: 上限常量与 leadAdvisory 同值（480），情形闭集冻结", () => {
  assert.equal(NEXT_STEP_MAX_LEN, LEAD_ADVISORY_WIRE_MAX_LEN);
  assert.equal(NEXT_STEP_MAX_LEN, 480);
  assert.ok(NEXT_STEP_SITUATIONS.includes("settled_line"));
});

test("NEXT-01: 等待类五支——只有 CLI 渲染（MCP 面已无调用方，119 续修 3）", () => {
  const cases = [
    { vitalSignAgeMs: 120_000, cli: /Signs of life were last observed 2 min ago[\s\S]*wao runs wait run_\S+ --until-settled/ },
    { vitalSignAgeMs: 700_000, cli: /may be inside a long-running command[\s\S]*wao status run_/ },
    { vitalSignAgeMs: 31 * 60_000, cli: /No new signs of life in the transcript for 31 min[\s\S]*wao runs settle and wao stop/ },
    { vitalSignAgeMs: null, cli: /not observable[\s\S]*wao status run_/ },
  ];
  for (const c of cases) {
    const cli = runWaitNextStep({ surface: "cli", terminal: false, vitalSignAgeMs: c.vitalSignAgeMs, runId: RUN_ID });
    assert.match(cli, c.cli);
    assert.ok(cli.includes(RUN_ID), "CLI 面带 runId");
    assert.ok(cli.length <= NEXT_STEP_MAX_LEN);
  }
  // 终态支：CLI 指向 --until-settled / runs delivery。
  const cliT = runWaitNextStep({ surface: "cli", terminal: true, vitalSignAgeMs: null, runId: RUN_ID });
  assert.match(cliT, /--until-settled/);
  assert.match(cliT, /wao runs delivery/);
  // 等待族五支已 CLI-only：MCP 面请求直接抛错（原 MCP run_wait 工具删除后无调用方，
  // MCP 面从终态到交付收口的一跳由 run_await_result 的 availableDrilldowns 承载）。
  for (const args of [
    { surface: "mcp", terminal: false, vitalSignAgeMs: 120_000 },
    { surface: "mcp", terminal: true, vitalSignAgeMs: null },
  ]) {
    assert.throws(() => runWaitNextStep(args), /CLI-only/,
      "wait-family situations must refuse surface \"mcp\" (no MCP caller exists)");
  }
});

test("NEXT-01b: attention——MCP 面只说事实、读摘要/活动/ack 三个出口", () => {
  const mcp = buildNextStep({ surface: "mcp", situation: "attention" });
  assert.match(mcp, /Read summary first/);
  assert.match(mcp, /run_activity/);
  assert.match(mcp, /acknowledgedAttentionIds/);
  assert.match(mcp, /WAO only reports facts/);
  assert.ok(!mcp.includes(RUN_ID), "MCP attention nextStep does not echo runId");
  assert.ok(mcp.length <= NEXT_STEP_MAX_LEN);
});

test("NEXT-02: delivery_unsettled / dispatch_accepted 两类固定模板", () => {
  const delivery = buildNextStep({ surface: "mcp", situation: "delivery_unsettled" });
  assert.match(delivery, /not settled yet/);
  assert.match(delivery, /Call run_delivery again with waitMs/);
  assert.match(delivery, /Verification passed is not acceptance/);
  const dispatch = buildNextStep({ surface: "mcp", situation: "dispatch_accepted", runId: RUN_ID });
  assert.match(dispatch, /Before ending the turn, keep a wait attached/);
  assert.match(dispatch, /call run_await_result repeatedly with its default waitMs/);
  // TD-364：引导句不再写上限数字（桌面宿主约 60s 超时，照旧文案做必超时）。
  assert.ok(!dispatch.includes("270000"), "不写 waitMs 上限数字");
  // 第 136 批：MCP 写法在前、CLI 写法在后——宿主有后台命令行时，一条命令等到
  // 收口；CLI 半句带这次受理的 runId（MCP 面唯一落 id 的地方）。
  assert.equal(dispatch,
    `Background run accepted. Before ending the turn, keep a wait attached: call run_await_result repeatedly with its default waitMs on this run until it settles. If your host has a background shell, you can instead run wao runs wait ${RUN_ID} --until-settled there; one command waits until settlement.`);
  assert.equal(dispatch.split(RUN_ID).length - 1, 1, "runId 只出现在那条 CLI 命令里");
  assert.ok(dispatch.length <= NEXT_STEP_MAX_LEN);
  const dispatchCli = buildNextStep({ surface: "cli", situation: "dispatch_accepted", runId: RUN_ID });
  assert.match(dispatchCli, /wao runs wait run_\S+ --until-settled/);
});

test("NEXT-03: 收口终行四支（CLI）——一律带 verification passed is not acceptance", () => {
  const line = (settlementReason, acceptanceStatus = null) => buildNextStep({
    surface: "cli", situation: "settled_line", runId: RUN_ID, settlementReason, acceptanceStatus,
  });
  assert.match(line("delivery_settled"), /Delivery awaits the Lead's review: wao runs delivery review run_\S+ --all\./);
  // 第 136 批：审查命令直接给能一次读完的那条，不再先指向 runs delivery 查询。
  assert.ok(!line("delivery_settled").includes(": wao runs delivery run_"), "不再先指向 runs delivery 查询");
  assert.match(line("delivery_settled", "accepted"), /decision is recorded: accepted/);
  assert.match(line("delivery_settled", "rejected"), /decision is recorded: rejected/);
  assert.match(line("packaging_failed"), /packaging failed[\s\S]*wao runs diagnose run_\S+/);
  assert.match(line("isolation_failed"), /isolation failed \(workdir_escape\)[\s\S]*wao runs diagnose run_\S+/);
  assert.match(line("no_delivery_requested"), /No delivery was requested[\s\S]*wao collect run_\S+/);
  for (const r of ["delivery_settled", "packaging_failed", "isolation_failed", "no_delivery_requested"]) {
    assert.match(line(r), /Verification passed is not acceptance/, `${r} 终行必须带该句`);
  }
  // 未收口的 reason 不是 settled_line 的合法输入 → 抛错（fail closed）。
  assert.throws(() => line("verification_pending"), /settled settlementReason/);
});

test("NEXT-03b (第 331a 批): worker_question——读问题 / 续接答复 / 覆盖已改路径 / 不走 --since-parent", () => {
  const mcp = buildNextStep({ surface: "mcp", situation: "worker_question" });
  assert.match(mcp, /run_collect/);
  assert.match(mcp, /run_continue/);
  assert.match(mcp, /must cover any changes the worker already left/i);
  assert.match(mcp, /inherit the parent contract or pass an explicit replacement/i);
  assert.match(mcp, /full candidate/i);
  assert.match(mcp, /not --since-parent/i);
  assert.match(mcp, /--since-parent is refused/i);
  assert.ok(mcp.length <= NEXT_STEP_MAX_LEN);

  const cli = buildNextStep({ surface: "cli", situation: "settled_line", runId: RUN_ID, settlementReason: "worker_question" });
  assert.match(cli, /Settled: worker stopped to ask the Lead/);
  assert.match(cli, /wao collect run_\S+/);
  assert.match(cli, /wao runs continue run_\S+ --prompt-file <FILE>/);
  assert.match(cli, /must cover existing changes/i);
  assert.match(cli, /inherit\/replace contract/i);
  assert.match(cli, /full candidate/i);
  assert.match(cli, /not --since-parent/i);
  assert.match(cli, /Verification passed is not acceptance/);
  assert.ok(cli.length <= NEXT_STEP_MAX_LEN);
  // 单一 nextStep：不建议 accept/reject 或直接关线。
  assert.ok(!/run_delivery_decide|\b(accept|reject)\b|lineage-close/i.test(mcp + "\n" + cli));
  // 提问轮的续接被拒兜底：指向回执 rejectionReason 与它的 nextStep；仅非 busy 且会话确不可续时才另派。
  for (const text of [mcp, cli, buildNextStep({ surface: "cli", situation: "worker_question", runId: RUN_ID })]) {
    assertQuestionRefusalGuidance(text);
  }
});

function assertQuestionRefusalGuidance(text) {
  assert.match(text, /rejectionReason/, "指出续接回执的具体原因字段");
  assert.match(text, /nextStep/, "指向回执的 nextStep");
  assert.match(text, /busy/, "区分 busy（不该立刻另派）");
  assert.doesNotMatch(text, /If the continuation is refused, dispatch a new run/, "不再无条件提示新派");
  assert.ok(text.length <= NEXT_STEP_MAX_LEN, `worker_question 文案在 480 内：${text.length}`);
}

test("NEXT-03c (第 331a 批续修): 普通 runs wait 遇 worker 提问终态——不说等收口，给读问题/答复（带续接被拒兜底）", () => {
  const plain = runWaitNextStep({ surface: "cli", terminal: true, vitalSignAgeMs: null, runId: RUN_ID, workerQuestion: true });
  assert.ok(!/wait to settlement/i.test(plain), `不得说等收口: ${plain}`);
  assert.match(plain, /worker stopped to ask the Lead/);
  assert.match(plain, new RegExp(`wao collect ${RUN_ID}`));
  assert.match(plain, new RegExp(`wao runs continue ${RUN_ID} --prompt-file <FILE>`));
  assertQuestionRefusalGuidance(plain);
  // 非提问终态照旧说等收口（GOLDEN 不变）。
  assert.equal(runWaitNextStep({ surface: "cli", terminal: true, vitalSignAgeMs: null, runId: RUN_ID }), GOLDEN.wait_terminal);
});

test("worker_question 提问兜底：四种提问渲染（含超长 runId 降级）都指向回执原因与 nextStep、排除 busy 才另派", () => {
  const all = [
    buildNextStep({ surface: "mcp", situation: "worker_question" }),
    buildNextStep({ surface: "cli", situation: "worker_question", runId: RUN_ID }),
    buildNextStep({ surface: "cli", situation: "settled_line", runId: RUN_ID, settlementReason: "worker_question" }),
    runWaitNextStep({ surface: "cli", terminal: true, vitalSignAgeMs: null, runId: RUN_ID, workerQuestion: true }),
  ];
  for (const text of all) assertQuestionRefusalGuidance(text);

  const longId = "run_" + "x".repeat(596);
  for (const text of [
    buildNextStep({ surface: "cli", situation: "worker_question", runId: longId }),
    buildNextStep({ surface: "cli", situation: "settled_line", runId: longId, settlementReason: "worker_question" }),
    runWaitNextStep({ surface: "cli", terminal: true, vitalSignAgeMs: null, runId: longId, workerQuestion: true }),
  ]) {
    assert.ok(text.length <= NEXT_STEP_MAX_LEN, `超长 id 降级后 ≤480：${text.length}`);
    assert.ok(text.includes("<runId>"), "超长 id 用占位渲染");
  }
});

test("diagnosisNextStep: provider_disconnect 按谱系/会审事实分流（能续才给续接；会审走 follows；其余新派）", () => {
  const base = (runId, extra = [], startedExtra = {}) => [
    { type: "run.started", runId, backend: "codex", ...startedExtra },
    { type: "run.error", runId, phase: "wait", error: "BYOK provider minimax_api upstream error: terminated" },
    { type: "run.state_change", runId, from: "running", to: "failed", reason: "backend_error" },
    ...extra,
  ];
  const call = (events, runId, surface) => diagnosisNextStep({ surface, events, runId, category: "provider_disconnect" });

  for (const surface of ["mcp", "cli"]) {
    const runId = "run_disc_cont";
    const firstTurn = base(runId, [{ type: "run.session_reuse", runId, mode: "run_lineage", turn: "first", rootRunId: runId }]);
    const resumeTurn = base(runId, [{ type: "run.session_reuse", runId, mode: "run_lineage", turn: "resume", rootRunId: "run_root", priorRunId: "run_prev" }]);
    assert.equal(call(firstTurn, runId, surface), PROVIDER_DISCONNECT_NEXT_STEP[surface]);
    assert.equal(call(resumeTurn, runId, surface), PROVIDER_DISCONNECT_NEXT_STEP[surface]);

    // 会审席两条判据：consult_lineage 复用模式、或 plan_review/delivery_review 任务类型（排除 retryOf / 续修继承）。
    for (const [extra, startedExtra] of [
      [[{ type: "run.session_reuse", runId, mode: "consult_lineage", turn: "first" }], {}],
      [[], { taskType: "plan_review" }],
      [[], { taskType: "delivery_review" }],
    ]) {
      const events = base(runId, extra, startedExtra);
      const text = call(events, runId, surface);
      assert.equal(text, PROVIDER_DISCONNECT_CONSULT_NEXT_STEP[surface]);
      assert.match(text, /follows/);
      assert.match(text, /下一轮会审/);
    }
    // retryOf 或 continuation 子运行继承 taskType 不算会审席：没有 run_lineage 就按"其余新派"。
    for (const [extra, startedExtra] of [
      [[], { taskType: "plan_review", retryOf: "run_old" }],
      [[{ type: "run.background_submitted", runId, continuation: true, parentRunId: "run_p" }], { taskType: "delivery_review" }],
    ]) {
      assert.equal(call(base(runId, extra, startedExtra), runId, surface), PROVIDER_DISCONNECT_NEW_RUN_NEXT_STEP[surface]);
    }

    // 没有续接谱系 / continuableOff / 崩溃重放过 / lead_workspace 普通复用：提示新派而非续接。
    for (const extra of [
      [],
      [{ type: "run.background_submitted", runId, continuableOff: "backend_unsupported" }],
      [{ type: "run.session_reuse", runId, mode: "run_lineage", turn: "first", rootRunId: runId }, { type: "run.rerun", runId }],
      [{ type: "run.session_reuse", runId, mode: "lead_workspace", turn: "resume" }],
      [{ type: "run.session_reuse", runId, mode: "run_lineage", turn: "resume", rootRunId: "run_root" }, { type: "run.lineage_closed", runId: "run_root" }],
    ]) {
      const text = call(base(runId, extra), runId, surface);
      assert.equal(text, PROVIDER_DISCONNECT_NEW_RUN_NEXT_STEP[surface]);
      assert.doesNotMatch(text, /可 .*续上/);
    }
  }
});

test("diagnosisNextStep: provider_capacity 续跑无新提交只在有父交付时提'上一次交付的提交'", () => {
  const runId = "run_cap_child";
  const rootId = "run_cap_parent";
  const make = (extra = []) => [
    { type: "run.started", runId },
    { type: "run.session_reuse", runId, mode: "run_lineage", turn: "resume", rootRunId: rootId, priorRunId: rootId },
    ...extra,
    { type: "run.error", runId, phase: "wait", error: "429 Too many requests" },
    { type: "run.state_change", runId, from: "running", to: "failed", reason: "backend_error" },
  ];
  for (const surface of ["mcp", "cli"]) {
    const withoutParent = diagnosisNextStep({ surface, events: make(), runId, category: "provider_capacity" });
    assert.equal(withoutParent, RESUMED_CAPACITY_NO_PARENT_NEXT_STEP);
    assert.ok(!withoutParent.includes("上一次交付的提交"));
    const withParent = diagnosisNextStep({
      surface,
      events: make([
        { type: "run.background_submitted", runId, continuation: true, parentRunId: rootId, rootRunId: rootId },
        { type: "run.delivery_created", runId: rootId, delivery: { deliveryCommit: "a".repeat(40) } },
      ]),
      runId,
      category: "provider_capacity",
    });
    assert.equal(withParent, RESUMED_CAPACITY_NEXT_STEP);
    assert.match(withParent, /上一次交付的提交/);
  }
  // 首派限流、续跑已有自己的新提交照旧返回 null。
  assert.equal(diagnosisNextStep({
    surface: "mcp",
    events: [{ type: "run.started", runId }, { type: "run.session_reuse", runId, mode: "run_lineage", turn: "first", rootRunId: runId }],
    runId,
    category: "provider_capacity",
  }), null);
  assert.equal(diagnosisNextStep({
    surface: "mcp",
    events: make([{ type: "run.delivery_created", runId, delivery: { deliveryCommit: "b".repeat(40) } }]),
    runId,
    category: "provider_capacity",
  }), null);
});

test("NEXT-04: 输入校验——未知 surface/situation 抛错；CLI 面缺 runId 抛错", () => {
  assert.throws(() => buildNextStep({ surface: "web", situation: "wait_terminal" }), /surface/);
  assert.throws(() => buildNextStep({ surface: "mcp", situation: "nope" }), /situation/);
  assert.throws(() => buildNextStep({ surface: "cli", situation: "wait_terminal", runId: "" }), /runId/);
  assert.throws(() => buildNextStep({ surface: "cli", situation: "wait_terminal" }), /runId/);
});

test("NEXT-05: 480 上限——正常输入全部在限内；超限抛错（超长 runId 触发守卫）", () => {
  // 所有情形 × 两面 × 大龄数字均在限内（新情形按各自需要的入参渲染；
  // 等待族五支（wait_*，119 续修 3 起）与等待器证明三支只有 CLI 面，
  // MCP 面必须拒绝）。
  const CLI_ONLY = new Set([
    "wait_vital_recent", "wait_vital_ageing", "wait_vital_quiet",
    "wait_vital_unobservable", "wait_terminal",
    "verifier_gone", "runner_gone", "runner_unproven",
  ]);
  for (const situation of NEXT_STEP_SITUATIONS) {
    for (const surface of ["mcp", "cli"]) {
      if (CLI_ONLY.has(situation) && surface === "mcp") {
        assert.throws(
          () => buildNextStep({ surface, situation }),
          /CLI-only/,
          `${situation} 在 MCP 面拒绝`,
        );
        continue;
      }
      const text = buildNextStep({
        surface,
        situation,
        runId: RUN_ID,
        vitalSignAgeMs: 6 * 60 * 60 * 1000,
        settlementReason: "delivery_settled",
        acceptanceStatus: null,
        ...(situation === "delivery_superseded" ? { supersededByRunId: RUN_ID } : {}),
        ...(situation === "consult_seats_running"
          ? { seatRunIds: [RUN_ID], consultId: "consult_20261029210000000abc123", seatCount: 1, nonTerminalSeatCount: 1 }
          : {}),
        // 第 265 批：续接拒绝的下一步需要闭集原因（父运行种类可缺）。
        ...(situation === "continuation_refused"
          ? { rejectionReason: "not_continuable", parentRunKind: "read_only" }
          : {}),
      });
      assert.ok(text.length <= NEXT_STEP_MAX_LEN, `${situation}/${surface}: ${text.length} > ${NEXT_STEP_MAX_LEN}`);
    }
  }
  // 守卫（b223 改降级）：CLI 模板内嵌 runId——超长 runId 使模板超限时不再抛错，
  // 改为占位 id 降级（NEXT-25 详钉）；id 之外的超长（如过长 suffix）照旧抛错
  //（NEXT-18 钉住）。
  // 第 136 批续修：MCP 面的 dispatch_accepted 内嵌 runId（CLI 半句）——半句放得下
  // 才加，超长 runId 不抛错（已经受理的派发不能变成报错）；MCP 写法本身恒在限内。
  // 不静默截断：返回的是完整的 MCP 写法，id 不被改写。
  const longIdDispatch = buildNextStep({ surface: "mcp", situation: "dispatch_accepted", runId: "r".repeat(400) });
  assert.equal(longIdDispatch,
    "Background run accepted. Before ending the turn, keep a wait attached: call run_await_result repeatedly with its default waitMs on this run until it settles.");
});

test("NEXT-06: 措辞纪律——无宿主名、不建议 accept/reject、不把体征说成推进/停止结论", () => {
  const hosts = ["claude-code", "claude-desktop", "antigravity", "codex", "zcode", "kimi-web", "kimi-code", "opencode", "dsh"];
  const samples = [
    // 119 续修 3：等待族五支只有 CLI 面（MCP 样本换成仍在 MCP 面渲染的情形）。
    runWaitNextStep({ surface: "cli", terminal: false, vitalSignAgeMs: 60_000, runId: RUN_ID }),
    runWaitNextStep({ surface: "cli", terminal: false, vitalSignAgeMs: 700_000, runId: RUN_ID }),
    runWaitNextStep({ surface: "cli", terminal: false, vitalSignAgeMs: 31 * 60_000, runId: RUN_ID }),
    runWaitNextStep({ surface: "cli", terminal: false, vitalSignAgeMs: null, runId: RUN_ID }),
    runWaitNextStep({ surface: "cli", terminal: true, vitalSignAgeMs: null, runId: RUN_ID }),
    buildNextStep({ surface: "mcp", situation: "delivery_unsettled" }),
    buildNextStep({ surface: "mcp", situation: "attention" }),
    buildNextStep({ surface: "cli", situation: "attention", runId: RUN_ID }),
    buildNextStep({ surface: "mcp", situation: "dispatch_accepted", runId: RUN_ID }),
    buildNextStep({
      surface: "mcp", situation: "consult_seats_running",
      seatCount: 1, nonTerminalSeatCount: 1, consultId: "consult_20261029210000000abc123",
    }),
    buildNextStep({ surface: "cli", situation: "settled_line", runId: RUN_ID, settlementReason: "delivery_settled" }),
    // 决定 0112：可续提示四句（两面 × 未决定/已拒收）。
    buildNextStep({ surface: "mcp", situation: "delivery_continuable", acceptanceStatus: null }),
    buildNextStep({ surface: "mcp", situation: "delivery_continuable", acceptanceStatus: "rejected" }),
    buildNextStep({ surface: "cli", situation: "delivery_continuable", runId: RUN_ID, acceptanceStatus: null }),
    buildNextStep({ surface: "cli", situation: "delivery_continuable", runId: RUN_ID, acceptanceStatus: "rejected" }),
    // 第 120 批：被取代的一面一句。
    buildNextStep({ surface: "mcp", situation: "delivery_superseded", supersededByRunId: "run_20261029210000000child01" }),
  ];
  for (const text of samples) {
    for (const host of hosts) {
      assert.ok(!text.includes(host), `nextStep 不得出现宿主名 ${host}: ${text}`);
    }
    assert.ok(!/run_delivery_decide|\b(accept|accepts|reject|rejects)\b/i.test(text),
      `nextStep 不建议 accept/reject: ${text}`);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 决定 0096：两个新情形——verifier_gone（CLI 面）与 consult_seats_running
//（MCP 面不落席位 id，只在第 136 批补的 CLI 命令半句里带 consultId；CLI 面列
// runId，超长时改用不列 runId 的版本）。
// ═══════════════════════════════════════════════════════════════════════════

test("NEXT-07: verifier_gone——只有 CLI 面；按 acceptanceStatus 两支，均 ≤480", () => {
  const pending = buildNextStep({
    surface: "cli", situation: "verifier_gone", runId: RUN_ID, acceptanceStatus: "pending",
  });
  assert.match(pending, /Its verification will not finish\. Reject it while it is pending: wao runs delivery run_\S+ --reject --reason-file <FILE>\./);
  assert.match(pending, /adopt the delivery commit by hand under the adoption protocol \(wao manual delivery "验证失败采纳协议"\); wao runs delivery run_\S+ shows the commit\./);
  assert.ok(pending.length <= NEXT_STEP_MAX_LEN, `${pending.length}`);

  const rejected = buildNextStep({
    surface: "cli", situation: "verifier_gone", runId: RUN_ID, acceptanceStatus: "rejected",
  });
  assert.match(rejected, /already rejected; nothing is left to wait for/);
  assert.match(rejected, /adopt the delivery commit by hand under the adoption protocol/);
  assert.ok(!rejected.includes("--reject"), "已拒收不再建议拒收");
  assert.ok(rejected.length <= NEXT_STEP_MAX_LEN, `${rejected.length}`);

  assert.throws(
    () => buildNextStep({ surface: "mcp", situation: "verifier_gone" }),
    /CLI-only/,
    "MCP 面没有这项证明，也就没有这条 nextStep",
  );
  assert.throws(
    () => buildNextStep({ surface: "cli", situation: "verifier_gone" }),
    /runId/,
    "CLI 面仍需 runId 渲染命令",
  );
});

test("NEXT-08: consult_seats_running——MCP 面不落席位 id、只在 CLI 命令里带 consultId；CLI 面列 runId 并带 consultId", () => {
  const consultId = "consult_20261029210000000abc123";
  const mcp = buildNextStep({
    surface: "mcp", situation: "consult_seats_running", seatCount: 5, nonTerminalSeatCount: 3, consultId,
  });
  assert.match(mcp, /^3 of 5 seats are not terminal yet\./);
  assert.match(mcp, /call run_await_result repeatedly with its default waitMs/);
  assert.ok(!mcp.includes("270000"), "TD-364：不写 waitMs 上限数字");
  assert.match(mcp, /seats\[\]\.runId/);
  assert.match(mcp, /re-read this consult with run_consult and its consultId\./);
  // 第 136 批：MCP 写法在前、CLI 写法在后——宿主有后台命令行时一条命令等全部席位。
  assert.match(mcp, new RegExp(
    ` If your host has a background shell, you can instead run wao consult wait ${consultId} --until-settled there; one command waits for all seats\\.$`));
  assert.ok(!mcp.includes(RUN_ID), "MCP 面不落席位 runId");
  assert.equal(mcp.split(consultId).length - 1, 1, "consultId 只出现在那条 CLI 命令里");
  assert.ok(mcp.length <= NEXT_STEP_MAX_LEN);

  const cli = buildNextStep({
    surface: "cli", situation: "consult_seats_running", seatRunIds: [RUN_ID], consultId,
  });
  assert.match(cli, new RegExp(`Seats not terminal yet: ${RUN_ID}\\.`));
  assert.match(cli, new RegExp(`wao consult wait ${consultId} --until-settled`), "CLI 面指向整场收口等待（consult wait --until-settled）");
  assert.ok(!cli.includes("wao runs wait"), "CLI 面不再让 Lead 逐席 runs wait");
  assert.match(cli, /in the background if your host notifies you when background commands finish; otherwise in the foreground/);
  assert.match(cli, new RegExp(`re-read with wao consult show ${consultId}\\.$`));
  assert.ok(cli.includes(RUN_ID) && cli.includes(consultId), "CLI 面列 runId 与 consultId");
  assert.ok(cli.length <= NEXT_STEP_MAX_LEN);
});

test("NEXT-09: consult_seats_running CLI 超长回退——8 席不列 runId（文本/JSON 两种说法），仍 ≤480", () => {
  const consultId = "consult_20261029210000000abc123";
  const runIds = Array.from({ length: 8 }, (_, i) => `run_2026102921000000${i}nextstp`);
  const listed = buildNextStep({
    surface: "cli", situation: "consult_seats_running", seatRunIds: runIds, consultId,
  });
  assert.ok(listed.length <= NEXT_STEP_MAX_LEN, `列 runId 的版本也必须在限内或回退：${listed.length}`);

  const text = buildNextStep({
    surface: "cli", situation: "consult_seats_running", seatRunIds: runIds, consultId, cliJson: false,
  });
  assert.match(text, /^Seats not terminal yet \(listed above\)\./);
  for (const runId of runIds) assert.ok(!text.includes(runId), `文本回退不列 runId: ${runId}`);
  assert.ok(text.includes(consultId), "仍指出重读命令");
  assert.ok(text.length <= NEXT_STEP_MAX_LEN, `${text.length}`);

  const json = buildNextStep({
    surface: "cli", situation: "consult_seats_running", seatRunIds: runIds, consultId, cliJson: true,
  });
  assert.match(json, /^Seats not terminal yet \(see seats\[\]\.runId\)\./);
  for (const runId of runIds) assert.ok(!json.includes(runId), `JSON 回退不列 runId: ${runId}`);
  assert.ok(json.length <= NEXT_STEP_MAX_LEN, `${json.length}`);

  // 入参校验：CLI 面必须给非空 seatRunIds 与 consultId；MCP 面必须给计数。
  assert.throws(
    () => buildNextStep({ surface: "cli", situation: "consult_seats_running", consultId }),
    /seatRunIds/,
  );
  assert.throws(
    () => buildNextStep({ surface: "cli", situation: "consult_seats_running", seatRunIds: [RUN_ID] }),
    /consultId/,
  );
  assert.throws(
    () => buildNextStep({ surface: "mcp", situation: "consult_seats_running", seatCount: 5 }),
    /seatCount and nonTerminalSeatCount/,
  );
  // 第 136 批：MCP 面靠 consultId 渲染 CLI 命令——计数齐全但缺 consultId 抛错。
  assert.throws(
    () => buildNextStep({ surface: "mcp", situation: "consult_seats_running", seatCount: 5, nonTerminalSeatCount: 1 }),
    /consultId/,
  );
  // MCP 面的 dispatch_accepted 靠 runId 渲染 CLI 命令——缺 runId 抛错。
  assert.throws(
    () => buildNextStep({ surface: "mcp", situation: "dispatch_accepted" }),
    /runId/,
  );
});

// ═══════════════════════════════════════════════════════════════════════════
// 决定 0112：delivery_continuable——收口且未采纳的可续交付提示（MCP 面与 CLI
// --until-settled 收口终行各自渲染；acceptanceStatus 只有 null 与 "rejected"）。
// ═══════════════════════════════════════════════════════════════════════════

test("NEXT-10: delivery_continuable——两面 × 未决定/已拒收四句；acceptanceStatus 闭集；长度", () => {
  assert.ok(NEXT_STEP_SITUATIONS.includes("delivery_continuable"), "新情形进闭集");

  // MCP 未决定：不含 runId，说"未采纳 + 已采纳不可续"（谱系措辞：子运行自己
  // 不是带 continuable 派发的，它所在的谱系才是）。
  const mcpUndecided = buildNextStep({ surface: "mcp", situation: "delivery_continuable", acceptanceStatus: null });
  assert.match(mcpUndecided, /^Delivery settled\. Its lineage was dispatched continuable and it is not accepted: for a narrow fix, run_continue can resume the same worker conversation with its context loaded; it checks eligibility before changing anything\. Verification passed is not acceptance\.$/);
  assert.ok(!mcpUndecided.includes(RUN_ID), "MCP 面不含 runId");

  // MCP 已拒收：拒收版，不再说"未采纳"。
  const mcpRejected = buildNextStep({ surface: "mcp", situation: "delivery_continuable", acceptanceStatus: "rejected" });
  assert.match(mcpRejected, /^Delivery settled; the Lead decision is recorded: rejected\. Its lineage was dispatched continuable: for a narrow fix, run_continue can resume the same worker conversation with its context loaded; it checks eligibility before changing anything\. Verification passed is not acceptance\.$/);

  // CLI 未决定：带 runId（审查命令 + 续修命令）。第 136 批续修：审查命令让模板
  // 长了 13 字符，别处改短 28 字符——同一长度的 runId 不比改动前更早触顶。
  // 第 137a 批：续修写 CLI 命令 wao runs continue（CLI 有入口了，不再点名 MCP 工具）。
  const cliUndecided = buildNextStep({ surface: "cli", situation: "delivery_continuable", runId: RUN_ID, acceptanceStatus: null });
  assert.equal(cliUndecided,
    `Settled. Delivery awaits the Lead's review: wao runs delivery review ${RUN_ID} --all. Its lineage was dispatched continuable: for a narrow fix, wao runs continue ${RUN_ID} --prompt-file <FILE> can resume the same worker conversation; it checks eligibility first. Verification passed is not acceptance.`);
  // 76 字符的可续 runId（会审 sol 用 65 字符复现了触顶：改动前 469、改审查命令后
  // 482）——现在整句仍在限内；再长仍照旧抛错（不改上限、不截断 id）。
  const id76 = "run_" + "y".repeat(72);
  const fits76 = buildNextStep({ surface: "cli", situation: "delivery_continuable", runId: id76, acceptanceStatus: null });
  assert.ok(fits76.length <= NEXT_STEP_MAX_LEN, `${fits76.length} > ${NEXT_STEP_MAX_LEN}`);
  assert.ok(fits76.includes(`wao runs delivery review ${id76} --all.`));
  // 第 242a 批起这句话短了 43 字符（"已收下的交付不能续接"不再是事实，见 TD-422）：
  // 77/78 字符的 runId 现在整句仍放得下，不再触顶；更长的仍走占位 id 降级（边界详钉见 NEXT-26）。
  const id77 = "run_" + "y".repeat(73);
  assert.ok(buildNextStep({ surface: "cli", situation: "delivery_continuable", runId: id77, acceptanceStatus: null }).length <= NEXT_STEP_MAX_LEN);
  const id78 = buildNextStep({ surface: "cli", situation: "delivery_continuable", runId: "run_" + "y".repeat(74), acceptanceStatus: null });
  assert.ok(id78.length <= NEXT_STEP_MAX_LEN, `78 字符 runId 放不下：${id78.length}`);
  assert.ok(!id78.startsWith(LONG_ID_NOTICE), "78 字符不再触顶");
  const idLong = buildNextStep({ surface: "cli", situation: "delivery_continuable", runId: "run_" + "y".repeat(196), acceptanceStatus: null });
  assert.ok(idLong.length <= NEXT_STEP_MAX_LEN, `超长 runId 降级后仍超限：${idLong.length}`);
  assert.ok(idLong.startsWith(LONG_ID_NOTICE) && idLong.includes("<runId>"));

  // CLI 已拒收（第 137a 批：续修同样写 CLI 命令）。
  const cliRejected = buildNextStep({ surface: "cli", situation: "delivery_continuable", runId: RUN_ID, acceptanceStatus: "rejected" });
  assert.match(cliRejected, new RegExp(`^Settled\\. The Lead decision is recorded: rejected\\. Its lineage was dispatched continuable: for a narrow fix, wao runs continue ${RUN_ID} --prompt-file <FILE> can resume the same worker conversation; it checks eligibility before changing anything\\. Verification passed is not acceptance\\.$`));

  for (const text of [mcpUndecided, mcpRejected, cliUndecided, cliRejected]) {
    assert.ok(text.length <= NEXT_STEP_MAX_LEN, `${text.length} > ${NEXT_STEP_MAX_LEN}`);
  }

  // acceptanceStatus 闭集：只接受 null / "rejected"；服务侧的 "pending"（未决定）
  // 与 "accepted" 都必须由调用方转换/排除——这里直接抛错。
  assert.throws(
    () => buildNextStep({ surface: "mcp", situation: "delivery_continuable", acceptanceStatus: "pending" }),
    /null or "rejected"/,
  );
  assert.throws(
    () => buildNextStep({ surface: "mcp", situation: "delivery_continuable", acceptanceStatus: "accepted" }),
    /null or "rejected"/,
  );
  // CLI 面仍需 runId 渲染命令。
  assert.throws(
    () => buildNextStep({ surface: "cli", situation: "delivery_continuable", acceptanceStatus: null }),
    /runId/,
  );
});

// b197：运行以 completed_empty 收口（worker 没产出任何模型输出）时，可续提示
// 不再建议续接同一会话——改为陈述空完成事实，并指出可另起一次派发（从父交付
// 提交起步）。两面各自成句；只有显式 completedEmpty: true 才走这一支。
test("NEXT-10b (b197): delivery_continuable + completedEmpty——两面说空完成事实、不再提示续接", () => {
  const cli = buildNextStep({
    surface: "cli", situation: "delivery_continuable", runId: RUN_ID, acceptanceStatus: null, completedEmpty: true,
  });
  assert.equal(cli,
    `Settled. Delivery awaits the Lead's review: wao runs delivery review ${RUN_ID} --all. The run's completion was empty (completed_empty): the worker produced no model output, so any delivery from this run carries no new work. If more work is needed, dispatch a new run from the parent delivery commit. Verification passed is not acceptance.`);
  const mcp = buildNextStep({
    surface: "mcp", situation: "delivery_continuable", acceptanceStatus: null, completedEmpty: true,
  });
  assert.equal(mcp,
    "Delivery settled. The run's completion was empty (completed_empty): the worker produced no model output, so any delivery from this run carries no new work. If more work is needed, dispatch a new run from the parent delivery commit. Verification passed is not acceptance.");

  for (const text of [cli, mcp]) {
    // 事实：空完成 + 交付不携带新工作 + 另起派发的出路。
    assert.match(text, /completion was empty \(completed_empty\)/);
    assert.match(text, /produced no model output/);
    assert.match(text, /carries no new work/);
    assert.match(text, /dispatch a new run from the parent delivery commit/);
    // 不再建议续接同一会话（两面都不点名 run_continue / wao runs continue）。
    assert.ok(!/run_continue|wao runs continue/.test(text), `不建议续接同一会话：${text}`);
    // 措辞纪律（与 NEXT-06 同一组）：不带宿主名、不建议 accept/reject。
    for (const host of ["claude-code", "claude-desktop", "antigravity", "codex", "zcode", "kimi-web", "kimi-code", "opencode", "dsh"]) {
      assert.ok(!text.includes(host), `不得出现宿主名 ${host}: ${text}`);
    }
    assert.ok(!/run_delivery_decide|\b(accept|accepts|reject|rejects)\b/i.test(text), `不建议 accept/reject: ${text}`);
    assert.ok(text.length <= NEXT_STEP_MAX_LEN, `${text.length} > ${NEXT_STEP_MAX_LEN}`);
  }
  // MCP 面不落 id；CLI 面只在这一条真实 runId 的命令里出现。
  assert.ok(!mcp.includes(RUN_ID), "MCP 面不含 runId");
  assert.equal(cli.split(RUN_ID).length - 1, 1, "runId 只出现在审查命令里");
  // 模板比可续提示短：更长的 id 也放得下；b223 起超长 id 降级（不截断、不抛错）。
  const id120 = "run_" + "y".repeat(116);
  assert.ok(buildNextStep({
    surface: "cli", situation: "delivery_continuable", runId: id120, acceptanceStatus: null, completedEmpty: true,
  }).length <= NEXT_STEP_MAX_LEN);
  const degradedEmpty = buildNextStep({
    surface: "cli", situation: "delivery_continuable", runId: "r".repeat(400), acceptanceStatus: null, completedEmpty: true,
  });
  assert.ok(degradedEmpty.length <= NEXT_STEP_MAX_LEN);
  assert.ok(degradedEmpty.startsWith(LONG_ID_NOTICE) && degradedEmpty.includes("<runId>"));
  // 只有显式 true 才改口；false / 其它值走既有可续文案（逐字不变，见 NEXT-10）。
  for (const flag of [false, undefined, "true"]) {
    const unchanged = buildNextStep({
      surface: "cli", situation: "delivery_continuable", runId: RUN_ID, acceptanceStatus: null,
      ...(flag === undefined ? {} : { completedEmpty: flag }),
    });
    assert.ok(unchanged.includes(`wao runs continue ${RUN_ID} --prompt-file <FILE>`), `completedEmpty=${JSON.stringify(flag)} 不改口`);
    assert.ok(!unchanged.includes("completed_empty"));
  }
});

// 第 83 批 B：runner_gone——非终态运行已无 runner 进程（CLI 面）。出口是
// settle（先 dry-run 看门、--apply 才写，记 failed / process_missing）或 stop，
// 只在 Lead 决定时用；交付请求过的运行，工作树里未提交的改动仍在，先看再定。
test("NEXT-11: runner_gone——只有 CLI 面；含 settle/stop 出口与 worktree 提醒，≤480", () => {
  const text = buildNextStep({ surface: "cli", situation: "runner_gone", runId: RUN_ID });
  assert.match(text, new RegExp(`^Nothing on this machine can still drive this run\\. The exits are wao runs settle --run-id ${RUN_ID} --reason-file <FILE> \\(the dry run lists the gate facts first; --apply writes them, recording failed / process_missing\\) or wao stop — only on an explicit Lead decision\\.`));
  assert.match(text, /If a delivery was requested, uncommitted changes may still be in the worktree: inspect them before deciding\.$/);
  assert.ok(text.length <= NEXT_STEP_MAX_LEN, `${text.length} > ${NEXT_STEP_MAX_LEN}`);
  // 措辞纪律：不建议 accept/reject，不出现宿主名。
  assert.ok(!/accept|reject/i.test(text), "不建议采纳/拒收");
  // MCP 面拒绝（CLI-only 情形——证明只在 CLI 等待器里做）。
  assert.throws(
    () => buildNextStep({ surface: "mcp", situation: "runner_gone" }),
    /CLI-only/,
  );
  // CLI 面仍需 runId 渲染命令。
  assert.throws(
    () => buildNextStep({ surface: "cli", situation: "runner_gone" }),
    /runId/,
  );
});

// ═══════════════════════════════════════════════════════════════════════════
// B91：verifier_gone 按 terminalState 分支——终态 failed（只有重新打包的交付
// 走到这里）且未决定时渲染指向 `wao runs delivery repackage` 的新文案（第 137a 批
// 起 CLI 面写 CLI 命令）；completed
// 形状与已拒收文案逐字不变。仍只有 CLI 面、仍 ≤480。
// ═══════════════════════════════════════════════════════════════════════════

test("NEXT-12 (B91): verifier_gone 的 terminalState 分支——failed 未决定的新文案；completed 两支逐字不变", () => {
  // 终态 failed、未决定：新文案（再跑一次验证 + pending 拒收出口）。第 137a 批：
  // CLI 面写 CLI 命令 wao runs delivery repackage（它有了入口），不再点名 MCP 工具。
  // 续修 1（会审 kimi、sol）：带 --cwd <workspace root> 占位（照抄到另一棵工作树的
  // 交付不会被归属门拒绝）；句中只出现一次真实 runId（拒收命令里），重新打包命令用
  // <runId> 占位——runId 触顶长度回到不少于改前的 182（见 NEXT-20）。
  const failed = buildNextStep({
    surface: "cli", situation: "verifier_gone", runId: RUN_ID,
    acceptanceStatus: "pending", terminalState: "failed",
  });
  assert.match(failed, /^Its verification is no longer running\. Call wao runs delivery repackage <runId> --allowed-path <path>\.\.\. --cwd <workspace root> \(the same allowed paths\) to re-run the verification without creating a second commit\. Or reject it while it is pending: wao runs delivery run_\S+ --reject --reason-file <FILE>\.$/);
  assert.ok(failed.length <= NEXT_STEP_MAX_LEN, `${failed.length}`);

  // completed、未决定：旧文案逐字不变（terminalState 缺省即 completed 形状）。
  const completedPending = buildNextStep({
    surface: "cli", situation: "verifier_gone", runId: RUN_ID, acceptanceStatus: "pending",
  });
  assert.match(completedPending, /^Its verification will not finish\. Reject it while it is pending: wao runs delivery run_\S+ --reject --reason-file <FILE>\./);
  assert.ok(!/repackage/.test(completedPending), "completed 形状不指向 repackage");

  // 已拒收：failed 与 completed 同用现有 rejected 文案（已有决定后 repackage 会拒绝）。
  const rejectedFailed = buildNextStep({
    surface: "cli", situation: "verifier_gone", runId: RUN_ID,
    acceptanceStatus: "rejected", terminalState: "failed",
  });
  const rejectedCompleted = buildNextStep({
    surface: "cli", situation: "verifier_gone", runId: RUN_ID,
    acceptanceStatus: "rejected",
  });
  assert.match(rejectedFailed, /already rejected; nothing is left to wait for/);
  assert.equal(rejectedFailed, rejectedCompleted, "已拒收两条形状同文案");
  assert.ok(!/repackage/.test(rejectedFailed), "已拒收不再指向 repackage");

  // 仍只有 CLI 面。
  assert.throws(() => buildNextStep({ surface: "mcp", situation: "verifier_gone", terminalState: "failed" }), /CLI-only/);
});

// ═══════════════════════════════════════════════════════════════════════════
// 第 107 批：runner_unproven——证明不了 runner 已不在（静默满 30 分钟 + 未知类
// 拒绝，退出码 5）。先看状态、再干跑 settle 看门事实（不写任何东西）；停/结算/
// 重挂都归 Lead。只有 CLI 面。
// ═══════════════════════════════════════════════════════════════════════════

test("NEXT-13: runner_unproven——只有 CLI 面；先 status 再干跑 settle，出口归 Lead，≤480", () => {
  assert.ok(NEXT_STEP_SITUATIONS.includes("runner_unproven"), "新情形进闭集");
  // 第 137a 批：续修写 CLI 命令 wao runs continue；命令比工具名长，同句别处改短
  // （"to see … (it writes nothing)" → "for … (writes nothing)"、"The Lead then
  // decides" → "The Lead decides"、"attach the wait again" → "re-attach the wait"）。
  const text = buildNextStep({ surface: "cli", situation: "runner_unproven", runId: RUN_ID });
  assert.match(text, new RegExp(`^The runner's absence cannot be proven, so the run may still change\\. First check wao status ${RUN_ID}, then dry-run wao runs settle --run-id ${RUN_ID} --reason-file <FILE> for the gate facts \\(writes nothing\\)\\.`));
  assert.match(text, new RegExp(`The Lead decides: stop it \\(wao stop with the --observed-seq from status and a reason; then a continuable lineage can resume via wao runs continue <runId> --prompt-file <FILE>\\), settle it, or re-attach the wait\\.$`));
  assert.ok(text.length <= NEXT_STEP_MAX_LEN, `${text.length} > ${NEXT_STEP_MAX_LEN}`);
  // 第 137a 批：runId 触顶长度不短于改前（39 字符；runId 在句中出现两次）。
  const id39 = "run_" + "y".repeat(35);
  assert.ok(buildNextStep({ surface: "cli", situation: "runner_unproven", runId: id39 }).length <= NEXT_STEP_MAX_LEN);
  // 措辞纪律：不断言 runner 已死、不说等待不会改变事实；不建议 accept/reject。
  assert.ok(!/gone|dead|will not change/i.test(text), "不断言已死/等待无效");
  assert.ok(!/run_delivery_decide|\b(accept|accepts|reject|rejects)\b/i.test(text), "不建议 accept/reject");
  // MCP 面拒绝（CLI-only 情形——报警等待器只在 CLI 面）。
  assert.throws(
    () => buildNextStep({ surface: "mcp", situation: "runner_unproven" }),
    /CLI-only/,
  );
  // CLI 面仍需 runId 渲染命令。
  assert.throws(
    () => buildNextStep({ surface: "cli", situation: "runner_unproven" }),
    /runId/,
  );
  // 超长 runId 不再触发上限守卫——b223 起降级（占位 id，模板内嵌两次 runId 与
  // 既有 <runId> 占位同形；详钉见 NEXT-25/26）。
  const degradedUnproven = buildNextStep({ surface: "cli", situation: "runner_unproven", runId: "r".repeat(240) });
  assert.ok(degradedUnproven.length <= NEXT_STEP_MAX_LEN);
  assert.ok(degradedUnproven.startsWith(LONG_ID_NOTICE) && degradedUnproven.includes("<runId>"));
});

// ═══════════════════════════════════════════════════════════════════════════
// 第 120 批：delivery_superseded——收口的交付已有被采纳的后代（派生事实）。
// 两面同一句：只说"已有被采纳的后代 <runId>、这里无需裁决"，不说祖先已被
// 采纳/已合入/已回收，也不再提示 run_delivery review 或 run_continue。
// ═══════════════════════════════════════════════════════════════════════════

test("NEXT-14: delivery_superseded——两面同一句、点名被采纳的后代、不给 review/续修提示", () => {
  assert.ok(NEXT_STEP_SITUATIONS.includes("delivery_superseded"), "新情形进闭集");
  const DESCENDANT = "run_20261029210000000child01";
  const mcp = buildNextStep({
    surface: "mcp", situation: "delivery_superseded", supersededByRunId: DESCENDANT,
  });
  const cli = buildNextStep({
    surface: "cli", situation: "delivery_superseded", runId: RUN_ID, supersededByRunId: DESCENDANT,
  });
  assert.equal(mcp, cli, "两面同一句（不渲染 CLI 命令，故无需区分）");
  assert.equal(mcp,
    `Settled. A descendant of this run was already accepted (${DESCENDANT}); no Lead decision is needed here.`);
  assert.ok(mcp.includes(DESCENDANT), "点名被采纳的后代");
  assert.ok(!mcp.includes(RUN_ID), "不说本 run 的 runId");
  assert.ok(!/awaits the Lead's review/.test(mcp), "不再说等 Lead 裁决");
  assert.ok(!/run_continue|wao runs delivery/.test(mcp), "不给续修/再审查提示");
  assert.ok(!/merged|reclaimed|landed|adopted/i.test(mcp), "不说已合入/已回收/已采纳");
  assert.ok(mcp.length <= NEXT_STEP_MAX_LEN, `${mcp.length}`);

  // 必须点名那个后代（缺/空 fail closed）。
  assert.throws(() => buildNextStep({ surface: "mcp", situation: "delivery_superseded" }), /supersededByRunId/);
  assert.throws(
    () => buildNextStep({ surface: "cli", situation: "delivery_superseded", runId: RUN_ID, supersededByRunId: "" }),
    /supersededByRunId/,
  );
  // CLI 面仍需 runId 渲染（既有合同不变）。
  assert.throws(() => buildNextStep({ surface: "cli", situation: "delivery_superseded", supersededByRunId: DESCENDANT }), /runId/);
  // 超长后代 runId 不再抛错——b223 起单独降级：省略后代 id、改说太长已省略，
  // 不给可照抄的命令、不出现占位 <runId>（详钉见 NEXT-25）。
  const degradedSuperseded = buildNextStep({
    surface: "mcp", situation: "delivery_superseded", supersededByRunId: "r".repeat(500),
  });
  assert.ok(degradedSuperseded.length <= NEXT_STEP_MAX_LEN);
  assert.ok(!degradedSuperseded.includes("r".repeat(500)));
});

// ═══════════════════════════════════════════════════════════════════════════
// 第 136 批续修：MCP 面的 CLI 半句只在**最终上线的整句**（含调用方追加的后缀）
// 不超上限时才加，放不下就不加——合法的长 id 不能让已经受理的结果变成报错
//（派发已调用、续修已受理、会审记录已读到）。MCP 写法与后缀照旧；不改上限、
// 不截断 id。
// ═══════════════════════════════════════════════════════════════════════════

const DISPATCH_BASE = "Background run accepted. Before ending the turn, keep a wait attached: call run_await_result repeatedly with its default waitMs on this run until it settles.";
const ADVISORIES_SUFFIX = " Review contractAdvisories in this receipt first; stop and re-dispatch if needed.";
const INHERITED_SUFFIX = " Delivery contract inherited from the parent run.";
const dispatchCliClause = (runId) =>
  ` If your host has a background shell, you can instead run wao runs wait ${runId} --until-settled there; one command waits until settlement.`;

const ofLength = (prefix, total, filler) => prefix + filler.repeat(total - prefix.length);
const dispatchMcp = (runId, suffix) => buildNextStep({ surface: "mcp", situation: "dispatch_accepted", runId, suffix });

test("NEXT-15: MCP 派发/续修——CLI 半句按整句（含后缀）定去留；长 runId 不抛错", () => {
  // 短 id：半句与合同提醒后缀都放得下——顺序仍是 MCP 写法、CLI 半句、后缀。
  assert.equal(dispatchMcp(RUN_ID, ADVISORIES_SUFFIX), DISPATCH_BASE + dispatchCliClause(RUN_ID) + ADVISORIES_SUFFIX);

  // 边界（合同提醒后缀 81 字符）：111 字符恰好放得下（整句 480），112 字符就放不下。
  const id111 = ofLength("run_", 111, "x");
  const fits111 = dispatchMcp(id111, ADVISORIES_SUFFIX);
  assert.equal(fits111, DISPATCH_BASE + dispatchCliClause(id111) + ADVISORIES_SUFFIX);
  assert.equal(fits111.length, NEXT_STEP_MAX_LEN);
  const id112 = ofLength("run_", 112, "x");
  assert.equal(dispatchMcp(id112, ADVISORIES_SUFFIX), DISPATCH_BASE + ADVISORIES_SUFFIX, "放不下就不加 CLI 半句");
  // 同一个 112 字符 id、没有后缀时放得下——半句的去留看的是整句，不是半句本身。
  assert.equal(dispatchMcp(id112), DISPATCH_BASE + dispatchCliClause(id112));

  // 120 字符（会审 kimi 复现的长度：旧实现先渲染半句得 408、再拼后缀成 489）：
  // 现在一起算——整句 489 放不下，不加半句，MCP 写法与后缀照旧。
  const id120 = ofLength("run_", 120, "x");
  assert.equal(dispatchMcp(id120, ADVISORIES_SUFFIX), DISPATCH_BASE + ADVISORIES_SUFFIX);

  // 150 字符 + 合同提醒后缀：同样不加；整句 ≤ 480。
  const id150 = ofLength("run_", 150, "x");
  const dropped = dispatchMcp(id150, ADVISORIES_SUFFIX);
  assert.equal(dropped, DISPATCH_BASE + ADVISORIES_SUFFIX);
  assert.ok(!dropped.includes("wao runs wait"), "放不下就不加 CLI 半句");
  assert.ok(dropped.length <= NEXT_STEP_MAX_LEN, `${dropped.length}`);
  // 150 字符 + 续修的继承后缀（51 字符）：整句 489，同样不加；141 字符恰好放得下。
  assert.equal(dispatchMcp(id150, INHERITED_SUFFIX), DISPATCH_BASE + INHERITED_SUFFIX);
  const id141 = ofLength("run_", 141, "x");
  assert.equal(dispatchMcp(id141, INHERITED_SUFFIX), DISPATCH_BASE + dispatchCliClause(id141) + INHERITED_SUFFIX);
  // 同一个 150 字符 id、没有后缀时放得下（438）。
  assert.equal(dispatchMcp(id150), DISPATCH_BASE + dispatchCliClause(id150));

  // 后缀只接受字符串（实现错误响亮失败）。
  assert.throws(() => dispatchMcp(RUN_ID, 42), /suffix/);
});

test("NEXT-16: MCP 会审——128 字符 consultId（入参 schema 上限）不抛错；CLI 半句放不下就不加", () => {
  const base = "1 of 2 seats are not terminal yet. Before ending the turn, keep a wait attached: call run_await_result repeatedly with its default waitMs on each such seat's runId (seats[].runId) until it is terminal, then re-read this consult with run_consult and its consultId.";
  const id128 = "consult_" + "c".repeat(120);
  assert.equal(id128.length, 128);
  const long = buildNextStep({
    surface: "mcp", situation: "consult_seats_running", seatCount: 2, nonTerminalSeatCount: 1, consultId: id128,
  });
  assert.equal(long, base, "放不下就不加 CLI 半句——MCP 写法照旧");
  assert.ok(long.length <= NEXT_STEP_MAX_LEN, `${long.length}`);
  // 98 字符（会审复现区间的下沿）同样放不下；31 字符的真实 id 放得下。
  const id98 = "consult_" + "c".repeat(90);
  assert.equal(buildNextStep({
    surface: "mcp", situation: "consult_seats_running", seatCount: 2, nonTerminalSeatCount: 1, consultId: id98,
  }), base);
  const real = "consult_20261030071437756abc123";
  assert.equal(buildNextStep({
    surface: "mcp", situation: "consult_seats_running", seatCount: 2, nonTerminalSeatCount: 1, consultId: real,
  }), `${base} If your host has a background shell, you can instead run wao consult wait ${real} --until-settled there; one command waits for all seats.`);
});

// ═══════════════════════════════════════════════════════════════════════════
// 第 137a 批：CLI 有了 continue / delivery repackage 入口——CLI 面一律写 CLI
// 命令、不再点名 MCP 工具；MCP 面照旧写工具名。
// ═══════════════════════════════════════════════════════════════════════════

test("NEXT-17: CLI 面不点名 MCP 工具（可续收口两支、verifier_gone 的 failed 支、runner_unproven）；MCP 面照旧写工具名", () => {
  const cliTexts = [
    buildNextStep({ surface: "cli", situation: "delivery_continuable", runId: RUN_ID, acceptanceStatus: null }),
    buildNextStep({ surface: "cli", situation: "delivery_continuable", runId: RUN_ID, acceptanceStatus: "rejected" }),
    buildNextStep({ surface: "cli", situation: "verifier_gone", runId: RUN_ID, acceptanceStatus: "pending", terminalState: "failed" }),
    buildNextStep({ surface: "cli", situation: "runner_unproven", runId: RUN_ID }),
  ];
  for (const text of cliTexts) {
    assert.ok(!/MCP tool|run_continue|run_delivery_repackage/.test(text), `CLI 面不再点名 MCP 工具：${text}`);
    assert.ok(text.includes("wao runs "), "CLI 面写 CLI 命令");
  }
  assert.ok(cliTexts[0].includes(`wao runs continue ${RUN_ID} --prompt-file <FILE>`));
  // 续修 1：重新打包命令带 --cwd 占位、用 <runId> 占位（真实 id 在拒收命令里）。
  assert.ok(cliTexts[2].includes("wao runs delivery repackage <runId> --allowed-path <path>... --cwd <workspace root>"));
  // MCP 面照旧：写工具名、不含 runId、不写续修的 CLI 命令。
  const mcpUndecided = buildNextStep({ surface: "mcp", situation: "delivery_continuable", acceptanceStatus: null });
  const mcpRejected = buildNextStep({ surface: "mcp", situation: "delivery_continuable", acceptanceStatus: "rejected" });
  for (const text of [mcpUndecided, mcpRejected]) {
    assert.ok(/run_continue can resume the same worker conversation/.test(text));
    assert.ok(!/wao runs continue/.test(text), "MCP 面不写续修的 CLI 命令");
    assert.ok(!text.includes(RUN_ID));
  }
});

test("NEXT-18: CLI 面的 dispatch_accepted 接后缀（续修受理时写明继承合同）；没有后缀时逐字不变", () => {
  const base = `Background run accepted. Before ending the turn, keep a wait attached: wao runs wait ${RUN_ID} --until-settled.`;
  assert.equal(buildNextStep({ surface: "cli", situation: "dispatch_accepted", runId: RUN_ID }), base);
  // 继承合同那半句与 MCP 面同一个常量（两处同一份文案）。
  assert.equal(INHERITED_SUFFIX, CONTINUE_INHERITED_DELIVERY_NOTE);
  assert.equal(
    buildNextStep({ surface: "cli", situation: "dispatch_accepted", runId: RUN_ID, suffix: CONTINUE_INHERITED_DELIVERY_NOTE }),
    `${base} Delivery contract inherited from the parent run.`,
  );
  // 后缀也计入长度上限（实现错误响亮失败，不静默截断）。
  assert.throws(
    () => buildNextStep({ surface: "cli", situation: "dispatch_accepted", runId: RUN_ID, suffix: "x".repeat(480) }),
    /exceeds 480/,
  );
});

test("NEXT-19: 有界等待超窗的出路一句（buildInterruptedRerunNextStep）——先 MCP 后 CLI、≤480；放不下就只留 MCP 写法", () => {
  const id = "run_202610061200000000000000";
  const text = buildInterruptedRerunNextStep("run_delivery_repackage", `wao runs delivery repackage ${id} --allowed-path <path>...`);
  assert.equal(text,
    "If this MCP server is replaced before the outcome lands, the attempt stops: call run_delivery_repackage again with the same input to re-run it."
    + ` If your host has a background shell, you can instead run wao runs delivery repackage ${id} --allowed-path <path>... there; one command re-runs it, free of the per-call timeout and of an MCP server restart.`);
  assert.ok(text.length <= NEXT_STEP_MAX_LEN, `${text.length}`);
  // 超长 runId：整句放不下就只留 MCP 写法，不抛错、不截断 id。
  const longId = "run_" + "z".repeat(300);
  const dropped = buildInterruptedRerunNextStep("run_delivery_reverify", `wao runs delivery reverify ${longId} --reason <code>`);
  assert.ok(dropped.length <= NEXT_STEP_MAX_LEN, `${dropped.length}`);
  assert.ok(!dropped.includes("wao runs delivery reverify"), "放不下就不加 CLI 半句");
  assert.ok(dropped.startsWith("If this MCP server is replaced before the outcome lands, the attempt stops: call run_delivery_reverify again"));
});

// ═══════════════════════════════════════════════════════════════════════════
// 第 137a 批续修 1（会审 kimi、sol 均 FIX_FIRST）
// ═══════════════════════════════════════════════════════════════════════════

test("NEXT-20: verifier_gone 的 failed 支——带 --cwd 占位；runId 触顶长度不短于改前的 182（99 与 182 字符都不抛错）", () => {
  const failedFor = (id) => buildNextStep({
    surface: "cli", situation: "verifier_gone", runId: id, acceptanceStatus: "pending", terminalState: "failed",
  });
  // 会审复现的 99 字符（首轮实现从 99 起抛错——收口结果丢失）与改前的触顶 182。
  for (const n of [33, 99, 182, 183]) {
    const id = ofLength("run_", n, "y");
    const text = failedFor(id);
    assert.ok(text.length <= NEXT_STEP_MAX_LEN, `${n} 字符：${text.length} > ${NEXT_STEP_MAX_LEN}`);
    assert.ok(text.includes("--cwd <workspace root>"), `${n} 字符：带 --cwd 占位`);
    assert.ok(text.endsWith(`wao runs delivery ${id} --reject --reason-file <FILE>.`), `${n} 字符：真实 runId 出现在拒收命令里`);
    assert.equal(text.split(id).length - 1, 1, `${n} 字符：真实 runId 只出现一次，重新打包命令用 <runId> 占位`);
  }
  // 触顶恰为 183（改前 182——不少于此）：184 字符 b223 起降级，不抛错、不截断。
  const degraded184 = failedFor(ofLength("run_", 184, "y"));
  assert.ok(degraded184.length <= NEXT_STEP_MAX_LEN);
  assert.ok(degraded184.startsWith(LONG_ID_NOTICE) && degraded184.includes("<runId>"));
  // 照抄可用：重新打包命令点名"同一组 allowed paths"，且说明不会产生第二个提交。
  const text = failedFor(RUN_ID);
  assert.match(text, /Call wao runs delivery repackage <runId> --allowed-path <path>\.\.\. --cwd <workspace root> \(the same allowed paths\) to re-run the verification without creating a second commit\./);
});

test("NEXT-21: CLI 面 dispatch_accepted 回显 --run-dir——实际值放得下就用实际值（含空白或 PowerShell 特殊字符加单引号），放不下或含控制字符写占位 <DIR>，不抛错", () => {
  const pre = (id) => `Background run accepted. Before ending the turn, keep a wait attached: wao runs wait ${id}`;
  const base = (id) => `${pre(id)} --until-settled`;
  const dispatch = (extras) => buildNextStep({ surface: "cli", situation: "dispatch_accepted", runId: RUN_ID, ...extras });
  // 没给：逐字不变（缺省运行目录不需要带）。
  assert.equal(dispatch({}), `${base(RUN_ID)}.`);
  // 给了：等待命令带上调用方给的同一个值（照抄才找得到子运行）。
  assert.equal(dispatch({ runDirFlag: "runs2" }), `${pre(RUN_ID)} --run-dir runs2 --until-settled.`);
  // TD-400：PowerShell 会解释的值改用单引号——含空白的路径不再用双引号。
  assert.equal(dispatch({ runDirFlag: "C:/my runs" }), `${pre(RUN_ID)} --run-dir 'C:/my runs' --until-settled.`);
  // 含 $：单引号内不展开（双引号里 PowerShell 会展开）。
  assert.equal(dispatch({ runDirFlag: "C:/runs/$dollar" }), `${pre(RUN_ID)} --run-dir 'C:/runs/$dollar' --until-settled.`);
  // 含单引号：写成两个单引号。
  assert.equal(dispatch({ runDirFlag: "C:/it's here" }), `${pre(RUN_ID)} --run-dir 'C:/it''s here' --until-settled.`);
  // TD-400 续修：`#` 在 PowerShell 里是注释起始，弯单引号被当作单引号——都要处理。
  assert.equal(dispatch({ runDirFlag: "C:/a#b" }), `${pre(RUN_ID)} --run-dir 'C:/a#b' --until-settled.`);
  assert.equal(
    dispatch({ runDirFlag: "C:/runs/\u2018name\u2019" }),
    `${pre(RUN_ID)} --run-dir 'C:/runs/\u2018\u2018name\u2019\u2019' --until-settled.`,
  );
  // 普通路径：不加引号（现有输出不变）。
  assert.equal(dispatch({ runDirFlag: "C:/plain/runs" }), `${pre(RUN_ID)} --run-dir C:/plain/runs --until-settled.`);
  // 与后缀一起算长度、一起渲染：继承合同那半句仍在末尾。
  assert.equal(
    dispatch({ runDirFlag: "runs2", suffix: CONTINUE_INHERITED_DELIVERY_NOTE }),
    `${pre(RUN_ID)} --run-dir runs2 --until-settled.${CONTINUE_INHERITED_DELIVERY_NOTE}`,
  );
  // 边界：恰好放得下的最长值用实际值；再长一个字符就换占位（带后缀时边界相应前移）。
  const room = NEXT_STEP_MAX_LEN - `${base(RUN_ID)} --run-dir .`.length;
  assert.equal(dispatch({ runDirFlag: ofLength("r", room, "d") }), `${pre(RUN_ID)} --run-dir ${ofLength("r", room, "d")} --until-settled.`);
  assert.equal(dispatch({ runDirFlag: ofLength("r", room + 1, "d") }), `${pre(RUN_ID)} --run-dir <DIR> --until-settled.`);
  const roomSuffix = room - CONTINUE_INHERITED_DELIVERY_NOTE.length;
  assert.equal(
    dispatch({ runDirFlag: ofLength("r", roomSuffix, "d"), suffix: CONTINUE_INHERITED_DELIVERY_NOTE }),
    `${pre(RUN_ID)} --run-dir ${ofLength("r", roomSuffix, "d")} --until-settled.${CONTINUE_INHERITED_DELIVERY_NOTE}`,
  );
  assert.equal(
    dispatch({ runDirFlag: ofLength("r", roomSuffix + 1, "d"), suffix: CONTINUE_INHERITED_DELIVERY_NOTE }),
    `${pre(RUN_ID)} --run-dir <DIR> --until-settled.${CONTINUE_INHERITED_DELIVERY_NOTE}`,
  );
  // 任何长度的值都不让已受理的回执变成报错：很长的路径写占位。
  for (const len of [400, 5000]) {
    const text = dispatch({ runDirFlag: ofLength("d/", len, "x"), suffix: CONTINUE_INHERITED_DELIVERY_NOTE });
    assert.equal(text, `${pre(RUN_ID)} --run-dir <DIR> --until-settled.${CONTINUE_INHERITED_DELIVERY_NOTE}`);
    assert.ok(text.length <= NEXT_STEP_MAX_LEN);
  }
  // 含控制字符：写占位（不把控制字符带进回执）。
  assert.equal(dispatch({ runDirFlag: "runs\tx" }), `${pre(RUN_ID)} --run-dir <DIR> --until-settled.`);
  assert.equal(dispatch({ runDirFlag: "runs\nx" }), `${pre(RUN_ID)} --run-dir <DIR> --until-settled.`);
  // 输入合同：只有 CLI 面 dispatch_accepted 渲染它；空串/非字符串是调用方错误。
  assert.throws(() => buildNextStep({ surface: "mcp", situation: "dispatch_accepted", runId: RUN_ID, runDirFlag: "runs2" }), /runDirFlag/);
  assert.throws(() => buildNextStep({ surface: "cli", situation: "wait_terminal", runId: RUN_ID, runDirFlag: "runs2" }), /runDirFlag/);
  assert.throws(() => dispatch({ runDirFlag: "" }), /runDirFlag/);
  assert.throws(() => dispatch({ runDirFlag: 42 }), /runDirFlag/);
});

// TD-400 续修：PowerShell 认作特殊字符的集合比空白 + $ 更宽；单引号串里 ' 家族
// （ASCII ' 与 \u2018 \u2019 \u201a \u201b 四个弯单引号）都要双写，弯双引号只要求
// 包起来、不双写。弯引号一律用 \u 转义写（不直接贴字符，避免源文件编码争议）。
test("NEXT-22: quoteRunDirFlag——扩大的 PowerShell 特殊字符集与单引号双写", () => {
  const LSQ = "\u2018"; // 左单弯引号
  const RSQ = "\u2019"; // 右单弯引号
  const BSQ = "\u201a"; // 低单弯引号
  const S9Q = "\u201b"; // 高反向单弯引号
  const LDQ = "\u201c"; // 左双弯引号
  const RDQ = "\u201d"; // 右双弯引号
  const DDQ = "\u201e"; // 低双弯引号
  // 不含特殊字符：原样（现有输出不变）。
  assert.equal(quoteRunDirFlag("runs2"), "runs2");
  assert.equal(quoteRunDirFlag("C:/plain/runs"), "C:/plain/runs");
  // 空白与原有特殊字符：单引号包起来。
  for (const value of [
    "C:/my runs",
    "C:/runs/$dollar",
    "C:/back" + "`" + "tick",
    'C:/d"quote',
    "C:/semi;colon",
    "C:/amp&pipe|here",
    "C:/paren(1){2}@3",
    "#local",
    "C:/a,b",
    "C:/a<b>c",
  ]) {
    assert.equal(quoteRunDirFlag(value), `'${value}'`, `包成单引号：${JSON.stringify(value)}`);
  }
  // 单引号家族：每个都双写（ASCII ' 与四个弯单引号）。
  assert.equal(quoteRunDirFlag("C:/it's here"), "'C:/it''s here'");
  for (const q of [LSQ, RSQ, BSQ, S9Q]) {
    assert.equal(quoteRunDirFlag(`C:/a${q}b`), `'C:/a${q}${q}b'`, `弯单引号 U+${q.codePointAt(0).toString(16)} 双写`);
    assert.equal(quoteRunDirFlag(`C:/a${q}${q}b`), `'C:/a${q}${q}${q}${q}b'`, `连续两个各自双写`);
  }
  // 弯双引号：只需包起来，不双写。
  for (const q of [LDQ, RDQ, DDQ]) {
    assert.equal(quoteRunDirFlag(`C:/a${q}b`), `'C:/a${q}b'`, `弯双引号 U+${q.codePointAt(0).toString(16)} 不双写`);
  }
});

// 本机有 PowerShell 7 时才验证真实解析（CI/其它机器跳过）；用 base64 回显，
// 避免管道输出的控制台代码页把弯引号变成不可比字符。
const PWSH7 = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";

test("NEXT-23: quoteRunDirFlag 生成的值交给真实 pwsh 解析后回显等于原值", {
  skip: existsSync(PWSH7) ? false : "pwsh 7 未安装（只在本机存在时跑真实解析）",
}, () => {
  const values = [
    "#local",
    "C:/runs/\u2018name\u2019",
    "C:/my runs/it\u2019s",
    "C:/runs/$dollar",
    "C:/it's here",
  ];
  const parseWithPwsh = (value) => {
    const flag = quoteRunDirFlag(value);
    assert.equal(typeof flag, "string");
    const command = `$v = ${flag}; [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($v))`;
    const encoded = execFileSync(PWSH7, ["-NoProfile", "-NonInteractive", "-Command", command], {
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    return Buffer.from(encoded, "base64").toString("utf8");
  };
  for (const value of values) {
    assert.equal(parseWithPwsh(value), value, `pwsh 回显 ${JSON.stringify(value)} 后等于原值`);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// b223（TD-366）：nextStep 超长不再抛错。模板本身是静态的，但 CLI 面模板插了
// 调用方自定义的 id（--run-id、consultId 入参）——合法的长 id 曾让渲染抛错，
// `runs wait <id> --until-settled` 收口时随之退出 1、丢收口结果。改动前先把全部
// 情形 × 可用面的输出存成下面的 GOLDEN（期望值逐字节取自改动前；b246 之后
// settled_packaging_failed / settled_isolation_failed 两条按该批合同更新，其余
// 仍逐字节沿用改动前的捕获）：
//   - 正常长度 id：所有情形 × 可用面输出逐字节不变（NEXT-24）；
//   - 每个 id 出口用 600 字符 id 强制走降级：不抛错、≤480、句首带固定说明、
//     含占位、不含原 id（NEXT-25）；delivery_superseded 单独换省略句；
//   - 贴阈值的边界：降级前最后一个不超长的长度输出不变，再长 1 字符走降级
//     （NEXT-26）；consult CLI 的 consultId 边界单钉（NEXT-27）。
// ═══════════════════════════════════════════════════════════════════════════

const CONSULT_ID_G = "consult_20261029210000000abc123";
const EIGHT_SEAT_IDS = Array.from({ length: 8 }, (_, i) => `run_2026102921000000${i}nextstp`);
const SUPERSEDED_LONG_ID_TEXT =
  "Settled. A descendant of this run was already accepted (its runId was too long to show here); no Lead decision is needed here.";

// 改动前逐字节捕获（脚本在改动前的树上导出）。任何措辞或结构变化都会在这里响。
const GOLDEN = Object.freeze({
  "wait_vital_recent": "Signs of life were last observed 2 min ago. Before ending the turn, attach: wao runs wait run_20261029210000000nextstp --until-settled (in the background if your host notifies you when background commands finish, otherwise in the foreground).",
  "wait_vital_ageing": "Signs of life were last observed 11 min ago. The worker may be inside a long-running command. Run: wao runs wait run_20261029210000000nextstp --until-settled; use wao status run_20261029210000000nextstp if you need detail.",
  "wait_vital_quiet": "No new signs of life in the transcript for 31 min. Check wao status run_20261029210000000nextstp and wao runs diagnose run_20261029210000000nextstp first; the run has not been stopped. The exits are wao runs settle and wao stop — only on an explicit Lead decision.",
  "wait_vital_unobservable": "Vital-sign age is not observable on this snapshot. Re-read with wao status run_20261029210000000nextstp before deciding anything.",
  "wait_terminal": "Terminal state reached. Wait to settlement with wao runs wait run_20261029210000000nextstp --until-settled, or inspect the delivery with wao runs delivery run_20261029210000000nextstp.",
  "delivery_unsettled_mcp": "Delivery is not settled yet: the run, its packaging, verification or a reverify chain still has no result. Call run_delivery again with waitMs to keep waiting. Verification passed is not acceptance.",
  "delivery_unsettled_cli": "Delivery is not settled yet: the run, its packaging, verification or a reverify chain still has no result. Wait with wao runs wait run_20261029210000000nextstp --until-settled. Verification passed is not acceptance.",
  "dispatch_accepted_mcp": "Background run accepted. Before ending the turn, keep a wait attached: call run_await_result repeatedly with its default waitMs on this run until it settles. If your host has a background shell, you can instead run wao runs wait run_20261029210000000nextstp --until-settled there; one command waits until settlement.",
  "dispatch_accepted_cli": "Background run accepted. Before ending the turn, keep a wait attached: wao runs wait run_20261029210000000nextstp --until-settled.",
  "dispatch_accepted_cli_rundir": "Background run accepted. Before ending the turn, keep a wait attached: wao runs wait run_20261029210000000nextstp --run-dir runs2 --until-settled.",
  "dispatch_accepted_cli_suffix": "Background run accepted. Before ending the turn, keep a wait attached: wao runs wait run_20261029210000000nextstp --until-settled. Delivery contract inherited from the parent run.",
  "settled_delivery_undecided": "Settled. Delivery awaits the Lead's review: wao runs delivery review run_20261029210000000nextstp --all. Verification passed is not acceptance.",
  "settled_delivery_accepted": "Settled. The Lead decision is recorded: accepted. Verification passed is not acceptance.",
  "settled_delivery_rejected": "Settled. The Lead decision is recorded: rejected. Verification passed is not acceptance.",
  // b246：两条失败收口在"先诊断"后面补了第二条路（不再追就关线），其余分支逐字不变。
  "settled_packaging_failed": "Settled: packaging failed. Diagnose with wao runs diagnose run_20261029210000000nextstp. If you will not pursue this line, close it: wao runs lineage-close --run-id run_20261029210000000nextstp --reason-file <reason file> (the dry run shows the plan first; add --apply). Verification passed is not acceptance.",
  "settled_isolation_failed": "Settled: isolation failed (workdir_escape). Diagnose with wao runs diagnose run_20261029210000000nextstp. If you will not pursue this line, close it: wao runs lineage-close --run-id run_20261029210000000nextstp --reason-file <reason file> (the dry run shows the plan first; add --apply). Verification passed is not acceptance.",
  "settled_no_delivery": "Settled. No delivery was requested; collect the result with wao collect run_20261029210000000nextstp. Verification passed is not acceptance.",
  "continuable_mcp_undecided": "Delivery settled. Its lineage was dispatched continuable and it is not accepted: for a narrow fix, run_continue can resume the same worker conversation with its context loaded; it checks eligibility before changing anything. Verification passed is not acceptance.",
  "continuable_mcp_rejected": "Delivery settled; the Lead decision is recorded: rejected. Its lineage was dispatched continuable: for a narrow fix, run_continue can resume the same worker conversation with its context loaded; it checks eligibility before changing anything. Verification passed is not acceptance.",
  "continuable_mcp_empty": "Delivery settled. The run's completion was empty (completed_empty): the worker produced no model output, so any delivery from this run carries no new work. If more work is needed, dispatch a new run from the parent delivery commit. Verification passed is not acceptance.",
  "continuable_cli_undecided": "Settled. Delivery awaits the Lead's review: wao runs delivery review run_20261029210000000nextstp --all. Its lineage was dispatched continuable: for a narrow fix, wao runs continue run_20261029210000000nextstp --prompt-file <FILE> can resume the same worker conversation; it checks eligibility first. Verification passed is not acceptance.",
  "continuable_cli_rejected": "Settled. The Lead decision is recorded: rejected. Its lineage was dispatched continuable: for a narrow fix, wao runs continue run_20261029210000000nextstp --prompt-file <FILE> can resume the same worker conversation; it checks eligibility before changing anything. Verification passed is not acceptance.",
  "continuable_cli_empty": "Settled. Delivery awaits the Lead's review: wao runs delivery review run_20261029210000000nextstp --all. The run's completion was empty (completed_empty): the worker produced no model output, so any delivery from this run carries no new work. If more work is needed, dispatch a new run from the parent delivery commit. Verification passed is not acceptance.",
  "superseded": "Settled. A descendant of this run was already accepted (run_20261029210000000child01); no Lead decision is needed here.",
  "verifier_completed_pending": "Its verification will not finish. Reject it while it is pending: wao runs delivery run_20261029210000000nextstp --reject --reason-file <FILE>. To use its content, adopt the delivery commit by hand under the adoption protocol (wao manual delivery \"验证失败采纳协议\"); wao runs delivery run_20261029210000000nextstp shows the commit.",
  "verifier_completed_rejected": "Its verification will not finish and the delivery is already rejected; nothing is left to wait for. To use its content, adopt the delivery commit by hand under the adoption protocol (wao manual delivery \"验证失败采纳协议\").",
  "verifier_failed_pending": "Its verification is no longer running. Call wao runs delivery repackage <runId> --allowed-path <path>... --cwd <workspace root> (the same allowed paths) to re-run the verification without creating a second commit. Or reject it while it is pending: wao runs delivery run_20261029210000000nextstp --reject --reason-file <FILE>.",
  "runner_gone": "Nothing on this machine can still drive this run. The exits are wao runs settle --run-id run_20261029210000000nextstp --reason-file <FILE> (the dry run lists the gate facts first; --apply writes them, recording failed / process_missing) or wao stop — only on an explicit Lead decision. If a delivery was requested, uncommitted changes may still be in the worktree: inspect them before deciding.",
  "runner_unproven": "The runner's absence cannot be proven, so the run may still change. First check wao status run_20261029210000000nextstp, then dry-run wao runs settle --run-id run_20261029210000000nextstp --reason-file <FILE> for the gate facts (writes nothing). The Lead decides: stop it (wao stop with the --observed-seq from status and a reason; then a continuable lineage can resume via wao runs continue <runId> --prompt-file <FILE>), settle it, or re-attach the wait.",
  "attention_mcp": "WAO observed an early-warning fact in this run and returned early. Read summary first; call run_activity if you need the recent commands or paths. If you keep waiting, add this attentionId to acknowledgedAttentionIds so the same segment does not wake you again. WAO only reports facts; whether to correct course is the Lead's decision.",
  "parent_resumed_cli": "This run was replayed after a crash, so its session ownership cannot be determined. Dispatch a new run with wao run instead.",
  "parent_resumed_mcp": "This run was replayed after a crash, so its session ownership cannot be determined. Dispatch a new run instead.",
  "consult_mcp": "3 of 5 seats are not terminal yet. Before ending the turn, keep a wait attached: call run_await_result repeatedly with its default waitMs on each such seat's runId (seats[].runId) until it is terminal, then re-read this consult with run_consult and its consultId. If your host has a background shell, you can instead run wao consult wait consult_20261029210000000abc123 --until-settled there; one command waits for all seats.",
  "consult_cli_listed": "Seats not terminal yet: run_20261029210000000nextstp. Before ending the turn, attach: wao consult wait consult_20261029210000000abc123 --until-settled (in the background if your host notifies you when background commands finish; otherwise in the foreground), then re-read with wao consult show consult_20261029210000000abc123.",
  "consult_cli_fallback_text": "Seats not terminal yet (listed above). Before ending the turn, attach: wao consult wait consult_20261029210000000abc123 --until-settled (in the background if your host notifies you when background commands finish; otherwise in the foreground), then re-read with wao consult show consult_20261029210000000abc123.",
  "consult_cli_fallback_json": "Seats not terminal yet (see seats[].runId). Before ending the turn, attach: wao consult wait consult_20261029210000000abc123 --until-settled (in the background if your host notifies you when background commands finish; otherwise in the foreground), then re-read with wao consult show consult_20261029210000000abc123.",
});

// 与 GOLDEN 一一对应的构造入参（id 入参化，NEXT-26 边界用例复用）。
const GOLDEN_BUILDERS = Object.freeze({
  wait_vital_recent: (id) => runWaitNextStep({ surface: "cli", terminal: false, vitalSignAgeMs: 120_000, runId: id }),
  wait_vital_ageing: (id) => runWaitNextStep({ surface: "cli", terminal: false, vitalSignAgeMs: 700_000, runId: id }),
  wait_vital_quiet: (id) => runWaitNextStep({ surface: "cli", terminal: false, vitalSignAgeMs: 31 * 60_000, runId: id }),
  wait_vital_unobservable: (id) => runWaitNextStep({ surface: "cli", terminal: false, vitalSignAgeMs: null, runId: id }),
  wait_terminal: (id) => runWaitNextStep({ surface: "cli", terminal: true, vitalSignAgeMs: null, runId: id }),
  delivery_unsettled_mcp: () => buildNextStep({ surface: "mcp", situation: "delivery_unsettled" }),
  delivery_unsettled_cli: (id) => buildNextStep({ surface: "cli", situation: "delivery_unsettled", runId: id }),
  dispatch_accepted_mcp: (id) => buildNextStep({ surface: "mcp", situation: "dispatch_accepted", runId: id }),
  dispatch_accepted_cli: (id) => buildNextStep({ surface: "cli", situation: "dispatch_accepted", runId: id }),
  dispatch_accepted_cli_rundir: (id) => buildNextStep({ surface: "cli", situation: "dispatch_accepted", runId: id, runDirFlag: "runs2" }),
  dispatch_accepted_cli_suffix: (id) => buildNextStep({ surface: "cli", situation: "dispatch_accepted", runId: id, suffix: CONTINUE_INHERITED_DELIVERY_NOTE }),
  settled_delivery_undecided: (id) => buildNextStep({ surface: "cli", situation: "settled_line", runId: id, settlementReason: "delivery_settled", acceptanceStatus: null }),
  settled_delivery_accepted: (id) => buildNextStep({ surface: "cli", situation: "settled_line", runId: id, settlementReason: "delivery_settled", acceptanceStatus: "accepted" }),
  settled_delivery_rejected: (id) => buildNextStep({ surface: "cli", situation: "settled_line", runId: id, settlementReason: "delivery_settled", acceptanceStatus: "rejected" }),
  settled_packaging_failed: (id) => buildNextStep({ surface: "cli", situation: "settled_line", runId: id, settlementReason: "packaging_failed" }),
  settled_isolation_failed: (id) => buildNextStep({ surface: "cli", situation: "settled_line", runId: id, settlementReason: "isolation_failed" }),
  settled_no_delivery: (id) => buildNextStep({ surface: "cli", situation: "settled_line", runId: id, settlementReason: "no_delivery_requested" }),
  continuable_mcp_undecided: () => buildNextStep({ surface: "mcp", situation: "delivery_continuable", acceptanceStatus: null }),
  continuable_mcp_rejected: () => buildNextStep({ surface: "mcp", situation: "delivery_continuable", acceptanceStatus: "rejected" }),
  continuable_mcp_empty: () => buildNextStep({ surface: "mcp", situation: "delivery_continuable", acceptanceStatus: null, completedEmpty: true }),
  continuable_cli_undecided: (id) => buildNextStep({ surface: "cli", situation: "delivery_continuable", runId: id, acceptanceStatus: null }),
  continuable_cli_rejected: (id) => buildNextStep({ surface: "cli", situation: "delivery_continuable", runId: id, acceptanceStatus: "rejected" }),
  continuable_cli_empty: (id) => buildNextStep({ surface: "cli", situation: "delivery_continuable", runId: id, acceptanceStatus: null, completedEmpty: true }),
  superseded: () => buildNextStep({ surface: "mcp", situation: "delivery_superseded", supersededByRunId: "run_20261029210000000child01" }),
  verifier_completed_pending: (id) => buildNextStep({ surface: "cli", situation: "verifier_gone", runId: id, acceptanceStatus: "pending" }),
  verifier_completed_rejected: (id) => buildNextStep({ surface: "cli", situation: "verifier_gone", runId: id, acceptanceStatus: "rejected" }),
  verifier_failed_pending: (id) => buildNextStep({ surface: "cli", situation: "verifier_gone", runId: id, acceptanceStatus: "pending", terminalState: "failed" }),
  runner_gone: (id) => buildNextStep({ surface: "cli", situation: "runner_gone", runId: id }),
  runner_unproven: (id) => buildNextStep({ surface: "cli", situation: "runner_unproven", runId: id }),
  attention_mcp: () => buildNextStep({ surface: "mcp", situation: "attention" }),
  parent_resumed_cli: (id) => buildNextStep({ surface: "cli", situation: "parent_resumed", runId: id }),
  parent_resumed_mcp: () => buildNextStep({ surface: "mcp", situation: "parent_resumed" }),
  consult_mcp: () => buildNextStep({ surface: "mcp", situation: "consult_seats_running", seatCount: 5, nonTerminalSeatCount: 3, consultId: CONSULT_ID_G }),
  consult_cli_listed: (id) => buildNextStep({ surface: "cli", situation: "consult_seats_running", seatRunIds: [id], consultId: CONSULT_ID_G }),
  consult_cli_fallback_text: () => buildNextStep({ surface: "cli", situation: "consult_seats_running", seatRunIds: EIGHT_SEAT_IDS, consultId: CONSULT_ID_G, cliJson: false }),
  consult_cli_fallback_json: () => buildNextStep({ surface: "cli", situation: "consult_seats_running", seatRunIds: EIGHT_SEAT_IDS, consultId: CONSULT_ID_G, cliJson: true }),
});

test("NEXT-24 (b223): 正常长度 id——所有情形 × 可用面的输出与改动前逐字节相同", () => {
  for (const [key, build] of Object.entries(GOLDEN_BUILDERS)) {
    assert.equal(build(RUN_ID), GOLDEN[key], `${key} 改动后必须逐字节不变`);
  }
});

test("NEXT-25 (b223): 每个插 id 的出口用 600 字符 id 强制降级——不抛错、≤480、句首说明、占位、无原 id", () => {
  const id600 = "run_" + "x".repeat(596);
  const c600 = "consult_" + "c".repeat(592);
  // runId 出口（CLI 面全量 + MCP dispatch_accepted 的 CLI 半句走既有"放不下就不
  // 加"，600 字符 id 下整句本就在限内、无占位无说明——NEXT-05/15 钉住，不在此列）。
  const runIdCases = [
    "wait_vital_recent", "wait_vital_ageing", "wait_vital_quiet", "wait_vital_unobservable",
    "wait_terminal", "delivery_unsettled_cli", "dispatch_accepted_cli",
    "dispatch_accepted_cli_rundir", "dispatch_accepted_cli_suffix",
    "settled_delivery_undecided", "settled_packaging_failed", "settled_isolation_failed",
    "settled_no_delivery", "continuable_cli_undecided", "continuable_cli_rejected",
    "continuable_cli_empty", "verifier_completed_pending", "verifier_failed_pending",
    "runner_gone", "runner_unproven",
  ];
  for (const key of runIdCases) {
    const text = GOLDEN_BUILDERS[key](id600);
    assert.ok(text.length <= NEXT_STEP_MAX_LEN, `${key}: 降级后 ${text.length} > ${NEXT_STEP_MAX_LEN}`);
    assert.ok(text.startsWith(LONG_ID_NOTICE), `${key}: 句首必须带固定说明`);
    assert.ok(text.includes("<runId>"), `${key}: 必须含占位 <runId>`);
    assert.ok(!text.includes(id600), `${key}: 不得含原 id`);
  }
  // 最紧的一句：runner_unproven 占位后固定 414 字符；说明预算 480−414=66——
  // 66 字符仍装得下（恰好触顶 480），67 起才降不掉。本说明 63 字符，总长 477；
  // 钉死这层耦合，说明常量改长超预算时这里先响。
  const unproven600 = GOLDEN_BUILDERS.runner_unproven(id600);
  assert.equal(unproven600, LONG_ID_NOTICE + GOLDEN.runner_unproven.split(RUN_ID).join("<runId>"));
  assert.equal(unproven600.length, 477, "说明 63 + 占位模板 414 = 477（66 字符以内都装得下）");

  // consultId 出口：CLI 面（tail 插两次 consultId）600 与 128（入参合法上限）都降级。
  for (const cid of [c600, "consult_" + "c".repeat(120)]) {
    const text = buildNextStep({ surface: "cli", situation: "consult_seats_running", seatRunIds: [RUN_ID], consultId: cid });
    assert.ok(text.length <= NEXT_STEP_MAX_LEN, `consultId ${cid.length}: ${text.length}`);
    assert.ok(text.startsWith(LONG_ID_NOTICE) && text.includes("<consultId>") && !text.includes(cid));
  }
  // delivery_superseded 单独处理：两面同一句省略文案——不含原后代 id、不含占位
  // <runId>（会被误认成当前运行）、也不加句首说明（句中没有占位符）、无命令。
  for (const surface of ["mcp", "cli"]) {
    const text = buildNextStep({
      surface, situation: "delivery_superseded",
      ...(surface === "cli" ? { runId: RUN_ID } : {}),
      supersededByRunId: id600,
    });
    assert.equal(text, SUPERSEDED_LONG_ID_TEXT);
    assert.ok(!text.includes(id600) && !text.includes("<runId>") && !text.startsWith(LONG_ID_NOTICE));
    assert.ok(!text.includes("wao "), "不给可照抄的命令");
  }
  // 超长并非 id 造成时降不掉，照旧抛错：正常长度 id + 过长 suffix（另见 NEXT-18）、
  // 超长 id + 过长 suffix（占位重渲染后 suffix 仍把整句顶破）。
  assert.throws(
    () => buildNextStep({ surface: "mcp", situation: "dispatch_accepted", runId: id600, suffix: " " + "s".repeat(340) }),
    /exceeds 480/,
  );
});

test("NEXT-26 (b223): 边界——降级前最后一个不超长的长度输出逐字节不变，再长 1 字符走降级", () => {
  // 插 runId 的全部 CLI 出口（GOLDEN 里按 RUN_ID 出现次数推触顶长度，不手抄数字）。
  const boundaryKeys = [
    "wait_vital_recent", "wait_vital_ageing", "wait_vital_quiet", "wait_vital_unobservable",
    "wait_terminal", "delivery_unsettled_cli", "dispatch_accepted_cli",
    "dispatch_accepted_cli_rundir", "dispatch_accepted_cli_suffix",
    "settled_delivery_undecided", "settled_packaging_failed", "settled_isolation_failed",
    "settled_no_delivery", "continuable_cli_undecided", "continuable_cli_rejected",
    "continuable_cli_empty", "verifier_completed_pending", "verifier_failed_pending",
    "runner_gone", "runner_unproven",
  ];
  for (const key of boundaryKeys) {
    const goldenText = GOLDEN[key];
    const occurrences = goldenText.split(RUN_ID).length - 1;
    assert.ok(occurrences >= 1, `${key}: GOLDEN 必须插 RUN_ID`);
    const fixed = goldenText.length - occurrences * RUN_ID.length;
    const maxFit = Math.floor((NEXT_STEP_MAX_LEN - fixed) / occurrences);
    assert.ok(maxFit >= RUN_ID.length, `${key}: 触顶长度不合理（${maxFit}）`);
    // 恰好放得下的最大长度：输出与 GOLDEN 同构（仅 id 换长度），逐字节不变。
    const fitsId = ofLength("run_", maxFit, "y");
    const fits = GOLDEN_BUILDERS[key](fitsId);
    assert.equal(fits, goldenText.split(RUN_ID).join(fitsId), `${key}: ${maxFit} 字符输出必须逐字节不变`);
    assert.ok(fits.length <= NEXT_STEP_MAX_LEN, `${key}: ${fits.length}`);
    // 再长 1 字符：走降级（不抛错、句首说明、占位、无原 id）。
    const overId = ofLength("run_", maxFit + 1, "y");
    const degraded = GOLDEN_BUILDERS[key](overId);
    assert.ok(degraded.length <= NEXT_STEP_MAX_LEN, `${key}: 降级后 ${degraded.length}`);
    assert.ok(degraded.startsWith(LONG_ID_NOTICE), `${key}: 降级句首带固定说明`);
    assert.ok(degraded.includes("<runId>"), `${key}: 降级含占位`);
    assert.ok(!degraded.includes(overId), `${key}: 降级不含原 id`);
  }
});

test("NEXT-27 (b223): consult CLI 的 consultId——列席回退照旧先顶上，回退也放不下才降级", () => {
  // 触顶长度从 GOLDEN 推（listed 1 席、fallback 8 席，consultId 各插两次）。
  const listedFixed = GOLDEN.consult_cli_listed.length - RUN_ID.length - 2 * CONSULT_ID_G.length;
  const fallbackFixed = GOLDEN.consult_cli_fallback_text.length - 2 * CONSULT_ID_G.length;
  const listedMax = Math.floor((NEXT_STEP_MAX_LEN - listedFixed - RUN_ID.length) / 2);
  const fallbackMax = Math.floor((NEXT_STEP_MAX_LEN - fallbackFixed) / 2);
  assert.equal(listedMax, 108, "listed 触顶 108");
  assert.equal(fallbackMax, 115, "fallback 触顶 115");
  const cid = (n) => "consult_" + "c".repeat(n - 8);

  // listedMax：listed 版逐字节不变；再长 1 字符落回既有回退（不列席位），无说明。
  const listedAt = buildNextStep({ surface: "cli", situation: "consult_seats_running", seatRunIds: [RUN_ID], consultId: cid(listedMax) });
  assert.equal(listedAt, GOLDEN.consult_cli_listed.split(CONSULT_ID_G).join(cid(listedMax)));
  const fallbackAt = buildNextStep({ surface: "cli", situation: "consult_seats_running", seatRunIds: [RUN_ID], consultId: cid(listedMax + 1) });
  assert.ok(fallbackAt.includes("(listed above)") && !fallbackAt.startsWith(LONG_ID_NOTICE));
  assert.ok(fallbackAt.length <= NEXT_STEP_MAX_LEN);

  // 8 席：fallbackMax 时回退版逐字节不变；再长 1 字符回退也放不下 → 降级
  //（说明 + 占位 consultId、不列席位、无原 id）。128（入参合法上限）同样降级。
  const fbAt = buildNextStep({ surface: "cli", situation: "consult_seats_running", seatRunIds: EIGHT_SEAT_IDS, consultId: cid(fallbackMax) });
  assert.equal(fbAt, GOLDEN.consult_cli_fallback_text.split(CONSULT_ID_G).join(cid(fallbackMax)));
  for (const n of [fallbackMax + 1, 128]) {
    const degraded = buildNextStep({ surface: "cli", situation: "consult_seats_running", seatRunIds: EIGHT_SEAT_IDS, consultId: cid(n), cliJson: true });
    assert.ok(degraded.length <= NEXT_STEP_MAX_LEN, `consultId ${n}: ${degraded.length}`);
    assert.ok(degraded.startsWith(LONG_ID_NOTICE) && degraded.includes("<consultId>"));
    assert.ok(!degraded.includes(cid(n)), `consultId ${n}: 不含原 id`);
    for (const seat of EIGHT_SEAT_IDS) assert.ok(!degraded.includes(seat), `consultId ${n}: 回退不列席位`);
  }
  // 席位列放得下时降级不丢事实：4 席 + 120 字符 consultId → 保留席位清单 + 占位。
  const fourSeats = EIGHT_SEAT_IDS.slice(0, 4);
  const kept = buildNextStep({ surface: "cli", situation: "consult_seats_running", seatRunIds: fourSeats, consultId: cid(120) });
  assert.ok(kept.startsWith(LONG_ID_NOTICE) && kept.includes("<consultId>") && !kept.includes(cid(120)));
  for (const seat of fourSeats) assert.ok(kept.includes(seat), "席位清单保留");
  assert.ok(kept.length <= NEXT_STEP_MAX_LEN);
});

test("NEXT-29 (b243/b246): 打包失败 + empty_diff——两条路（关谱系 / 诊断后重派），谱系根正确、超长 id 照旧降级；其他失败码保留诊断并补关线出口", () => {
  const ROOT = "run_20261029210000000root01";
  const line = (over = {}) => buildNextStep({
    surface: "cli", situation: "settled_line", runId: RUN_ID, settlementReason: "packaging_failed", ...over,
  });
  // 1) 这一轮本来就不需要改 → 照抄 lineage-close（先空跑看计划，再加 --apply），
  //    命令里的 --run-id 是调用方给的谱系根（不是当前运行）。
  // 2) 本该改却没改 → runs diagnose 查原因，再重派或续修。
  const empty = line({ deliveryCode: "empty_diff", lineageRootRunId: ROOT });
  assert.ok(empty.includes(`wao runs lineage-close --run-id ${ROOT} --reason-file <reason file>`),
    `关谱系的命令带谱系根: ${empty}`);
  assert.match(empty, /dry run|--apply/, "先空跑看计划");
  assert.ok(empty.includes("--apply"), "再加 --apply");
  assert.ok(empty.includes(`wao runs diagnose ${RUN_ID}`), "本该改却没改：诊断");
  assert.match(empty, /dispatch again|continue the fix/, "诊断后重派或续修");
  assert.ok(empty.includes("nothing to deliver"), "空 diff 用白话点明（不把码当原因）");
  assert.ok(empty.endsWith("Verification passed is not acceptance."), empty);
  assert.ok(empty.length <= NEXT_STEP_MAX_LEN, `${empty.length} > ${NEXT_STEP_MAX_LEN}`);
  // 调用方拿不到谱系根时退回本运行自己的 id（lineage-close 自己会沿声明根解析）。
  const noRoot = line({ deliveryCode: "empty_diff" });
  assert.ok(noRoot.includes(`wao runs lineage-close --run-id ${RUN_ID} `), noRoot);
  assert.ok(noRoot.length <= NEXT_STEP_MAX_LEN);
  // 其他失败码（含未给 deliveryCode 的旧调用方）：b246 起先保留原来那句诊断，再补关线
  // 出口（谱系根给了就用，取不到退回本运行自己的 id）。
  const diagnoseOnly = `Settled: packaging failed. Diagnose with wao runs diagnose ${RUN_ID}.`;
  for (const over of [{}, { deliveryCode: "disallowed_path", lineageRootRunId: ROOT }, { deliveryCode: "pre_staged_changes", lineageRootRunId: ROOT }]) {
    const text = line(over);
    assert.ok(text.startsWith(diagnoseOnly), `先诊断: ${text}`);
    assert.ok(text.includes(
      `wao runs lineage-close --run-id ${over.lineageRootRunId ?? RUN_ID} --reason-file <reason file>`,
    ), `不再追就关线（谱系根可用则用它）: ${text}`);
    assert.ok(text.endsWith("Verification passed is not acceptance."), text);
  }
  // 超长 id 照旧降级（不抛错、≤480、句首说明、占位、不含原 id）；b243 续修：关线命令降级后
  // 写成员占位 `<runId>`（lineage-close 接受成员 id），不再出现没解释过的 `<rootRunId>`。
  const longRun = "run_" + "x".repeat(196);
  const longRoot = "run_" + "y".repeat(196);
  const degraded = line({ runId: longRun, deliveryCode: "empty_diff", lineageRootRunId: longRoot });
  assert.ok(degraded.length <= NEXT_STEP_MAX_LEN, `降级后 ${degraded.length}`);
  assert.ok(degraded.startsWith(LONG_ID_NOTICE), "句首带固定说明");
  assert.ok(degraded.includes("<runId>"), "id 换占位");
  assert.ok(degraded.includes("wao runs lineage-close --run-id <runId> --reason-file <reason file>"),
    `关线命令降级后仍可照抄（成员 id 即可）: ${degraded}`);
  assert.ok(!degraded.includes("<rootRunId>"), "不出现没有解释的谱系根占位");
  assert.ok(!degraded.includes(longRun) && !degraded.includes(longRoot), "不含原 id");
});

// ═══════════════════════════════════════════════════════════════════════════
// b246：失败收口（isolation_failed、非 empty_diff 的 packaging_failed）在"先诊断"
// 后面补上第二条路——不再追这条线就关线（lineage-close，先空跑看计划再加 --apply）。
// 谱系根取不到时用本运行自己的 id（lineage-close 自己沿声明根解析）。empty_diff 那句
// 与其余收口分支逐字不变；长度上限沿用现有检查（超长 id 照旧降级，不抛错）。
// ═══════════════════════════════════════════════════════════════════════════

test("NEXT-30 (b246): 失败收口都带关线出口——isolation_failed 与非 empty_diff 的 packaging_failed；最长 runId 不超长；empty_diff 那句不变", () => {
  const ROOT = "run_20261029210000000root01";
  const line = (over = {}) => buildNextStep({
    surface: "cli", situation: "settled_line", runId: RUN_ID, ...over,
  });
  const cases = [
    line({ settlementReason: "isolation_failed" }),
    line({ settlementReason: "packaging_failed", deliveryCode: "disallowed_path" }),
    line({ settlementReason: "packaging_failed" }), // 未给失败码的旧调用方也走这一支
  ];
  for (const text of cases) {
    assert.ok(text.includes(`wao runs diagnose ${RUN_ID}`), `先诊断: ${text}`);
    assert.ok(text.includes("If you will not pursue this line, close it:"), `第二条路: ${text}`);
    assert.ok(text.includes(`wao runs lineage-close --run-id ${RUN_ID} --reason-file <reason file>`),
      `谱系根取不到时退回本运行的 id: ${text}`);
    assert.ok(text.includes("(the dry run shows the plan first; add --apply)"), `先空跑看计划，再加 --apply: ${text}`);
    assert.ok(text.endsWith("Verification passed is not acceptance."), text);
    assert.ok(text.length <= NEXT_STEP_MAX_LEN, `${text.length} > ${NEXT_STEP_MAX_LEN}`);
  }
  // 调用方给得出谱系根时，关线命令用谱系根（不是本运行自己的 id）。
  const withRoot = line({ settlementReason: "isolation_failed", lineageRootRunId: ROOT });
  assert.ok(withRoot.includes(`wao runs lineage-close --run-id ${ROOT} --reason-file <reason file>`), withRoot);
  // empty_diff 那句照旧（b243），不掺进这一支的新说法。
  const empty = line({ settlementReason: "packaging_failed", deliveryCode: "empty_diff", lineageRootRunId: ROOT });
  assert.ok(!empty.includes("If you will not pursue this line"), "empty_diff 文案不变");
  assert.ok(empty.includes("If this round needed no change, close the lineage:"), empty);
  // 最长 runId（入参合法上限 128）不超长：照旧结构化降级（句首说明 + 占位，命令可照抄）。
  const longest = "run_" + "z".repeat(124);
  assert.equal(longest.length, 128);
  for (const reason of ["isolation_failed", "packaging_failed"]) {
    const text = buildNextStep({
      surface: "cli", situation: "settled_line", runId: longest, settlementReason: reason,
      ...(reason === "packaging_failed" ? { deliveryCode: "disallowed_path" } : {}),
    });
    assert.ok(text.length <= NEXT_STEP_MAX_LEN, `${reason}: ${text.length} > ${NEXT_STEP_MAX_LEN}`);
    assert.ok(text.startsWith(LONG_ID_NOTICE), `${reason}: 超长 id 照旧降级（句首固定说明）`);
    assert.ok(text.includes("wao runs lineage-close --run-id <runId> --reason-file <reason file>"),
      `${reason}: 降级后关线命令仍可照抄: ${text}`);
    assert.ok(!text.includes(longest), `${reason}: 降级后不含原 id`);
  }
});

// b246 续修（opus 审查）：没请求交付、但终态是 failed 的收口——终行要说明失败了，并补上
// 与其它失败收口同样的诊断与关线出口；completed（或拿不到终态）时一字不改。
test("NEXT-31 (b246 续修): no_delivery_requested 终态 failed——说明失败 + 诊断 + 关线出口；completed/未知终态一字不改", () => {
  const line = (over = {}) => buildNextStep({
    surface: "cli", situation: "settled_line", runId: RUN_ID, settlementReason: "no_delivery_requested", ...over,
  });
  // completed 与拿不到终态：与改动前逐字节相同（GOLDEN 已钉）。
  assert.equal(line({ terminalState: "completed" }), GOLDEN.settled_no_delivery, "completed 一字不变");
  assert.equal(line(), GOLDEN.settled_no_delivery, "拿不到终态保持原样");
  assert.equal(line({ terminalState: "stopped" }), GOLDEN.settled_no_delivery, "其它终态也保持原样");
  // 第 338 批：可续时多一句续接命令；超长 runId 照旧降级、不超长。
  assert.match(line({ terminalState: "completed", continuable: true }), new RegExp(`wao runs continue ${RUN_ID} --prompt-file <FILE>`));
  assert.ok(line({ runId: "run_" + "z".repeat(124), continuable: true }).length <= NEXT_STEP_MAX_LEN);
  const failed = line({ terminalState: "failed" });
  assert.match(failed, /no delivery was requested and the run failed/, `说明失败: ${failed}`);
  assert.ok(failed.includes(`wao runs diagnose ${RUN_ID}`), `诊断: ${failed}`);
  assert.ok(failed.includes(`wao runs lineage-close --run-id ${RUN_ID} --reason-file <reason file>`),
    `关线（谱系根取不到退回本运行 id）: ${failed}`);
  assert.ok(failed.includes("(the dry run shows the plan first; add --apply)"), `先空跑看计划: ${failed}`);
  assert.ok(failed.includes(`wao collect ${RUN_ID}`), `仍给取结果的命令: ${failed}`);
  assert.ok(failed.endsWith("Verification passed is not acceptance."), failed);
  assert.ok(failed.length <= NEXT_STEP_MAX_LEN, `${failed.length}`);
  // 调用方给得出谱系根时用谱系根。
  const ROOT = "run_20261029210000000root01";
  assert.ok(line({ terminalState: "failed", lineageRootRunId: ROOT })
    .includes(`wao runs lineage-close --run-id ${ROOT} --reason-file <reason file>`));
  // 最长 runId（入参合法上限 128）照旧降级、不超长、关线命令可照抄。
  const longest = "run_" + "z".repeat(124);
  const long = line({ runId: longest, terminalState: "failed" });
  assert.ok(long.length <= NEXT_STEP_MAX_LEN, `${long.length} > ${NEXT_STEP_MAX_LEN}`);
  assert.ok(long.startsWith(LONG_ID_NOTICE), "超长 id 照旧降级（句首固定说明）");
  assert.ok(long.includes("wao runs lineage-close --run-id <runId> --reason-file <reason file>"), long);
  assert.ok(!long.includes(longest), "降级后不含原 id");
});

test("NEXT-28 (b223): MCP 会审 128 字符 consultId——先丢 CLI 半句、不走降级、不抛错", () => {
  // MCP 面 consultId 只出现在末尾 CLI 半句里（第 136 批起放不下就不加）——128 字符
  // （入参合法上限）时半句被丢，MCP 写法整句在限内，根本不进超长降级路径。
  const id128 = "consult_" + "c".repeat(120);
  assert.equal(id128.length, 128);
  const text = buildNextStep({
    surface: "mcp", situation: "consult_seats_running", seatCount: 2, nonTerminalSeatCount: 1, consultId: id128,
  });
  assert.match(text, /^1 of 2 seats are not terminal yet\./);
  assert.ok(!text.includes("If your host has a background shell"), "CLI 半句被丢掉");
  assert.ok(!text.includes(`wao consult wait ${id128}`) && !text.includes(id128), "不含长 id 的 CLI 命令");
  assert.ok(!text.startsWith(LONG_ID_NOTICE), "不走降级（句首无说明）");
  assert.ok(!text.includes("<consultId>"), "不走降级（无占位）");
  assert.ok(text.length <= NEXT_STEP_MAX_LEN, `${text.length}`);
});
