---
read_when: 清理历史 run 与工作树、后台运行收口、Owner 看板
---
# 维护

> [使用手册](../usage.md)

## 先看这里

| 要做的事 | 最常用的写法 | 细节在 |
|---|---|---|
| 列出、搜索、统计历史运行 | `wao runs list`（`--project` 过滤）、`wao runs grep "<词>"`、`wao runs summary` | 「管理历史 run」 |
| 清掉或归档旧运行 | 先确认没有非终态运行、后台 runner 都已收尾（它只按最后一条事件的时间判龄，不看是否还在跑），再 `wao runs prune --older-than 90d --archive`（移到 `runs-archive/`，不删）；不带 `--archive` 是删除。哪些不清走见该节 | 「管理历史 run」 |
| runner 死了、运行卡在非终态 | 先 `wao runs settle` 列出候选（看 `eligible`）；再 `wao runs settle --run-id <id> --reason-file F` 干跑（理由文件须非空），确认后加 `--apply` 结算成 failed | 「管理历史 run」 |
| 停掉或查看一个后台运行 | `wao stop <runId> --observed-seq N --reason TEXT`（先 `wao status <runId>` 拿 `observedSeq`）；等待与查看见监督页 | 「后台运行的托管」，`wao manual supervise` |
| 批量清掉工作树与分支 | `wao worktree reclaim --out plan.json` 出计划（不动仓库，只在运行目录写读取缓存；打印 sha256），审过后照计划打印的整条命令执行（形如 `wao worktree reclaim --apply plan.json --expect-sha256 <hex>`，自定义运行目录时还带 `--run-dir`；分支先进 bundle） | 「批量清退 worktree 与分支（`wao worktree reclaim`）」 |
| 删工作树报 Permission denied | 上了锁的树 WAO 不删（确要删先 `git worktree unlock`）。Windows 文件锁留下残留时，先确认没有派发在进行、`runs list` 也没有非终态，并确认树里没有要留的文件——包括被 `.gitignore` 忽略的（`git -C <树> status --ignored`；`wao worktree remove` 不查这些，会一起删掉），再 `git worktree prune --expire 10.minutes` 与 `wao worktree remove .wao-worktrees/<runId>`（别用 git 的 `--force`） | 「worktree 清理失败（Permission denied）」 |
| 打开 Owner 看板 | `wao dashboard`（复用本运行目录的常驻实例，没有就拉起；`status` / `stop` / `restart`） | 「Owner 本地只读看板」 |

## 管理历史 run

```powershell
npm run cli -- runs list                    # 列出所有 run + 状态
npm run cli -- runs list --project <路径|裸名> # 按项目过滤（路径=键精确匹配，链接工作树路径选主工作树的项目；裸名/slug 不区分大小写）
npm run cli -- runs list --project @sandbox   # 特殊桶选择器：@sandbox/@scratch/@unattributed（闭集，未知值报错）
npm run cli -- runs summary                 # 状态统计
npm run cli -- runs grep "error"            # 搜索 transcript
npm run cli -- runs prune --older-than 7d   # 清理 7 天前的 run
npm run cli -- runs prune --older-than 90d --archive   # 归档 90 天前的 run（移动不删除）
npm run cli -- runs settle                  # 列出没有新鲜心跳的非终态运行，逐道门给出能否结算（只读）
npm run cli -- runs settle --run-id <id> --reason-file <f> [--apply]   # 结算成 failed（process_missing）；不带 --apply 是 dry-run
npm run cli -- runs lineage-close --run-id <id> --reason-file <f> [--apply]   # 关闭续修谱系、按门释放保留的树（不删分支，不释放会话）；不带 --apply 是 dry-run
```

`runs settle` 的进程扫描也认前台 `wao resume <runId>`：带 `--run-id`、`--resume-run-id` 或 `resume <runId>` 的进程都算 runner 还活着，结算即拒。后台运行的扫描对读不到命令行的 node 进程按创建时间收窄（早于派发 5 秒以上的不计），前台运行不收窄。会话取不出本机 pid 时，本机开机晚于该运行最后可见活动即放行（`session_rebooted`）。

`runs prune --older-than` 的删除判龄只读本 run 自身信封绑定事件（transcript 文件名 stem 即权威 runId）的末条 `ts`。尾部追加的外 run 或伪造旧 `ts` 的行翻不动在役 run；无信封的旧转录按末事件 `ts` 判龄。处置顺序：先删除或归档转录文件（`--archive` 时若目标转录已存在则跳过，附属不动）；转录处置成功后再处置 runDir 下的 `.runner-<runId>.stderr` 与 `<runs>/outputs/<runId>/` 产出目录（含半途留下的残余文件），附属处置失败或目标冲突不回滚转录，只在输出里报告。每次 `runs prune` 处置完转录后，还会查 `<runs>/outputs/` 下没有对应活转录（已被删除或归档）的 `<runId>` 目录，按本次的模式补处置：删除模式删掉；归档模式只在归档里找得到该运行的转录时搬到同月目录，找不到就跳过并报告，产出仍留在原处。清理产出前按原始枚举（根层与全部桶）确认该 runId 在盘面上已无任何 `.jsonl` 副本，任一桶读不出时跳过孤儿补处置并报告原因（读不出不当作没有）。超龄运行里，未收尾失败所在**整件事**的全部运行（同一谱系/同一场会审，含根，只留失败那个会让关线永远 root_missing）与读不出、孪生冲突的运行都不清（删除与归档两种模式一样，转录与它的 `.runner-<runId>.stderr`、产出目录都不动；`wao runs lineage-close` 带原因关线之后才可清）。只有真有超龄运行要清时才读这份清单；清单取不出来时整次拒绝清理、一份文件都不动并带上原因，不把读不出当成没有。

`--archive` 把超龄 transcript 移动（而非删除）到与 runDir 同级的 `runs-archive/<yyyy-mm>/<原文件名>`。文件名原样保留——别处的记录多以 runId 文件名为引用锚，改名会断引用。`<yyyy-mm>` 按判龄所用 `ts` 的月份分层，`ts` 无效或为 0 时按文件 mtime 的月份兜底。目标同名文件已存在时不移动、不覆盖，输出冲突行并计入 skipped——宁可不动，不可丢数据。判龄、扫描面、legacy 语义与不带 `--archive` 时完全一致。

归档后的 run 不再出现在 `runs list`、`runs metrics --summary`、`runs dashboard`、`runs grep`；按 runId 直读（status/tail/collect 等）会 ENOENT。法医取证进 `runs-archive/` 按原文件名查。

清扫 runbook（首次与例行）：

1. 跑之前确认无活跃 run（`runs list` 无非终态、后台 runner 已收尾）。被归档 run 若仍有进程在写，`appendFile` 会在 runs/ 原地重建单事件 stub，法医链断裂且下轮清扫抓不到。
2. 清扫前后各数一次 `ls runs/*.jsonl runs/projects/*/*.jsonl | wc -l`，差值应与汇总行 `Archived` 数一致。库里没有超龄文件时 `Archived 0` 是正常结果，不是故障。
3. 关闭所有占用 runs/ 文件的编辑器和 tail——归档循环无逐文件容错，Windows 上文件被占用会让 rename EPERM 中断整批。已输出的 `Archived` 行即恢复痕迹，续跑即可。
4. 逐条保留输出的 `Archived ... -> ...` 行，这是唯一的迁移审计轨迹。

清扫面边界：runDir 顶层与 `projects/*` 桶内的 `.jsonl` 及随其处置的 `.runner-<runId>.stderr` 与 `outputs/<runId>/` 产出目录；桶内文件归档后同样落在 `runs-archive/<yyyy-mm>/<原文件名>`（产出目录落在同月 `outputs/<runId>/`），不保留桶目录。其它子目录语料（`smoke/`、`verify/` 等）、顶层日志（ALERTS.log、*.log）、`.owner-run_*` 标记、`reliability-summary.json` 都不在清扫面内。`runs/reliability/` 认证转录的删除走独立通道，见 `docs/certification-runbook.md`。

## 批量清退 worktree 与分支（`wao worktree reclaim`）

派发 advisory 弹行时，按本规程处置。符合条件的干净 `persistent` 树终态已自动释放、分支一律保留（`docs/02-architecture.md` §4.3），本节清退的是其余的树与分支（含已裁决交付的线系树及其上游会话；要续接就在回收之前）。

每批收尾三步：合入 → 有交付的每一轮都记裁决（另派新运行修正时，被取代的前几轮也要记；续修谱系只裁决最终候选：采纳后代后，符合条件的祖先自动算被取代（条件见 delivery 页「验证失败采纳协议」节；拒收末代时不推导，祖先仍待裁决）；无交付的不裁决）→ 按本节回收。合入尽量快进或合并以保留原交付提交；在 main 上重建、或验证失败后采纳的，按 delivery 页「验证失败采纳协议」写 `WAO-Adopted-From` 与 `WAO-Original-Delivery` trailer，文档记落地提交的 SHA——分支未并入 main 时，文档里记它的短 SHA 会让它落进 `include_required`、回收不掉。

1. 生成计划（不动仓库；只在运行目录下写一份读取缓存 `.reclaim-facts-cache.json`，删掉它不影响结果）：`npm run cli -- worktree reclaim --cwd <repo> --out <plan.json> [--run-dir DIR] [--include <runId>]... [--ref-root <dir>]...`，打印计划 sha256、可照抄 apply 命令、分类计数与逐条回收项的审批事实（嵌套项另打目标与父树）；不传 `--run-dir` 时缺省安装根的运行目录。`--ref-root` 可重复：把该目录下的 `.md` 也纳入短 SHA 引用面（引用记录放在仓库外时用；清单记进计划，apply 按 sha 绑定）。
2. 审阅与判定：谁判定、哪些要用户同意，见 `docs/02-architecture.md` §4.3「人工清退」。`include_required` 类保留项（未并入 main，且 tip 短 SHA 被 docs/、README、`.wao/decisions/` 或 `--ref-root` 指定的目录引用，或只有分支没有树且三处无转录）判定可以回收的，带 `--include <runId>` 重新生成计划。
3. 执行：`npm run cli -- worktree reclaim --apply <plan.json> --expect-sha256 <hex> [--run-dir DIR]`。apply 重核仓库与计划绑定，一律用计划里的运行目录（不一致拒绝）；分支先进 bundle（完整历史，list-heads 含 tip）；树逐棵复核：嵌套项先重证范围（父树在册同仓、路径未变、无链接；旧形状不动）、内容指纹、逐成员现读转录后才摘，ref 比对后才删；删前对依赖被取代放行者按现状重证、其余已打包成员复核（裁决/线系/被取代三条都不满足才跳过：`delivery_packaged_undecided_now`；枚举不完整时计划不出删除项、执行跳过）；记录（计划副本、逐项结果、快照、bundle sha256）落 `<runs 同级>/runs-archive/<yyyy-mm>/worktree-reclaim-*/`，成败都落；记录写失败、目录缺失或删分支时登记读不出以非零退出码结束并列出已删部分。

清退范围：主检出与每个经核验的关联工作树（在册、同 common git dir、目录在、路径无链接/junction）下各自的 `.wao-worktrees/` 一级 `<runId>` 子目录；嵌套项在计划里记范围证明（父树、common git dir、目标真实路径）。

一律保留的形态（闭集）：事实读不出或身份无法唯一判定；范围外路径（源工作树、关联工作树本身、符号链接/junction、外仓 worktree）；运行中（非终态/近期 worker 或 WAO 事件/新鲜心跳；Lead 的裁决、谱系关闭与收集不算）；交付未收口；复用线系未闭合（线系里已有采纳记录的除外）；未裁决（已打包未决——已被取代的祖先除外——或树脏）；头指针漂移；嵌套保留；别的未终态运行以它为工作目录（`occupied_by_other_run` 带占用者，判不了 `occupancy_unprovable`，apply 删前再查）；只读 run 留下的私有克隆（`private_clone`）。已并入 main 的分支不做引用检查（提交仍从 main 可达）。已裁决或线系已关的脏树删前存补丁与未忽略新文件的副本（记录的 `dirty/`），被忽略的文件不存，计划仍标"删除即丢弃未提交内容"；备份失败、超 256 MiB、树里有目录链接时保留。runs/ 转录不动——清扫走上方 prune --archive 通道。

### 运行目录里的私有克隆

会审谱系克隆（`<run-dir>/.consult-lineage/clones/consult-<key16>-b<代数>`）不在任何源仓里，计划直接扫这个目录，单列 `lineageClones`；计划文本在 apply 之前就列出回收项与计数。回收项：席位终态、停止已核验、最后一次使用结束超过 3 天的克隆（原因 `idle`），已退役的代（`retired`），槽不再引用且没有活着运行在用的孤儿克隆（`unreferenced`）。保留：`seat_running`（含终态已落盘但停止未核验）、`recently_used`、`seat_unknown`、`clone_not_owned`（路径有链接，或顶层/分支/`origin` 对不上）、`orphan_in_use`、`slot_listing_incomplete`（槽没读全，不判孤儿）、`inventory_unreadable` / `dirty_unreadable`（判不了脏）、`clones_root_link`、`occupied_by_other_run` / `occupancy_unprovable`。apply 在与认领同一把槽锁内（孤儿按克隆名里的 key16 取同一把，锁内重读槽）重核、再证明克隆身份；树里有目录链接拒删（`tree_contains_link`）；克隆脏（已跟踪改动或未跟踪文件），或 HEAD 不等于槽里记的 SHA（被动过，其后的提交另存 `.bundle`），先按通用回收同一套判脏与备份存进记录的 `dirty/`，备份不成就保留（`dirty_backup_failed` / `dirty_backup_too_large` / `dirty_snapshot_failed`）；然后标退役再删，以整个目录是否还在判成败。结果：`removed`（目录已删而槽记录没清掉时带 `slot_clear_failed`）、`delete_failed`、`skipped`（`slot_gone`、`ownership_changed`、`already_gone`、`slot_write_failed`、`slot_io_error`、`slot_lock_failed`、`bad_item`、`dirty_not_backed_up` 等）。契约见 `docs/02-architecture.md` §4.10，用法见 `docs/usage/consult.md`。

只读复用克隆（`<run-dir>/.lead-workspace/clones/lw-<key16>-e<代数>`）单列 `leadWorkspaceClones`，不备份：最后使用结束超过 24 小时、用过它的运行都终态且停止已核验、无占用、干净、索引无隐藏标记、无独有提交才回收，其余保留并写明闭集原因。apply 在派发同一把槽锁内重新枚举槽并重核，与计划不符即跳过（`ownership_changed`）。删掉的克隆下一轮在原路径重建，会话照常续接。独立复用槽文件（`<run-dir>/.session-reuse/` 里共享槽忙时 `fresh` 派发按自己 runId 认领、带独立标记的那个条目）单列 `standaloneSlots`：它的克隆这一轮被回收（或早已不在）、它的运行终态、停止已核验且最后一次使用结束超过 24 小时才回收并删掉那个文件；共享槽没有独立标记，一个都不碰。

## 后台运行的托管

后台运行用 `run --background`（派发后 CLI 立即返回，detached runner 托管）；停止一个运行用 `wao stop`（先读 `status` 拿 `observedSeq`）；runner 不在了的非终态运行用 `runs settle` 证明后由 Lead 决定续修（`resume`）还是重派。监督见[监督](supervise.md)。

## Owner 本地只读看板

人类 Owner 可在任意目录打开本地只读网页，而不把完整 worker 活动灌入 Lead context。主用命令需一次性 `npm link`（步骤见 `AGENT_ONBOARDING.md` §4a；`npm link` 后全局 `wao` 的安装根解析见[安装与配置](install.md)的「安装本工具」）：

```powershell
wao dashboard                                       # 复用本运行目录的常驻实例，没有就拉起，然后打开浏览器
wao dashboard --no-open                             # 只打印链接
wao dashboard status                                # 查看实例；stop 停止，restart 重启
wao dashboard --port 8123 [--run-dir DIR]           # 固定端口 / 自定义 run 目录
```

行为契约：

- 每个运行目录一个常驻实例。`wao dashboard` 先核对已在跑的实例：协议、pid 与创建时间、端口归属、`/health` 的 nonce、运行目录，全对就复用；没有或确定已失效才拉起。命令随即退出，实例留在后台；不开机自启，不闲置退出。看板覆盖运行目录里的全部项目，打开落在"车道"页；`--cwd` 保留兼容，不再起作用；运行目录要已存在。
- 经全局 `wao` 调用时，看板读取的 run 目录从受信安装根解析（见[安装与配置](install.md)「安装本工具」一节的受信安装根段），不会静默落到当前目录的 `runs/`；显式 `--run-dir` 照原样使用。
- 打开的地址是 `http://127.0.0.1:<port>/v2/`（URL 只作为结构化 argv 交给系统默认处理器，不经 shell）。看板没有口令：本机任何浏览器（包括从没打开过、没有任何存储的）直接打开就看到数据，可以存书签（输 `localhost` 会跳到 `127.0.0.1`）；端口优先沿用上次的，端口真的变了就提示一句"端口变了，请用新地址"。`--no-open` 或打开失败时把地址打印一次。
- `status` 打印 pid、端口、启动时间、协议、build 与健康。`stop` 请实例自己退出，10 秒没退出就如实报错，不强杀、不删记录。`restart` 确认旧实例退出后才拉起。实例运行的代码与当前不同时，`wao dashboard` 提示 restart。
- 状态放在 `%LOCALAPPDATA%\wao\dashboard\`（Linux、macOS 为 `~/.wao-machine/dashboard/`）下，每个运行目录一个子目录，目录只许当前用户访问，核对不过就拒绝使用。
- 已接受的本机暴露：同一台电脑上的其他账户与沙箱程序能读看板。看板只绑 `127.0.0.1`，但这不阻止同机的其他账户或程序访问它。
- 旧版（v0.12.0 之前）用 `wao dashboard` 起的前台看板没有实例记录，新命令看不见也停不了它，关掉那个窗口即可。
- `/` 与 `/index.html` 302 到 `/v2/`。`runs dashboard --web` 已退役：带 `--web` 时报固定文案并指向 `wao dashboard`；不带 `--web` 的文本仪表盘不变。

看板三页：车道、项目、历史，中英文。看板不催人："等主控处理"只列真在等主控收尾的事，主控已在处理的单列，已进默认分支但没记裁决的只在历史页；卡片上的状态文字说明原因。详情的动态、交付、任务书三个页签中，动态经 `/api/worker/stream` 实时接收新事件，连不上时退回 5 秒轮询。页面只调只读接口（清单见架构 §1 的可观测性条），不做语义进度判断。看板开着时（每页）每 10 分钟读各家额度（共用一份的车道合成一格；挂 `dispatchHold`/`hideOnDashboard` 的车道不读；读额度的花费见[车道](lanes.md)「registry 配置详解」）。

安全边界：loopback + Host（每个请求）+ `Sec-Fetch-Site`（数据接口）+ GET-only、固定静态资源与 no-store/nosniff/no-referrer/严格 CSP/无 CORS opt-in、页面无 mutation 控件（不会 stop/retry/continue/repackage/decide，也不写 transcript、worktree 或配置）；没有口令，也不设 CORS 或回显客户端输入。动态文本先脱敏、清控制字符、限长；工作树外的路径不显示。分层合同见[架构](../02-architecture.md) §1 的可观测性条。

## worktree 清理失败（Permission denied）

Windows 文件锁问题。上了锁（`git worktree lock`）的树 WAO 一律不删，确要删先 `git worktree unlock`。WAO 删树用不跟进链接的 `rmSync` 加定向清本树登记（无仓库级 prune——与并发 `worktree add` 有竞争）。若仍有残留，先确认此刻没有 WAO 派发在进行、`runs list` 也无非终态（前台 `run` 先建工作树、后写首条转录，建树那一刻 `runs list` 看不到它——防的就是上面那处竞争），再手工清（别用 git 的 `--force`：它跟进 junction 删树外文件）：

```powershell
git worktree prune --expire 10.minutes
wao worktree remove .wao-worktrees/<runId>
```

只读 run 的私有克隆不在 worktree 登记里，上面两条都不删它。直接删目录之前确认三件事：`git -C <克隆> rev-list --all HEAD | git -C <源仓> cat-file --batch-check` 两条命令都没有报错，输出里没有 `missing` 行（有就是源仓缺的提交；它连 stash 也查，比 WAO 的自动检查更保守）；`git -C <克隆> worktree list` 只列出克隆自己；`git -C <克隆> status --short` 里没有要留的改动（删目录会一并丢掉）。

## codex 席位留下删不掉的临时目录

codex 车道在 Windows 沙箱里跑，席位与 worker 在系统临时目录里建的目录属于沙箱用户（`CodexSandboxOnline` / `CodexSandboxOffline`），你和它自己都删不掉，会越积越多（不影响运行结果）。在**管理员** PowerShell 里先看数量，确认没有 codex 运行在跑，再接管并删除（几百个目录要跑好几分钟，等提示符回来再关窗口；中途关了就重跑这两条，已删的不会再碰；个别刚接管、还没删掉的目录已不属于沙箱用户，按目录名手工删）：

```powershell
$d = Get-ChildItem $env:TEMP -Directory | Where-Object { (Get-Acl $_.FullName).Owner -like '*CodexSandbox*' }; $d.Count
$d | ForEach-Object { takeown /f $_.FullName /r /d y > $null; icacls $_.FullName /grant "${env:USERNAME}:(OI)(CI)F" /t /q > $null; Remove-Item $_.FullName -Recurse -Force }
```
