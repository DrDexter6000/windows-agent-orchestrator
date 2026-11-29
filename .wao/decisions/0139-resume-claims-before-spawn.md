# 0139 续跑先原子认领再起进程；stop、settle、repackage 与它对同一 runId 互斥

- 日期：2026-11-29
- 状态：accepted
- 来源：
  - 台账 TD-377（第 148 批 sol 会审按代码时序推断）。决定 0138 把它列为已知局限、排到第 162b 批。
  - 方案会审 kimi 两轮：第 1 轮 consult_20261129101745983t157n9，第 2 轮 consult_2026112910413377813wrzd，都判 FIX_FIRST。必改项都收进了任务书。
- 关系：
  - 修订 0138 的"已知局限"：settle 与续跑的并发窗口由本决定处理。
  - `runs settle` 的五道门不变，`--apply` 的 `expectedLastSeq` 复核不变。
  - 停止的前置校验（决定 0069 的 `observedSeq` 与 `target_changed`）不变，本决定只在锁内加一道。

## 背景

`RunManager.resume` 原来的顺序是：读转录 → 预检 → 起进程 → 追加 `run.rerun` → 转到 `submitted`（结果不检查）。其他写终态的一方都只在锁里比对自己当初读到的内容：

- settle 比对 `expectedLastSeq`；
- stop 按快照里的旧会话 pid 认领 aborted；
- repackage 的"进程已消失"判定只认最初那条 `session.created`。

这三者只要有一个落在"起进程"与"追加 `run.rerun`"之间，就会留下活着的新 worker 和一个已终态的运行。

## 决定

1. **起进程前认领。** 所有预检之后、起进程之前，`resume` 以新理由码 `resume_claimed` 转到 `submitted`，并带 `expectedLastSeq`，取值为读转录时的最大 seq。只认本运行自己的终态（`terminalScopeRunId`），外 run 的伪造尾条挡不住合法续跑。`replay_respawned` 不再写入。
2. **冲突不是失败。** 认领被拒时抛 `ResumeClaimConflictError`，原因只有三种：`observed_seq_changed`、`terminal`、`rerun_rejected`。
   - 不起进程，不写 `run.error`。`run.error` 会被读成 failed。
   - 前台 `wao resume --wait` 与后台 runner 都回 `resume_claim_conflict`。
   - 后台非 `--wait` 的回包仍是"已委托"，不等于续跑成功；冲突以转录里的 `run.state_change_rejected`（`attemptedReason` 为 `resume_claimed`）为准。
3. **`run.rerun` 未终态才写。** 用 `appendUnlessTerminal` 写入，终态判定与 `transitionState` 同源。
   - 被拒（认领之后有人写了终态）时，清理新进程：先 abort，再用 `verifyProcessExit` 核验；核验通过写 `run.stop_verified`，否则写 `run.stop_unverified` 并告警。
   - 取不到本机 pid（serve 会话）的，只发 abort，记 `stop_unverified{outcome:"no_local_pid"}`。
   - 起进程之后到 Run 建好之间的任何抛错，同样先清理再抛。
4. **stop 锁内校验目标。** `transitionState` 新增 `targetSinceSeq`。stop 传入它选目标时那份快照的最大 seq。
   - 锁内若看到之后又出现了 `resume_claimed` 或 `run.rerun`，就拒绝（`target_changed`）。
   - 这一拒绝写拒绝审计，但不认领终态、不杀进程。它与前置的、零事件的 `target_changed` 分开返回，文案也分开。
5. **repackage。** "进程已消失"的判定遇到续跑过的运行（有 `run.rerun` 或 `resume_claimed`）一律判不合格：先 `runs settle`，settle 认 rerun 的新 pid，之后的 repackage 路径接受历史 rerun。repackage 写终态时带证明开始时的 `expectedLastSeq`。

## 仲裁结果

两方都在同一把追加锁里比对，谁先落盘谁赢：

- **settle 对续跑**：认领在先，settle 因 seq 变了被拒；证明在认领之后才开始，则从认领起重新计静默窗。settle 在先，认领因已终态被拒。
- **stop 对续跑**：stop 的快照早于认领或 rerun 时，锁内被拒。stop 的快照晚于认领、而它的认领落在 rerun 之前时，stop 按旧 pid 赢，续跑写 rerun 时被拒并清理新进程。stop 的快照晚于 rerun 时，照常停新进程。

## 威胁模型

- **防**：WAO 自己的 settle、stop、repackage 与续跑在同一 runId 上交错，留下"活 worker + 终态运行"。
- **不防，列为已知局限**：
  - 两个续跑同一运行，且后到的那个在前一个认领之后才读转录。它读到的是新 seq，认领照样成功。
  - serve 形的停止只能发 abort，无法核验。
  - 新进程起来之后、写 rerun 之前，resume 进程自己崩溃，新进程没人清理。
  - 前台认领后起进程失败，运行停在 `submitted`，留待再次续跑或 settle；后台失败照旧写 `run.error`，读作 failed。
  - 清理不释放只读树或 ephemeral 树，留给 `wao worktree reclaim`。

## 否决的备选

- **跨起进程长时间持锁**：stop 与 settle 在这段时间都进不来，而且锁超时后的行为更难推理。
- **起进程后重读状态再判**：挡不住快照更旧、但认领更晚落盘的 stop。
- **专用的续跑代次原语，用它杜绝双续跑**：双续跑是 Lead 自己发起两次的冲突，频率低；代次规则要连带改 settle、stop 与恢复流程，收益配不上改动面。
