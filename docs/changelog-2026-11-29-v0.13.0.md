# Changelog 2026-11-29 — v0.13.0 发版快照（v0.12.0 → v0.13.0）

> ⏳ **本文件是过程类别（Process Log）的时间冻结快照，不是现行契约源。**（分类标准：`docs/ssot.md` §1.4）
> 冻结日期：2026-11-29。发版依据与版本策略：`.wao/decisions/0038-semver-adoption-and-release-baseline.md`（维护者私有记录），0.x 的版本号映射与快照条款由 `.wao/decisions/0109-0x-version-bump-by-upgrade-action.md`（维护者私有记录）部分取代；发版动作：`docs/milestone-discipline.md` §9。
> 范围：tag `v0.12.0` → tag `v0.13.0`：第 162a、162b 批，决定 0138、0139（另有 0012、0038、0069、0096、0119、0124 的修订）；glm-pro 车道换模型；11-29 harness 巡检。里程碑进度唯一权威：`docs/roadmap.md`；本文件只记发版时点的范围汇总与证据指针，不复制契约正文。发版门槛证据在打标后追加总量与发版记录。

## 主题分组（按用户可感知的能力）

### daemon 退役

- 删除 daemon、supervisor、daemon 健康采样与 CLI `daemon` 子命令；`wao daemon …` 按未知命令报错。后台运行只由脱离 runner 驱动，resume-on-start 不替代——runner 不在的运行由 `runs settle` 证明，之后续修还是重派由 Lead 决定（决定 0138，第 162a 批，TD-368、TD-45、TD-46、TD-47 关）。
- `runs settle` 与验证者缺席证明去掉 daemon 门（五道门），`daemon_owned` 退出拒绝闭集；`run_status` 与 `lead_preflight` 的 runner 缺席证明以调用方传了非 null 的证明依赖为开关，生产接线缺省传空对象。
- 组件层停止演练（process-form）改走 `run --background` → `status` → `wao stop`：要 stop 回执 `outcome=killed`、核验通过、终态恰一条、没有 `run.timed_out`，并复用 settle 门 3 的同一扫描确认 runner 已退出；失败时对同一 runId 有界收尾。
- `install.ps1` 补认 `src/daemonSupervisor.js`，升级时旧 daemon/supervisor 还在跑就拒绝。

### 续跑与 settle、stop、repackage 的仲裁

- `RunManager.resume` 在起进程之前以新理由码 `resume_claimed` 带 `expectedLastSeq` 原子认领；认领被拒是具名冲突 `resume_claim_conflict`（`observed_seq_changed | terminal | rerun_rejected`），不写 `run.error`、不把运行判失败（决定 0139，第 162b 批，TD-377 关）。
- `run.rerun` 用"未终态才写"的原子追加；被拒或起进程后出错时，停掉新进程并核验（根进程），结果记成 `path=resume_claim_cleanup` 的停止事实；serve 会话有静默探针时用探针核验，总期限 30 秒。
- stop 在锁内校验目标：读完快照之后出现续跑认领或重放就拒绝（有拒绝审计、零终态、零击杀）；前置的 `target_changed` 也认续跑认领。
- repackage 的"进程已消失"候选遇到续跑过的运行判不合格（先 `runs settle`）；写终态带证明开始时的 `expectedLastSeq`。
- 状态面在续跑清理未核验通过时保守报 `runtime_quiet_unverified`；读侧保留历史理由码 `replay_respawned`、`daemon_stop`、`ipc_stop`（`LEGACY_STATE_CHANGE_REASONS`），写侧不再写它们。

### 车道与巡检

- glm-pro 换回 GLM-5.4，成本档 1 → 1.5（Owner：官方没涨价，但体感额度变贵、消耗很快，不能无条件当默认干活 worker）；画像星级仍测在 GLM-5.3 上，标待复核。
- 11-29 harness 巡检：zcode 4.0.0、dsh 0.2.2-rc.5 为官方最新；claude-code 2.1.330、codex 0.171.0、kimi 2.7.2 落后，Owner"允许暂缓"（TD-393 关）。画像补两条实测注意事项（glm-pro 额度 429、deepseek-flash 越界写意图被拦）。
- deepseek-pro 的 reliability 常驻豁免记入决定 0038 修订条（见下文"reliability 豁免"）。

## 升级须知

- **要动手**：从 v0.12.0 及以前升级，切换前先用**旧版**命令停掉 supervisor 与 daemon——先 `wao daemon supervisor stop`，再 `wao daemon stop`；新版 `wao daemon` 已按未知命令报错。`install.ps1` 会先查本安装下仍在跑的 WAO 进程（含旧 daemon/supervisor），有就停下、不拉取。
- **可以删**：`runs/` 根下残留的 `daemon.json`、`daemon-health.json`、`daemon-supervisor.json` 不再有 WAO 代码当 daemon 状态读；canonical runner 的 runs 卫生守卫仍把它们当非套件写入。
- **要知道**：resume 冲突回 `resume_claim_conflict`，后台委托回包 `resumed:true` 不等于续跑成功，以转录为准；stop 新增"锁内目标已变"的拒绝（固定文案写明已写拒绝审计、没有认领终态、没有击杀）；续跑过的运行要 repackage 先 `runs settle`。
- **要知道**：写侧理由码 `replay_respawned` 换成 `resume_claimed`，`daemon_stop`、`ipc_stop` 移出写侧闭集；按理由码过滤转录的外部工具要同步。
- **要动手**：重启所有 MCP 宿主，包括 ZCode 桌面版（从托盘退出）。

## 本次发版自带的变化

- package.json `version` 0.12.0 → 0.13.0（MINOR：CLI `daemon` 子命令移除，升级前要停旧 daemon，决定 0109）。
- deepseek-pro 常驻豁免写进决定 0038 修订条，发版检查单第 5 步改为指向它（dd8ce504）。

## SSOT 核查（§9 第 0 步）

- 机械部分（dev/rel-0.13.0，2026-11-29）：`npm run map` 的"完全不可达""只经弱边可达"两栏为空；"只经中边可达"80 个（上一版 81 个），都是按目录加载的 kimi 夹具、归档文档、证据文件与 playbook，本周期没有新面孔（新增文件只有决定 0138、0139，均有链接）。横切守卫组全过。
- 人工判断：按批次切两段，每段一份只读任务书、一场单席会审（deepseek-flash），两段都判 PASS_WITH_NOTES，注记在 d7e6936a 一并修掉：
  - consult_2026112914235726909m4pl（第 162a 批，daemon 退役）：排障 §8.2 与 `docs/testing.md` 漏了"升级时没排干的旧 daemon"这一 runs-guard 成因；TD-379 的"六道门"注明是当时；决定 0138 第 7 条"读侧本就不校验取值"不全对、决定 0060 的并发写者也随之变化（0138 加修订行）；roadmap M7 行改成指针；TD-391 补上两段指纹与 claude-code 缺的演练形状。
  - consult_20261129142427571bawul0（glm-pro、第 162b 批、巡检）：认证规程基线行仍写"Owner 待定"；`concurrent_terminal_ineligible` 的说明只讲了并发终态一种；监督页 `run.stop_verified` 的含义缺保守例外、前置 `target_changed` 只写"被重放过"、手册写了内部字段名 `targetChangedUnderLock`；调度页缺前台 `resume --wait` 的冲突回包；决定 0069、0124 缺修订行、0139 的索引行补上修订对象；TD-392 指针补 settle、repackage；TD-163 注明本批只覆盖新路径。架构文档同步了前置校验的说法，字节反而少了（132,641 / 132,700）。
- 判为不改：
  - 认领后续跑进程崩溃、settle 可能把运行判终态而孤儿进程还在：决定 0139 已列为已知局限，没有待办动作，不单开台账。
  - 架构文档离字节上限只剩约 60 字节：本版没抬帽，下次新增架构句子前按 `docs/ssot.md` §4 由 Owner 决定抬帽或改成指针。

## reliability 豁免（Owner 具名）

- deepseek-pro：常驻豁免，记在决定 0038 修订条。Owner 原话（2026-11-29，本版发版开始时）："deepseek-pro永远豁免 —— 直到那一天我提醒你这个模型真的更新上线了"。本版未派发、未探测。状态是"豁免"，不是"通过"。

## 发版门槛证据（2026-11-29，本地实跑）

- 全量 `npm test`（dev/rel-0.13.0 的 c67175d5，经 `suite-health/telemetry/suite-run.ps1` 同步记录机器状态）：verdict=pass，404/404，isolation 0，runsGuard clean，1193 s（14:47–15:07Z）。
- reliability 逐车道（主检出 c67175d5，串行，15:07–15:20Z）：
  - certified（strict-dispatch）：astra、sol。
  - conditional（supervised-dispatch）：glm-flash、glm-pro（本版在 GLM-5.4 上重认证）、kimi、deepseek-flash、opus、fable、sonnet。
  - kimi 首跑红：scorecard 那一轮 `provider.connection_error: fetch failed`（连 kimi 服务端失败），判 draft-only；单独重跑一次通过（conditional）。首红日志保留在 Lead 本地。
  - deepseek-pro：常驻豁免，未跑（见上节）。
- `npm run smoke`：通过（15:18Z，回复 "smoke ok"）。

## 总量

18 个提交（含 v0.12.0 打标后的总量补记、发版提交、证据提交），125 个文件，+3,189 / −4,276 行（`git diff --shortstat v0.12.0 v0.13.0`）。

## 发版记录

- tag：`v0.13.0`（annotated，tag 对象 31713c57 → 提交 0aa5035c，正文载门槛证据与 deepseek-pro 常驻豁免原话）；推送顺序：先 main，后 tag（2026-11-29 约 15:21Z）。
- main 以快进合入候选，没有压缩。
