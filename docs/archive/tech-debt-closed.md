# 技术债：已了结清单

从台账移出的条目，一条一行（不超过 500 字节），只追加。更早偿还的条目在 [`tech-debt-repaid.md`](./tech-debt-repaid.md)。

表中前 80 行是 2026-10-13 台账重建时判定为已了结的旧条目：「了结依据」引自旧表原文，或写明当时的裁定理由；完整原文见 [`tech-debt-2026-10-13.md`](./tech-debt-2026-10-13.md)。此后的行按了结的先后追加，写的是了结时的依据。

| 编号 | 问题 | 了结依据 |
|---|---|---|
| TD-23 | portAllocator 已实现但 RunManager 未接入，并行实例的端口分配仍未走统一分配器 | 只服务 opencode-serve 的并行实例；opencode 后端不再投入（Owner 2026-10-12） |
| TD-24 | opencode token 只统计 session 级累计而非分轮增量，多轮下仍可能偏高，无法精确归因 | opencode 的 token 统计口径；opencode 后端不再投入（Owner 2026-10-12） |
| TD-81 | TD 表的偿还声明与代码事实之间仍缺机器校验，标为已偿还但代码回退时没有测试会红 | 守的是旧台账「已偿还」节的填写一致性；台账重建后该节不存在 |
| TD-82 | Lead 仍倾向自做而非派工，declare 只是曝光式声明，派工率与使用模式是否改变尚待真实验证 | 工具已落地，剩下的是「观察 Lead 行为是否改变」，没有待办动作 |
| TD-83 | 阶段 pipeline 只能靠声明与 dashboard 缺口曝光，Lead 仍可跳步，是否被引导走完各阶段尚待真实验证 | 机制已落地，剩下的是「观察 Lead 是否走完流程」，没有待办动作 |
| TD-85 | 交付物里写出的 declare/stage 命令文本与实际执行之间没有机器校验，声明可被伪造，只靠纪律与曝光 | 「交付文本里的声明可伪造」只靠纪律，裁定为观察项，没有待办动作 |
| TD-87 | kimi-code backend 不上报 usage，tokenBudget 对其静默失效，根因未修，仅靠 validate 警告提示 | kimi-code 车道已停用，后端的限制并入 TD-117 |
| TD-88 | 派工比自做多一次开销，控制平面看不见 Lead 原生工具调用，自做零摩擦逃逸的根因仍在，降摩擦效果待验证 | 降摩擦工具已落地，剩下的是「观察派工行为是否改变」，没有待办动作 |
| TD-92 | 客观摩擦靠 Lead 手动记录，触发偏晚易遗漏 | 🟢 已落地（2026-07-08）；未覆盖的三项写明是架构上限或已有替代 |
| TD-93 | 块注释含字面量 */ 致整文件解析失败，且缺语法级 smoke 测试 | 旧表原文：「🟢 已修复（2026-07-08）」 |
| TD-116 | coder_hq 脱离 wrapper 直驱 zcode CLI 的迁移构想，Owner 裁定放弃并保持 claude-code | 旧表原文：「放弃迁移，保持 claude-code」 |
| TD-120 | 值指纹守卫把当前策略值写死在断言里，合法变更需双份维护，漏改即假红、留旧值即冻结漂移 | **已转换**（2026-08-15，含会审返工）；余下是一条写法原则，已并入 AGENTS.md 的文档规则 |
| TD-129 | 假 canary 注释让断言看似设防实则无效，转录 SSOT 文档半句矛盾，绑定查找在续跑与活动函数中纪律不一致 | 四项均已修；「全库夹具大扫除不做」是明示取舍 |
| TD-137 | CLI 摩擦四项：runs 裸列表旧优先、三等待上限无交叉提示、runId UTC 无记载、allowedPaths 不收目录 | 旧表原文：「已偿还（2026-08-23 正式批次」 |
| TD-145 | 只读声明的纯咨询 run 零证据，被 scorecard 一律打 hasEvidence 噪声 warn | 旧表原文：「已偿还（2026-08-23，Owner 批准 TDD 小批次」 |
| TD-147 | 上游 stealth 路由对特定请求字段组合静默返回空响应，导致 run 空转 empty_diff | 旧表原文：「2026-09-17 终结：Owner 裁定 coder_ox lane 退役」 |
| TD-148 | 前台 run 观察窗到期会打断事件流并杀死仍在自验的 worker，父进程退出还连坐子进程 | 等待到期不再中止 worker（ADR 0030，见 TD-151 的偿还记录） |
| TD-150 | 上游回归时 run 呈现 completed、零用量、零文本与空交付，转录无异常标记，只能手工定位 | 批 B 已偿还；knsoic 变体写明「显式不覆盖」 |
| TD-151 | wait-timeout到期abort杀worker，后台与resume同患挂起连坐，派发生命周期不统一 | 已偿还（2026-09-18，ADR 0030 落地）；测试缺口由 TD-163 跟踪 |
| TD-152 | 守卫撞车时的内建退避重试未获批，工作区绑定归因只有雏形、仍处观察 | 内建重试未获批，归因「维持观察」，没有待办动作 |
| TD-154 | 观察窗上下限四处碎片化、bundle私藏常量，与执行死线族语义易混淆 | 旧表原文：「档位提案关闭，降级触发式观察」 |
| TD-155 | 手写区与生成层双写同一承重内容时，漂移只能靠人记得改两处，新增双写须随附绑定断言 | 是一条写法纪律（手写区与生成层双写须配绑定断言），已并入 AGENTS.md 的文档规则 |
| TD-157 | 契约校验不探测引用路径存在性，路径写错拖到验证阶段才爆炸 | 旧表原文：「为已知限制（已记账），无其他未竟事项」 |
| TD-159 | 验证失败但工件合格时机器面无出路，reverify误用会烧掉唯一杠杆 | 旧表原文：「已偿还（2026-08-24 同批；Lead 直接实现」 |
| TD-162 | 能力对照表已迁入生成层，registry check 的 CLI help 澄清仍未落地 | 能力对照表已迁入生成层；余下的 `registry check` 帮助文字并入 TD-161 |
| TD-165 | canonical runner无超时杀停，测试挂死即无限期停摆拖垮整波 | 全量 235/235 绿；两项残余写明是有文档的可恢复态 |
| TD-166 | SKILL.md 精简已上线，仍需在真实会话中观察指针读取次数，判断是否切得太碎 | 瘦身已上线，余下是「观察指针读取次数」，没有待办动作 |
| TD-167 | 死run遗留worktree槽位卡派发且报错不指路；scratch指引与守卫白名单打架 | 旧表原文：「已偿还（2026-09-19 顺手小批」 |
| TD-173 | 全量套件已撞本机容量墙，per-test 600s 上限的推导基准被推翻 | 测试预算已按实测重定并经 Owner 追认（2026-10-02，决定 0041） |
| TD-175 | 会审 findings 的处置尚未闭合 | 代码面三项均已修并钉测试；治理项 Owner 2026-10-02 明示追认 |
| TD-187 | seat-certify 索引化阅读试点不满足自足判据，已回退并恢复全文五文件必读入口 | 旧表原文：「已闭合（2026-09-25 Owner 授权回退」 |
| TD-188 | 交付续接曾把本地进程标识当 provider 会话标识致续接失败，已修复，历史 proc-only 记录刻意不迁移 | 旧表原文：「已修复（2026-09-27；候选」 |
| TD-189 | 交付验证测试曾有证明力缺口（缺 PID 即跳过退出证明、外部 sleep 未执行仍通过等），已修复并集成 | 旧表原文：「已验收并按 Owner 批准集成」 |
| TD-192 | 主技术债台账单文件无界增长，已闭合条目原地堆积，认证与契约编辑治理面反复全额征收大文件读取税 | 旧表原文：「✅ 已执行」 |
| TD-198 | deepseek-acp 拒绝相对 cwd 致派发失败；相对 cwd 事实记录致交付审阅 fail-closed | 旧表原文：「✅ 已修已关闭（2026-10-03 已实现」 |
| TD-200 | diagnose 对非终态误称已完成、summary 答非所问、MCP 与 CLI 命名漂移 | 旧表原文：「✅ 已偿还（2026-10-02 关闭批」 |
| TD-202 | 卫生告警疲劳：每次派发弹分支与工作树计数，处置被绕过、帽被抬而非清理 | 警报疲劳根修；帽的清退已于同日完成（决定 0042） |
| TD-203 | --agent 模式下 ambient 回退探针真失败会翻 allPass，认证对象误拿失败退出码 | 旧表原文：「已实施（ambient 失败不翻 allPass」 |
| TD-205 | opencodeServe.request 在 !ok 时把响应正文回显进错误文本，可能泄漏整页 HTML | opencode 后端的错误回显面；opencode 后端不再投入（Owner 2026-10-12） |
| TD-207 | consult 渲染只显示开场白，席位全文丢失于呈现层（数据未丢） | 旧表原文：「✅ 已修已关闭（2026-10-09」 |
| TD-208 | 身份探针仅读进程 env，长命 shell 无该 token 时即失败 | 旧表原文：「✅ 已偿还（2026-10-03）」 |
| TD-211 | harness 能力与验证进度散在多处，拟建独立矩阵文档被否、stash 悬挂 | 旧表原文：「⚪ 归档（2026-10-06）：诉求转 TD-212」 |
| TD-213 | 失败与超时报文缺下一步指引，Lead 需自行探查 run 状态 | 旧表原文：「✅ 已偿还（2026-10-06 收窄版）」 |
| TD-214 | worktree 验证用陈旧 fixture 会假红，fixture 与 live 视角可漂移 | 旧表原文：「✅ 已偿还（2026-10-06）：方案 B 落地」 |
| TD-215 | 长验证超宿主传输上限报 TransportError，需手工轮询 | 旧表原文：「✅ 已偿还（2026-10-06）：有界等待」 |
| TD-217 | consult 席位失败返回空手，无重试续办面，需手工多轮补派 | 旧表原文：「⚪ 撤销独立立项（2026-10-06 三方会审）」 |
| TD-218 | doctor 不检查车道 env 块承重变量，缺变量要到运行期才炸 | 旧表原文：「✅ 已偿还（2026-10-06）：backend 声明表」 |
| TD-221 | 临时隔离目录致用户级技能对派发 worker 不可见且行为无文档明示 | 旧表原文：「✅ 已收口（2026-10-07 Owner 裁定」 |
| TD-224 | collect compact too_large 无降级指路，full 模式长报告切条阅读破碎 | 旧表原文：「✅ 已修已关闭（2026-10-08」 |
| TD-226 | repackage 曾对完全合格的 backend_failed 候选返回裸错误，无拒绝理由与错误事件，零可诊断性 | 旧表原文：「✅ 已修已关闭」 |
| TD-227 | 派发期缺确定性预检，目录形式测试参数与裸 node 选用等根因本可在派发时拦住却漏过 | 旧表原文：「✅ 已修已关闭」 |
| TD-228 | 看板命令退出码永久 unknown 不再升级，correction 类别被渲染成 other | 旧表原文：「✅ 已修已关闭」 |
| TD-229 | native 通道隔离副本续期后新令牌只落副本随目录销毁，原件旧令牌作废致反复登出 | 旧表原文：「✅ 已修已关闭」 |
| TD-230 | 交付验证环境不受部署级开关与 worker 血统标记的环境钉保护，含派发族测试的验证必假红 | 旧表原文：「✅ 已修已关闭」 |
| TD-232 | 终态重取失败时看板先清空最后好快照，呈空加 stale，违保留最后好快照原则 | 旧表原文：「✅ 已修已关闭」 |
| TD-233 | backend_failed 候选打包后写入前崩溃的窗口，重试永久 worktree_unusable，恢复路径不对称 | 旧表原文：「✅ 已修已关闭」 |
| TD-234 | transcript 十处锁内读失败吞成空数组，可能向未读成功的转录追加重复事实 | 旧表原文：「✅ 已修已关闭」 |
| TD-235 | 并发 repackage 回退失败时防洗白守卫按旧测值误放行；readMaxSeq 吞读失败为 0 | 旧表原文：「✅ 已修已关闭」 |
| TD-236 | 交付相关 git 子进程未禁用 replace objects，可被 graft 或整体替换伪造提交欺骗 | 旧表原文：「✅ 已修已关闭」 |
| TD-237 | server 跑旧代码时工具行为与检出不符无从识破，验证闸持有对消费者沉默，指引行缺 drilldown | ✅ 已修已关闭（2026-10-08）；余下的认证欠账问题已由 Owner 裁定 conditional 可接受（决定 0073） |
| TD-238 | 坏 cursor 错误文案塌缩无可行动指引；期望锚仅接受完整哈希拒绝短前缀 | 旧表原文：「✅ 已修已关闭」 |
| TD-239 | runStop 告警在 runDir 缺省时回落进程 cwd 写进仓库根，污染工作区致期望锚被拒 | 旧表原文：「✅ 已修已关闭」 |
| TD-240 | 拒收或人工采纳后的 Lead 侧集成验证无承载命令，只能手搓临时 worktree 加聚焦测试 | 旧表原文：「✅ 已修已关闭」 |
| TD-242 | 两个 CLI 测试长期红被误归因为 PATH 基线，实为席位矩阵重构后的陈旧夹具 | 旧表原文：「✅ 已修已关闭」 |
| TD-246 | 豁免标记可经 agentEnv 继承注入，worker 横幅与守卫矛盾，kimi-web 两臂可达性未明 | ✅ 已修已关闭（2026-10-10）；doctor 检查豁免标记是未采纳的建议 |
| TD-247 | runsGuard 亮红时新增条目缺归属证据行，来源无法定位 | 旧表原文：「✅ 已修已关闭」 |
| TD-249 | 守卫快照只下探一层，已有项目桶内新增 run 不可见 | 旧表原文：「✅ 已修已关闭」 |
| TD-251 | 隔离 worktree 持久化默认无回收终点，树只增不减 | 旧表原文：「✅ 已修已关闭」 |
| TD-252 | kimi-code 历史转录无法认领的限制仍保留，归档面与归档桶认领面的真机验证也未执行 | 余下的是 kimi-code 车道的会话清理；该车道已停用（TD-117） |
| TD-253 | worker serve 的正式车道迁移尚未实施，家目录分离与技能面收窄的收尾仍等 Owner 点名 | kimi 车道已迁到私有主目录的 serve（决定 0074） |
| TD-255 | 套件自干扰三案：波内恒 missing、间歇翻红机制未定、登记册洗白门曾恒拒 | ✅ 已修已关闭（2026-10-11，决定 0059）；间歇失败的后续归因由 TD-181 跟踪 |
| TD-256 | doctor 缺门禁可见性检查且作用域读器为死臂，收账出口与占用门存在死路径 | ✅ 已修已关闭（2026-10-11）；陈旧心跳与认领文件写明只登记不清 |
| TD-257 | README/AGENT_ONBOARDING/llms.txt/changelog 等 onboarding 文档漂移过时 | 旧表原文：「✅ 已修已关闭」 |
| TD-258 | onboarding key 探测漏 kimi-web/deepseek 原生车道；KIMI_WEB_TOKEN 获取文档缺位 | 旧表原文：「✅ 已修已关闭」 |
| TD-259 | 示例模板 glm-flash 缺承重 env 桥、kimi serveUrl 端口与人用 serve 冲突 | 旧表原文：「✅ 已修已关闭」 |
| TD-261 | serve recycle 在 serve 已死时因观测门整体拒绝，重启步还可能因可执行文件解析失败而崩溃 | ✅ 已修已关闭（2026-10-12，决定 0063）；留下的边界记在决定里 |
| TD-262 | 只读树与分支仍有两处回收泄漏：荚占用句柄时不触发回收，崩溃恢复续跑不恢复释放参数 | ✅ 已修已关闭（2026-10-12，决定 0063）；留下的边界记在决定里 |
| TD-263 | seatRoleOf 的 roleStem 分类层生产零接线，误导读者 | 旧表原文：「✅ 已修已关闭」 |
| TD-264 | 对抗性派生终局未落地，人工席位声明仍是体检面唯一分类输入，属过渡态 | ✅ 已修已关闭（2026-10-12，决定 0065） |
| TD-265 | wao stop 对 zcode 运行不生效，非进程占位且无服务地址的会话落进错误分支，运行只能等停滞门 | ✅ 已偿还（2026-10-12，决定 0067）；留下的两项是与 proc 路由同等的已知边界 |
| TD-268 | 会审收据的字段取值在选项互为前缀时记成较短的那个（两席都写 MERGE_AFTER_FIXES，收据记成 MERGE） | 字段值改为整词匹配，声明值不再命中更长取值的前缀（会审链路批次） |
| TD-275 | kimi 偶发把最终答案发成两段相同的文本帧，WAO 按帧拼接后答案重复 | kimi-web 后端略去与上一帧逐字相同的长文本帧，并在事件流里说明略去了几帧（会审链路批次）。真实的重复帧是偶发的，修复后还没有再遇到 |
| TD-282 | 会审或运行超过等待窗口（上限 10 分钟）后没有「继续等」的出口；席位全文和过长的最终回答要调用方自己分页拼接 | 扇出后即落组记录并报出 consultId；新增 `consult wait`；`consult show --seat --out` 与 `collect --final --out` 把全文写进文件（会审链路批次）。等待上限仍是 10 分钟，改为可反复等待 |
| TD-269 | MCP 的 run_consult 改为使用绑定的工作区后，还没有在不提供 roots 的宿主上做过真实调用 | 按桌面端的注册方式在项目外启动服务、客户端不提供 roots：未绑定时派发前拒绝；workspace_select 后一席会审完成，记录落在项目的 .wao/runs/consults，席位在项目的工作树里运行（consult_20261014045643074g0h222） |
| TD-177 | 使用手册以外的现行文档正文仍夹着过程历史 | architecture、certification-runbook、troubleshooting、ssot、team-roles、milestone-discipline、AGENT_ONBOARDING、smoke-guide 与模块页逐份改写为现状描述（两个文档批次），architecture 与 troubleshooting 的字节上限随体量下调；配置注释的同类问题见 TD-295 |
| TD-277 | kimi worker serve 的环境仍带 Lead 宿主的会话变量（`CLAUDE*` 等） | serve 的环境剔除规则加上 `CLAUDE*` / `ANTHROPIC*`（不分大小写），按需拉起、recycle 与手动脚本同一套（`stripServeEnvVars`） |
| TD-278 | kimi worker serve 拉起后一直运行到关机；Owner 已裁定改为空闲退出 | WAO 拉起的 serve 带空闲看护：两面会话列表连续 30 分钟空闲，抢启动锁复核后优雅关停，下一次派发重新拉起（决定 0079） |
| TD-279 | `serve recycle` 不核对新 serve 落在哪个端口，也不取车道声明的工作区作默认值 | recycle 的 `--workspace-dir` 缺省取车道的 `serveWorkspaceDir`；重启后核对子进程落在哪个端口，被挤走就请它优雅退出并记 `ready:false`（与按需拉起共用 `settleOwnServeChild`） |
| TD-161 | `registry check` 只查 opencode serve，命名和帮助文字容易让人当成车道健康检查；各车道的就绪检查没有 | `registry check` 对非 opencode-serve 车道写明它只探 opencode-serve，车道就绪看 `wao lanes`、环境看 `wao doctor`；帮助行同样指路 |
| TD-276 | 声明了 kimiHome 的车道，token 文件是否就绪在 registry_list / doctor 里看不出来 | kimiHome 车道以 token 文件为凭据：`registry_list` 的 `credentialAvailability`、`wao lanes` 的 `readyState`、`wao doctor` 都按文件给出 |
| TD-297 | zcode backend 声明不支持在途纠偏，依据是 0.16.9 的方法表；本机更新后的 bundle 已有 steer 事件与 steerable 活动轮 | 真机（GLM-5.3-Flash）：活动轮里再发 `session/send` 返回 -32010「A prompt is already running for this session」，协议方法表里没有注入活动轮的方法；声明维持 false，翻转条件写在 zcode.js 与 factory.js 的说明里 |
| TD-283 | 车道暂停说明只写在画像展示文字里，派发和会审选席时不出现 | 车道表 `config/lanes.json` 的 `dispatchHold` 是暂停说明唯一的家；`registry_list`、`registry list`、`wao lanes` 与 CLI 派发、会审席位的提示都由它现算，只提示不拦截；画像里的原话移除（决定 0080） |
| TD-296 | canonicalRunner 的 TD-255 端到端用例在 worker 语境里必红（runner 在 worker 语境按决定 0054 关闭自动裁定） | `runTd255RegistryCase` 显式传 `workerContext: false`，不再依赖运行环境；worker 语境下不裁定另有专门用例 |
| TD-299 | 车道当前型号在配置之外有没人核对的副本（文档、模板注释、测试字面值），升级后悄悄过时 | 现行文档与模板注释不写当前车道型号，`docs-consistency.test.js` 按 `config/lanes.json` 现算核对（具体型号的事实用就地标记）；测试字面值钉改为关系检查，W3a 快照与 W1 夹具照旧同 diff 改（决定 0081） |
| TD-284 | Lead 看不出 MCP 服务进程加载的是哪一版代码 | `lead_preflight` 已有的 server build 一行给出服务进程启动时的 HEAD 与检出是否变化，变了出 warning 提示重启宿主；缺的是说明，已写进 `docs/usage/host.md` 的 `lead_preflight` 一节 |
| TD-285 | 用分支代码对真实车道做验证没有成文做法，证据容易落在临时目录 | `docs/testing.md`「用真实车道试用分支代码」写明做法：注册表指向主检出的私有注册表，运行目录用主检出的 `runs/`，MCP 面在工作树里起分支的服务 |
| TD-286 | MCP 工具面的 hostVisible 没有测试守着 | `m12-10-tool-surface.test.js` 加了 hostVisible 冻结线（口径同测量脚本，决定 0078 修订）；23 条描述改为紧凑形，description 11510 → 10125 B，hostVisible 22084 → 20699 B |
| TD-289 | run_delivery_review_bundle 的描述把省略 waitMs 写成即时快照，实际等 270 秒 | 描述写明省略时的默认等待，数值由常量插值；测试从描述取数，再与不带 waitMs 调用时的实际等待比对 |
| TD-287 | 四处偶发失败的测试（mcpBind TXN-03/04、genSurfaceEntry、3B-C4、runManager TD-5） | mcpBind 是回滚时替换或删除文件遇 Windows 占用报 EPERM，改用 `src/atomicWriteSync.js` 有界重试（同 TD-71）；runManager 等待退出前汇合到期事实的写入；3B-C4 等子进程写完的信号；genSurfaceEntry 去掉整目录改名（未复现） |
| TD-288 | 全局命令要写 `wao wao doctor`，帮助页一整屏夹内部编号，`run` 帮助行漏参数 | 顶层裸写的 wao 子命令直接执行（两侧名字不相交有测试）；帮助文本去掉内部编号、一条命令一行，`run` / `spawn` 列出实际参数 |
| TD-290 | 配置键 portRange 没有任何消费者 | 从 `config/default.json` 与 `src/cli.js` 的缺省值里删掉 |
| TD-300 | 安装根提示 `WAO_INSTALL_ROOT` 进了交付验证命令 | 交付验证（含 verify-commit）与验收脚本的环境剥掉它；worker 子进程环境是白名单，本来不含它；WAO 自己重新拉起的 runner、daemon 保留 |
| TD-301 | 后台派发不传 `--isolate` / `--no-isolate` / `--tag` | 后台路径复用前台的 `resolveIsolateFlag`，三态经 runner 原样传到 `RunManager.start`，交付与只读照旧强制隔离；多个 `--tag` 前后台都全部保留（前台原先也只留最后一个） |
| TD-295 | 配置文件的 `_comment` 夹着决定号、批次号、TD 号与日期，入库模板会被用户整份复制 | 五份配置的 17 条 `_comment*` 改为现状描述；`docs-consistency.test.js` 守卫这五份文件的注释不得出现决定号、TD 号、日期 |
| TD-291 | zcode 车道额度耗尽时转录里看不到上游的失败与重试 | backend 读本轮主轮请求的 `model.request.status`：已安排的重试在退避窗内算第四种生命体征（零载荷 `provider_retry`）；收口文案带上游摘要，诊断按尝试链把 429 归 provider_capacity、401/403 归 provider_auth |
| TD-298 | kimi-web 的静默收口在诊断里落 `unknown`，不说明是哪道门 | 诊断给 kimi-web 收口建门表（现行 5 种、历史 2 种文案），serve 不应答归 unknown，其余归 provider_disconnect；真实转录里 11 个历史停滞从 unknown 改归 provider_disconnect |
| TD-302 | MCP 的工作区绑定存在服务进程内存里，多个会话落到同一进程时会串，可能派错项目 | 会动工作区的 9 个 MCP 工具只按本次调用给出的 `expectedWorkspaceRoot` 执行并当场核验，不读进程级选择；已有运行的工具核对运行归属；只读工具照旧跟随选择并标明范围（0021 修订，Owner 批准收窄） |
| TD-305 | 交付隔离门对已存在的工作树内文件调 `realpathSync.native`，失败即判 `write_intent_physical_unresolved` 并终止运行，不重试、不记错误码 | 失败码为 EBUSY/EPERM/EACCES/ENOENT 时整段判定重做（最多 3 次，等 25/100/250 ms），仍无法证明才 fail closed；违规事件带闭集 `errorCode`，诊断事实附上 |
| TD-303 | 别的项目的 Lead 发现的 WAO 问题没有送到 WAO 开发侧的通道，只能写进宿主仓库、靠 Owner 转告 | `wao feedback submit/list/show/close` 写进主检出下的本机收件箱 `.wao/inbox/`（不进 git；任何入口、任何工作树都落到同一处）；`npm run hygiene` 在有未处理条目时多一行提示；决定 0083 |
| TD-293 | 架构 §3.2 与使用手册的事件清单缺了代码写出的 30 种事件，守卫只比两张表、不查代码写了什么 | 事件登记表 `src/transcriptEvents.js`（68 种）是唯一编辑处，清单由 `npm run gen:surface` 生成；所有写出口共用一个序列化函数查表，测试里严格模式下写出未登记类型即红 |
| TD-306 | 在开发工作树里派发的交付运行，运行树嵌在 `.dev/wt/<批>/.wao-worktrees/` 下，`wao worktree reclaim` 把它们算作范围外、永不清退 | 清退纳入经核验的关联工作树（在册、同 common dir、路径无链接）下的运行树：计划记范围证明，apply 删除前重证；重名一律保留并挡住外层树；运行树的位置不变 |
| TD-144 | 宿主进程 env 块不随注册表刷新，setx 后启动的宿主派发报凭据缺失，且无标准补救文档 | 凭据解析已桥接 Windows 注册表（HKCU\Environment，每次派发现读、无缓存：src/application/credentialReadiness.js:7-20，e2cc0b9）；补救文档在 docs/troubleshooting.md §1.6（53e0387） |
| TD-172 | 无会话的非终态 run 无法 stop 与结算，永久计入 unresolved 污染计数信噪比 | `wao runs settle` 落地：runner 已死的非终态 run（含只有 background_submitted 的无会话形状）经六道门结算为 failed（src/application/runSettle.js:3-26、test/application/runSettle.test.js；e6cee6a 说明明言 TD-172 closed） |
| TD-223 | 凭据临时目录回收机制已落地，历史堆积的存量目录清扫未确认执行 | run 终态由 backend.dispose() 删本进程建的目录（src/backends/claudeCode.js）；崩溃残留由 wao doctor 报数、`wao sweep-claude-config --apply` 清扫（src/application/oauthDirSweep.js）；%TEMP% 里 wao-claude-oauth-* 已由 1308 个降到 27 个，存量清扫执行过 |
| TD-292 | 交付打包的异常信息匹配不上已知措辞时只写 "delivery packaging error"，连安全的错误类别也不给，Lead 分不清该重打包还是该查环境 | 打包失败从错误对象的结构化属性分出闭集 errorClass（src/deliveryErrorClass.js），写进 run.delivery_failed 与 run.error；诊断按类别给固定文案（src/diagnosis.js）；原文不回显；test/delivery/deliveryErrorClass.test.js |
| TD-146 | 非交付运行与未打包的交付运行，终态后即使树干净、没有新提交也不回收 | 终态收尾时自动回收干净的隔离树，分支一律保留（决定 0085；src/runManager.js 终态收尾臂与占用扫描、src/isolation.js terminalWorktreeVerdict；test/run-lifecycle/terminalWorktreeRelease.test.js）；存量仍走 wao worktree reclaim |
| TD-196 | 对抗逃逸演练依赖模型配合，守约模型即无靶，发版门槛只能靠豁免 | 决定 0084 组合证明：test/backends/containmentChain.test.js 七个后端的协议帧链式测试；reliability containmentEvidence 2026-10-16 在 kimi、glm-pro、glm-flash、opus、deepseek-flash 实测通过；codex 车道见 TD-309 |
| TD-34 | 文档守卫里钉历史收尾文字的测试，以及读整本手册拼接的检查 | 钉历史的断言逐条退役并写明接续保护；手册的正向检查改读各自的归宿页，负向检查显式读整本手册；要求同一句话出现在三处的 registry 分工守卫退役，权威是生成的 docs/surface/cli.md（test/isolation-infra/docs-consistency.test.js） |
| TD-309 | codex 车道用 shell 写文件，拦截门看不见，调用又不带沙箱参数 | 决定 0086：每次调用强制 workspace-write 沙箱，越界写由 sandboxEnforcement 证明（src/backends/codex.js、scripts/reliability/sandboxEnforcement.mjs）；2026-10-16 sol 的 reliability 全量 certified，sandboxEnforcement 两项通过；astra 未重跑，仍 conditional |
| TD-311 | registry list/check/validate 的作用复述在 README、README.zh-CN、SKILL、AGENT_ONBOARDING、使用手册与排障手册多处 | 唯一归宿是 CLI help（src/cliHelp.js，生成副本 docs/surface/cli.md）；各处改为指向它或只留操作说明（入口文档、onboarding §4d 与 install.ps1、docs/usage/install.md 与 results.md、troubleshooting.md、两处代码注释） |
| TD-201 | dsh 的 phase6 跨 run 会话恢复证据绑定旧运行时指纹，升级 0.2.1-rc.2 后组件层判 inconclusive | 2026-10-17 在 0.2.1-rc.2 上用 deepseek-flash 重跑 wao-reuse-drill：同一 ACP 会话复述标记，三条负向全部拒绝，组件层判 pass（scripts/reliability/dsh-acp/evidence/phase6-session-reuse.json） |
| TD-315 | 行为钉比较 { ...process.env }.PATH；Windows 环境块保留键的原始大小写（PowerShell 启动的进程里是 Path），从这类 shell 跑全量时该用例稳定假红，代码本身无问题 | 2026-10-21：断言改为按大小写不敏感发现键名再比较同一个键，强度不变；本机全量 350→351 |
| TD-314 | 全量里 migration-0045 的 explicitDispatch 往仓库 config/roles/ 写临时角色文件，与同 wave 并发、断言角色库恰好四个角色的 dispatchResolution 互相干扰，稳定假红；另有六个测试也写该目录 | 2026-10-28：七个测试改用角色库真实角色（只读）或系统临时目录的绝对路径，不再写仓库的 config/roles/；写入者与四个列目录的读者并发跑通过 |
| TD-15 | ProcessBackend 的 retries 参数被忽略；自动重试已裁定不做，这个参数是候选删除项 | 2026-10-28：删除该参数与字段；无人读取的 config.retries 也从 config/default.json、cli.js 默认配置、生产代码的 RunManager 配置与两份文档的示例里删除（测试夹具里的同名字段无人读，未动）；HTTP 式 backend 自己的重试次数不变 |
| TD-272 | deepseek-acp 的 extractExitCode 读平铺文本块，线上数据是嵌套块，从不生效；候选删除 | 2026-10-28：删除 extractExitCode 与只供它用的 contentText，命令事件不带退出码（工具结果文本不是退出码证据）；dsh 0.1.5-rc.2 的线上事件字节不变 |
| TD-316 | 心跳判活写了三遍：checkOwnerLiveness 把 Infinity（1e400）与远未来值判新鲜，readOwnerLease 拒 Infinity 却把有限远未来值判新鲜；owner 已死时孤儿 run 不 resume、不回收、不结算 | 2026-10-28：收成 ownerLiveness.js 的 isFreshHeartbeat（有限且与当前相差不超过阈值），三处都用它；Infinity 租约仍判畸形，settle 照旧拒绝 |
| TD-317 | registry validate 原样回显 registry 键名，非法键名里的敏感串会进输出，换行能伪造一行 | 2026-10-28：registry 是合法 JSON 时，非法键名的条目以 1 起序号指代（文本 ✖ #<序号>，JSON 的 id 为 null 并带 position），不回显；文件解析失败时报错带出源文本，见 TD-318 |
| TD-318 | JSON 配置的内容会在报错与文本输出里原样回显：JSON.parse 失败时 V8 报错带出源文本片段；命令的文本输出直接拼配置值，换行能伪造一行 | 2026-10-28：新增 src/safeText.js；registry、roles.json、lanes.json、lane-traits 与两个官方脚本改用 safeJsonParse（报错只带行列号）；registry validate/list/check、doctor、wao lanes、wao onboarding 的文本输出与未知 backend 报错转义控制字符 |
| TD-320 | git_index_locked 打包失败时，run_diagnose 说"有 git 进程还在持锁，它退出后重打包可能成功"；实际多是残锁，这类失败也没有重打包候选 | 2026-10-29：事实文案写两种情形（仍在写索引、残锁）并明说没有重打包候选；troubleshooting §4.6 写怎么分辨、怎么出去。不新增恢复类型：WAO 的只读调用已不写索引（603d5eb），worker 自己的 git 被杀仍可能留残锁，按 §4.6 处理 |
| TD-319 | CLI 与 MCP 的报错直接拼配置值（候选列表、cwd、凭据变量名、serveUrl 等），值里含换行就能伪造一行 | 2026-10-29：两个输出口统一转义：CLI 报错经 renderErrorText，MCP 的 register 包装每个工具返回的 isError 文本与 handler 抛错；有意分行的报错用 linesError 或行数组逐行转义。MCP SDK 自己产生的错误（未知工具、入参与出参校验）不经这一层 |
| TD-267 | MCP 的 run_delivery 在验证排队时不带验证闸信息（CLI 已带） | 2026-10-29：判定与 CLI 共用 src/application/verificationGateView.js；MCP run_delivery 的定点与等待两条路径在验证 pending 且未裁决时带 verificationGate（谁持有、开始时间、心跳年龄），查闸失败或形状不合只省略这一段。 |
| TD-307 | 分桶（D2-②b）后仍按平铺布局找转录的残留：三个独立脚本拼 `<runDir>/<runId>.jsonl` 读转录；两个复用演练的负向用例还往平铺路径… | 2026-10-29：dispatch-with-liveness 的观察与证停重读经 resolveTranscriptPath（每次读都重解析，转录未落盘时回落平铺）；long-run-probe 经 listTranscriptsDeep 统计平铺与各桶；删去无调用方的 drillTranscriptPath。两个复用演练 10-17（fa09792）已改走分桶。 |
| TD-312 | zcode 后端的存活判定不知道主机在待机：笔记本进新型待机后，worker 正在跑的本地命令被冻住（后代进程 CPU 不动），静默超预算就以 `zcode turn stalled` 收尾。10-17 横评… | 2026-10-29：决定 0093，运行驱动、验证命令与全量期间 WAO 申请系统与显示都需要，屏幕空闲超时不再把机器送进待机；实测运行中执行状态 0x3、结束后 0x0。用户主动选睡眠仍会冻住 worker，不处理。 |
| TD-313 | kimi-web 席位的最终答复有时把过程叙述和结论接在同一行（缺换行），会审锚点认不出 Q1，两席结论不一致的提示与 `npm run lane-review-stats` 都会漏；10-06 到 10-17 … | 10-14 的 d575156 已在 kimi-web 不同步骤的文字之间补空行，本条 10-18 开时统计窗口混入了修前样本：粘行的 4 个席位都在 10-12/13；10-15 起 12 个 kimi 席位、10 个带 Q1 的答复里 0 次粘行（2026-10-29 用转录复算）。 |
| TD-29 | 大 DAG 的 completedResults Map 占用内存，无流式或分页机制 | 2026-10-29：决定 0094 退役 DAG 引擎，completedResults 随之不存在 |
| TD-31 | workflow 脚本具备完全 JS 能力，风险与 npm script 同级，属刻意接受 | 2026-10-29：决定 0094 删除 workflow 执行，WAO 不再加载 workflow 脚本 |
| TD-142 | workflow / DAG 层利用率低，裁定保留现状不退役 | 2026-10-29：退出条件已满足（07-08 之后零真实运行；0027 计的 643 次里 634 次是测试写进真实运行目录的残留），决定 0094 退役 |
| TD-294 | `npm run smoke` 只探测 claude 与 codex，zcode、kimi-web、deepseek-acp 车道不在 smoke 内，而 milestone-discipline §4 要求里程碑收尾必跑 smoke | 2026-10-29：§4 第 4 条写明替代——smoke 不覆盖的后端以该车道的 reliability 通过（或经 Owner 豁免）为准，sentinel 演练是其中一项；smoke-guide 与 TD-16 同步 |
| TD-273 | `config/lane-exceptions.json` 的五条例外未清理（原行称其对退出码轴已非必需；五条的 checks 实为 adversarialEscapeIntercepted） | 2026-10-29：不清理。决定 0084 §4 规定以 adversarialEscape 为键的例外保持原样、历史不改写；新 case 不再生成该检查，例外影响不到新认证 |
| TD-322 | 桌面端 Code 标签调 MCP 的长等待约 60 秒就报 Request timed out：run_wait 下限 180 秒，多个 MCP 等待默认 270 秒 | 2026-10-29：决定 0095——run_wait 下限改 30 秒，MCP 等待默认 45 秒，未收口的结果带 nextStep；了结依据是提供了可用的短等待办法，不是保证整个调用 60 秒内返回 |
| TD-325 | 桶数上限是硬崖：`runs/projects/` 超过 64 个桶时，所有追加与没有快速命中的按 runId 读取都抛错，新派发、状态读取一起失败（2026-10-30 实遇） | 2026-10-30：决定 0100——按 runId 解析时扫描全部桶，不设上限；桶数超过 64 时 lead_preflight 只提示。决定 0099 已去掉开发工作树这个最大的增长源 |
| TD-243 | 转录解析 cwdHint 接线为零调用点，桶数超上限即写侧不可用且无快命中时查询付全扫描成本 | 2026-10-30：决定 0100——按 runId 解析时扫描全部桶，不再有桶数上限，写侧不会因此不可用；无 hint 的全扫描实测每桶约 34 µs（39 个桶一次 1.1 ms）。cwdHint 层在 src/ 里仍没有调用点（只有演练脚本 drillRuns.mjs 用它），只是不再造成可用性问题 |
| TD-210 | CLI 已钉新版且自动更新已关，wrapper 通道在新版下的回归验证未做 | 2026-11-01：决定 0106——provider 通道连同 wrapper 退役，没有要验证的对象 |
| TD-327 | MCP run_continue 对 explicit 父档报笼统错误：服务层以 explicit_dispatch_continuable_unsupported 拒绝，该码不在 CONTINUE_REJECTION_REASONS 闭集，MCP 输出 schema 解析失败折成固定文案 | 2026-11-01：码进闭集（MCP 枚举派生自同一 SSOT），Lead 看到 accepted:false + 具名码；docs/surface 再生成，工具面 SHA 与线帽如实重冻（93142→93186，Owner 批准，硬顶内），MCP 层测试钉住 |
| TD-328 | 别名派发的 run 续跑后自称变了：start 对 explicit 与别名都用结构化 lane/role 身份头，resume 只为 explicit 从钉住的 laneId/roleId 重建，别名退回 agentId 头；runManager 注释也不再成立 | 2026-11-01：resume 对 explicit 与别名都从 run.started 钉住事实重建结构化头（片段缺失/非法仍 identity_pin_invalid 具名拒，零 respawn），报错文案改两种来源通用，过时注释改正，HDR-3/HDR-4 钉住 |
| TD-332 | `wao worktree remove` 不尊重 `git worktree lock`：强删兜底照删上锁的树；经 junction 删时只删掉 junction，目标仍在却报 `removed` | 2026-11-03：`removeWorktree` 只删 git 认得出、没上锁的链接工作树，交付释放、线系关闭与终态清理随之不删上锁的树；CLI 拒删上锁的树并说明，按 git 登记的路径删，删后目录仍在就报错退出 |
| TD-329 | codex 报 `Selected model is at capacity.` 时诊断成 `evidence_passed_backend_failed`，Lead 看不出该等还是该修 | 2026-11-03：provider_capacity 加码 `overloaded`，只认 model 与 at capacity 短距共现的措辞；11-02 的真实转录复验为 `provider_capacity/overloaded` |
| TD-333 | zcode 的 token 用量是会话累计：续跑与复用会话的后续轮，`run.metrics` 含前几轮，`runs metrics --summary` 重复计入 | 2026-11-05：决定 0114 §3——后端声明 `usageScope` 并随 `run.metrics` 落盘；`runs metrics` 给自身用量（减同一会话上一轮，读不到即未知）、缓存占比与首个请求，`--lineage` 列谱系，`--summary` 按自身用量相加 |
| TD-335 | zcode 轮询一次 `session/messages` 超过 30 秒即判运行失败并清理 worker，即使 worker 仍有生命体征；每次轮询取整份会话快照，续修的长会话快照越来越大；`runs diagnose` 认不出这类失败（`unknown`） | 2026-11-07：决定 0117——`session/messages` 只留一个在途、不设超时，没应答的拍按无进展计；收口时仍未应答的文案写明已等秒数，诊断写明（无通过的证据审计时归 `unknown`） |
| TD-130 | 全量测试套件存在多文件多波环境性 isolation_pass 假失败，根因未定位，靠串行闸与复跑缓解 | 2026-11-07：同一现象并入 TD-194（那里记已知机制与剩余工作，本条的研究与验证闸指针随行） |
| TD-170 | 全量测试各波的时长没有基线和漂移告警（上次靠人工比对才发现 390s 涨到 600s） | 2026-11-07：并入 TD-194（波时长漂移与剩余工作记在那一行；test-results.json 每次覆盖、没有历史） |
| TD-181 | 全量测试跨波间歇性失败（波内红、单跑绿、同提交复跑即绿）仍未归因 | 2026-11-07：同一现象并入 TD-194（§8.1 处置指针随行） |
| TD-324 | MCP 工具与 CLI 对"运行不能证明属于本项目"的报法没对齐：多数报成笼统 failed，原因清单不全，`run_delivery` 即时查询不核验归属 | 2026-11-08：typed / assert 归属核验加各工具专属文案，原因清单由 `WORKSPACE_MISMATCH_REASONS_TEXT` 单一持有；`run_continue`、`run_correct` 的闭集原因保留 |
| TD-338 | `runs lineage-close --run-id <子运行>` 把 `run.lineage_closed`（信封 runId 写成根）追加进子运行的转录，而续修门与回收计划只读根转录，线系实际没关；2026-11-06 第 77 批收口时 D2 用子运行 id 关闭即如此，改用根 id 重关才生效 | 2026-11-08：推出的根与传入 id 不同时，存在性检查、读取、锁内重读与追加都换到根运行的转录，结果带 `requestedRunId`；补了用子运行 id 关闭的测试 |
| TD-343 | `lead_preflight` 的 MCP 工具描述没写 open item 行（决定 0113）；描述字节冻结在实测值上，加一句要 Owner 批准重冻 | 2026-11-08：Owner 批准重冻，第 87 批给描述补一句 open item 行；冻结线 description 12063→12219、wire 93212→93324、hostVisible 23270→23426，都在 Owner 硬顶内 |
| TD-341 | 后台 runner 的 stdout/stderr 被丢弃，内存耗尽或未捕获异常时无声退出、转录停在 running；MCP 读面不说 runner 已不在 | 2026-11-08 第 89 批：stderr 落 `.runner-<runId>.stderr`（退出码 0 且为空时删除），CLI `status` 与 `runs wait` 的 runner_gone 附脱敏尾部；`run_status`、`lead_preflight` 用同一 settle 干跑证明说出 runner 已不在 |
| TD-342 | `runs settle <runId>` 写成位置参数时不报错，改列全部候选；`--apply <词>` 把词吞成值、变成干跑 | 2026-11-09 第 90 批：位置参数一律报用法错并指向 `--run-id`，`--apply` 不取值 |
| TD-337 | `run_delivery_repackage` 在 MCP 请求里同步打包并验证，有界等待 300 秒长过宿主约 60 秒的请求上限，宿主先报超时（打包实际成功）；验证随 MCP 服务进程消失时交付停在 pending | 2026-11-09 第 91 批：有界等待缺省降到 45 秒（reverify 同），超窗回执如实说验证在这个服务进程里；进程没了由等待器证明（见 TD-345），再调一次 repackage 重跑验证 |
| TD-345 | 终态 failed、交付来自重新打包、验证无结果的运行，`runs wait --until-settled` 证明不了验证者已不在，一直等 | 2026-11-09 第 91 批：重新打包的验证期间调用方持 owner 心跳租约（写改原子替换、只删自己 pid 的租约）；`proveVerifierGone` 覆盖这一形状（不要求后台派发、不过 daemon 门，扫描锚取 created），nextStep 指再调 repackage 或有界拒收 |
| TD-347 | 宿主重启 WAO MCP 服务时，它派发的后台 runner 连同其下进程一并消失（宿主把服务放在只有 kill-on-close、不许脱离的作业里） | 2026-11-09 第 93 批（决定 0120）：Windows 上经 WMI 起的启动桥起 runner，runner 落在没有 kill-on-close 的作业里；WMI 起不了按启动失败收口，`WAO_RUNNER_LAUNCH=spawn` 改回直起 |
| TD-346 | zcode 停滞门按父进程走树，经 Git Bash 跑 `#!/usr/bin/env bash` 脚本（npm、npx）时 MSYS 连续 exec 让父子链断开，测试子进程在干活却被判无体征（第 90 批误收） | 2026-11-09 第 94 批（决定 0121，仅 Windows）：app-server 起来后挂一个不许脱离的作业，停滞门同时读作业的累计 CPU/I/O/进程数 |
| TD-336 | 写入意图的物理路径确认与 worker 的并发写入赛跑，误判 `workdir_escape`（2026-11-05：错误码不在 TD-305 的四码名单里，没有重试；事件不记路径与原码） | 2026-11-10 第 95 批：词法在 worktree 内而物理位置确认不了时，不论错误码都重做判定（最多 3 次）；违规事件记 worktree 内相对路径与闭集外的原码 |
| TD-117 | kimi-code 与 deepseek-harness 两个后端暂停使用、不配车道：kimi-code 不上报用量，deepseek-harness 不支持会话复用；在用的是 kimi-web 与 deepseek-acp | 2026-11-10 第 101 批（决定 0123）：两个后端退役出闭集（KNOWN_BACKENDS 7→5），通道留观察表；存档 tag archive/kimi-code-backend / archive/deepseek-harness-backend |
| TD-352 | claude-code 续修轮看不到新的交付合同：`claude --resume` 沿用建会话时的系统提示，放宽的 allowedPaths 对 worker 不可见 | 2026-11-18 第 110 批：codex `exec resume` 同样沿用（实测），两个后端声明 resumeKeepsSessionInstructions，resume 轮由 ProcessBackend 把本轮合同重述进提示词；deepseek-acp 实测能看到新合同，zcode、kimi 的合同本就随每轮提示词 |
| TD-353 | 交付谱系收尾要 Lead 逐条裁决（采纳最终 run、被续修取代的父辈逐条拒收）再另做回收 | 2026-11-20 第 120 批（决定 0126）：祖先由谱系派生为被取代（`supersededByRunId`，不写事件），preflight 不再催，回收直接摘树；显式“谱系裁决”命令不做 |
| TD-359 | GLM 周额度用尽（429/1310）时 zcode 运行要等 5 分多钟停滞门才收口；可靠性门先超时，把车道判成 rejected，认证门随即拒派所有项目的这两条车道 | 2026-11-20 第 122 批：当前主轮请求不可重试时宽限 5 秒、凭其后的快照收口，诊断 provider_capacity；任一演练撞服务商额度即整案无法判定，本轮有无法判定就整轮不写台账、进程非 0。额度用尽时实测 21 秒、台账逐字节不变 |
| TD-339 | `SKILL.md` 有九条承重短规则没有守卫，删掉任何一条测试仍全绿 | 2026-11-20 第 127 批（决定 0127）：入口按步骤切片检查工具名、字段名与关键词，十二条承重规则各有用例，删规则即红（逐条变异自证）；不钉整句 |
| TD-357 | codex 车道做不了生图：worker 按合同写域拒写生图缓存；失败补丁被记成写入，隔离门误判 `workdir_escape` | 2026-11-20 第 126 批：生图列为 Owner 规则 1 的例外；codex 只把 `status:"completed"` 的 file_change 记写入；codex 交付合同许读本轮生图缓存并拷进授权路径；写了又删的误判另记 TD-361 |
| TD-351 | dsh 暂不升到官方新版：越界防护按工具编号关闭，新版不断加插件，名单可能关不住 | 2026-11-21 Owner 交 Lead 自主研判：旁装 0.2.2-rc.5、独立 DSH_HOME 比对 acp 档组成，新增工具均关闭或无越界能力，现有防护名单不用改；delta 认证、drill、跨版本续修与停止冒烟通过后升级（认证手册 deepseek-acp 行） |
| TD-362 | WAO 驱动不了 kimi 2.7：会话详情不再带 `busy`/`main_turn_active`，运行启动即失败 | 2026-11-21 第 128 批：读取边界把 2.7 的 `activity` 投影回原来那一对，停止验证改读 turns，2.6 与 2.7 都支持；第 129 批：工具执行中转入的纠偏按住等待（最长 30 分钟）；本机升到 2.7.2 并实测（认证手册 kimi-web 行） |
| TD-364 | 派发与会审回执的 nextStep、SKILL.md 与手册叫 Lead 用 "waitMs up to 270000" 或较长窗口反复调 `run_await_result`；桌面宿主的 MCP 请求约 60 秒超时 | 2026-11-21 第 132 批：回执、SKILL.md 第 4 步、手册 supervise/host 改成用缺省 waitMs 反复调用；取值范围的参数说明保留 |
| TD-365 | `collect --final --out` 指向本运行转录时先覆盖了转录 | 2026-11-21 第 132 批：写文件前取目标真实路径（不存在时取最近存在的祖先），落在运行存储里一律拒绝，junction 与大小写也拦；防失手不防有意绕过（UNC 别名、硬链接）。试过按文件身份判断加临时文件改名，两席实测 Windows 下身份不可靠、改名有回归，已撤回 |
| TD-108 | evidence fallback 调用未按 expectedRunId 过滤，跨 run 证据污染仍是理论风险 | 2026-11-24 复审（kimi）：R20（TD-128 M4，b4deae5b）起诊断入口先按 expectedRunId 绑定事件再进 evidence fallback（src/diagnosis.js diagnoseFailureInner），原跨 run 污染路径已封 |
| TD-135 | 并行会话集成后的语义组合冲突无机制覆盖，集成终验依赖 Lead 手动执行且时机不保证 | 2026-11-24 复审：docs/testing.md 与决定 0077、0118 已把合入前在最终候选上跑全量、并行先更新到当前 main 定为合入门，终验时机由制度保证 |
| TD-182 | 会话恢复证据的历史来源不可独立复核，重跑 drill 前不得声称已独立验证 | 2026-11-24 复审：fa09792f 已从活转录重跑会话复用 drill 并经独立席复核，071fda97 再刷新证据；不再依赖已回收的历史转录 |
| TD-199 | zcode 工具事件改为增量落盘之后，读侧投影与在途包容门没有在真实的交付运行里验证过 | 2026-11-24 复审：第 104 批起几十批 glm-pro（zcode 后端）真实交付里 run_activity 在途展示命令与写入、scopeObservation 判写域（如第 137a 批）；越界写入拦截按决定 0084 实测认证 |
| TD-222 | workspace 绑定下 readOnly 席位建隔离 worktree 确定性失败，consult 不可用 | 2026-11-24 复审（sol）：与 TD-269 同因，d5751560 修席位 cwd、bcb40220 改用调用指定的 Git 根；决定 0102 起只读席位用私有克隆，11 月几十场会审都正常建树 |
| TD-369 | 发版检查单只写做什么、不写怎么做，v0.11.0 发版时要翻上一版记录才找到做法 | 2026-11-24 v0.11.0 打 tag 后：§9 补上在哪做、SSOT 核查每段一份任务书、可靠性门逐车道跳过暂停车道、快照的节结构 |
| TD-348 | 第 92 批之前派发的 deepseek-acp 运行取不出本机 pid，runner 死后 settle 门 5 拒于 `session_ambiguous`，运行永远停在非终态 | 第 148 批：门 5 取不出 pid 时，本机开机晚于该运行最后可见活动即放行（`session_rebooted`）；落地后结算了 d2-domain 的 run_20261109074759649pcpi1m |
| TD-372 | 写后隔离检查把在工作树里建了又删的文件判成越界（`file_written_physical_unresolved`/ENOENT） | 第 148 批：同一 toolCallId、同一原文路径的意图在意图时刻已判树内、无 `..` 段且每段是规范 Win32 段、ENOENT 来自目标本身时放行一次；不发意图的车道见 TD-361 |
| TD-373 | 隔离违规事件不说拦下了什么，Lead 分不清真越界和误报 | 第 148 批：越界原因记闭集 `destination` 与脱敏的 `reportedPath`、`resolvedPath`、物理越界的 `escapedAt`（Owner 2026-11-25 批准），`wao runs diagnose` 显示（8.3 短名认不出）；MCP 与看板见第 141 批 |
| TD-374 | `worktree reclaim --apply` 删脏树时只留路径清单，受控改动与未忽略新文件的内容不留 | 第 150 批：删前把受控改动存成暂存、未暂存两层补丁，未忽略新文件存副本（记录的 `dirty/`，上限 256 MiB，失败或超限保留）；树里有 junction 时整棵保留，删树原语改为不跟进链接 |
| TD-375 | "头指针漂移"在 `runs lineage-close` 与 `worktree reclaim` 两处口径不一 | 第 150 批：共用一个判定（`isTreeHeadDrifted`）：树在 `wao/<runId>` 上且 HEAD 等于分支 tip 才放 |
| TD-361 | 只发 `file_written`、不发 `write_intent` 的车道（glm/zcode、kimi、codex）写了又删仍判越界 | 第 151 批：三条车道在写入完成前发带 `toolCallId` 的意图（zcode pending/running、kimi 在途轮询、codex `item.started`），`file_written` 报完成帧自己的路径并带同一 id；空路径、无稳定 id、撞 id 不发或不放宽。已知局限：kimi 撞 id 的少数组合只多一条错误结果或仍按同路径放宽 |
| TD-355 | Owner 看板不是给人看的（11-19 Owner 试用）：行话、无主次、看不到任务与交付、每个项目各起一个、App 重启即停 | 第 140–145b 批：每个运行目录一个跨项目的 `/v2` 看板（Overview / Workers / Attention，中英文，任务书标题、交付、裁决、失败原因、命令内容、实时 Activity），常驻实例与 `status`/`stop`/`restart`；旧界面退役（决定 0131、0132） |
| TD-385 | 会审只增不收：审查席反复要求修概率极小的边缘漏洞，轮次失控（Owner 11-27） | 第 155 批：席位固定合同加审查口径（边缘项标【边缘】），auditor/researcher 同义；轮次按交付谱系自动计（新旧目录合并、新记录落谱系根）加可选 follows；第 3 轮起提醒 Owner 原话，只提醒不阻止 |
| TD-384 | 运行没有给人看的名字：宿主后台任务名全靠 Lead 手写（Owner 11-27） | 第 156 批（决定 0134）：派发、续修、会审结果带 `[车道] 任务名` 的 label（标题与看板同源同脱敏，≤80 字），nextStep 末尾提示可用它命名；不写宿主名 |
| TD-386 | worker 看不到交付验证命令：交付合同只带 allowedPaths，worker 只能猜验证范围（第 154、155 批） | 第 157 批：开始、续修与 resume 时在任务正文末尾附 WAO 将跑的验证命令（单行 JSON，setup 在前，可选超时）；不进角色/交付合同与 `prompt.sent`，启动预算预判看同一正文 |
| TD-204 | 认证 caseId 仍以 label 为合并键，改名即换键，仅 warn-only 护栏在线未解耦 | 决定 0137：caseId 恒为条目 id（车道 id 或自包含条目 id），与显示用 label 分开 |
| TD-387 | 合并停用（外来 `--registry`）时选车道用的表不一致：CLI `run`/`consult` 用空表，只能按 agent id 派；MCP `run_dispatch`/`run_consult` 用真实车道表；CLI 外来 `runs continue` 的谱系重解析也读真实表。行为与第 158a 批之前相同 | 决定 0137：任何路径的注册表都与本安装车道表合成，CLI 与 MCP 选车道用同一份表，没有"合并停用" |
| TD-356 | 选车道规则在派发时看不到（carloha_fde 11-19 反馈）：429 后 Lead 照 workers 表派错车道，诊断不说下一条车道 | 第 156 批（决定 0134）：派发与会审结果带 Owner 规则原文与此刻高峰（`laneRules`），CLI 另打到 stderr；限流已写进现行规则；诊断点名下一条车道不做，与决定 0097、0134 否决的推荐器冲突，换不换车道归 Lead |
| TD-388 | `laneOverrides` 里拼错的键被静默忽略：没有各 backend 的条目键清单可对 | 第 161 批：`src/registry.js` 按后端列出生效条目会读的键（每键注明谁读），`registry validate` 与 `doctor` 对写了 WAO 不读的键给提示（`_` 开头的当注释），不拦派发 |
| TD-45 | daemon 自愈已落地，但 supervisor 自身被杀后无法自动重启 | 第 162a 批（决定 0138）：daemon 与 supervisor 退役，对象不在了 |
| TD-46 | daemon 长跑累积子进程残留与句柄泄漏的根因未修，仅监控告警就位 | 第 162a 批（决定 0138）：daemon 退役，不再有长跑的 daemon 进程 |
| TD-47 | daemon IPC 仅请求-响应，tail 依赖文件轮询，无流式推送：决定 0012 有意选的窄协议 | 第 162a 批（决定 0138）：daemon 与它的命名管道退役（取代 0012） |
| TD-368 | daemon（`daemon start/run/supervise/ping/list/status`）去留未定：10 月以来本机 Lead 零调用，演练与 `runs settle` 的缺席证明依赖它的握手 | 第 162a 批（决定 0138）：退役，resume-on-start 不替代；settle 与验证者证明去掉 daemon 门；process-form 停止演练改走 `run --background` → `status` → `wao stop`，另钉回执验证与 runner 退出；`install.ps1` 补认 supervisor |
| TD-377 | settle 与续跑之间有并发窗口：续跑先起进程后追加 `run.rerun`，`--apply` 只核对 `expectedLastSeq`，落在两步之间的结算会把已活的 runner 判终态 | 第 162b 批（决定 0139）：续跑起进程前以 `resume_claimed` 带 `expectedLastSeq` 认领，冲突不写 `run.error`；`run.rerun` 未终态才写、被拒则停新进程并核验；stop 锁内 `targetSinceSeq`；repackage 遇续跑过的运行判不合格 |
| TD-393 | 11-29 巡检三项升级建议等 Owner 定：claude-code 2.1.330→2.1.332、codex 0.171.0→0.172.0、kimi 2.7.2→2.8.1，Lead 均建议暂缓 | Owner 2026-11-29 原话"允许暂缓"：三项都维持现版本，下次巡检再看 |
| TD-371 | 会审席位不能续接自己上一轮的会话：续接只认带交付的运行，多轮讨论只能重开一场、附上一轮答复 | 第 163 批（决定 0140）：带 `--follows` 的会审每席默认续接同名席位的 provider 会话；谱系槽 + WAO 目录里的私有克隆 + 命名管道槽锁；四车道真实两轮冒烟通过 |
| TD-139 | MCP 的 run_status 只返回 lastActivity.kind，不含活动摘要文本 | 第 164 批（决定 0141）：`run_status` 与 `wao status` 带 `activitySummary`，按 run_activity 同一脱敏口径放开命令片段与相对路径，绝对路径折叠 |
| TD-395 | 运行中 Lead 看不到苗头：后台等待只在收口时退出 | 第 164 批（决定 0141）：等待默认每 30 分钟叫醒 Lead 并带摘要，只读写入与范围外写入（git 忽略不算）也提前叫醒，退出码 6；"命令重复"计数经 916 次真实运行回放证明分不出打转，未采用 |
| TD-394 | 纠偏与续派要 Lead 先开开关，不能插话的车道只能手工先停再续 | 第 165 批（决定 0142）：去掉 correctable / continuable 外部开关，能插话就插、能续就续；`run_correct` 为唯一纠偏入口，不能插话的车道加 stopThenContinue 一次做完预检、停止、续派；续派首轮由控制面交代上一轮结局；claude 按 uuid 回显对账收口；codex、zcode、claude、kimi 真实冒烟通过 |
| TD-399 | 工作树内的路径被误判 write_intent_physical_outside（第 164 批首轮），事后 realpath 正常，事实没记物理落点 | 第 167 批：physical_outside 同样按 25/100/250 ms 复核，改判树内即放行并写 isolation_recheck_passed；确认越界记脱敏 physicalLanding（最后一次 realpath），诊断与看板并列显示；真越界复核后仍拦截 |
| TD-174 | worker 易把写路径指向主仓根，越界即终态 failed 无挽救；分类提示与诊断标注未落地 | 第 117 批（TD-373）越界事件带闭集落点类别（main_checkout/other_worktree/temp/home/other），第 167 批（TD-399）再带实际解析落点，诊断与看板都显示；越界不挽救是 isolation_failed 的既定设计（决定 0062 记录的口径），不另做 |
| TD-160 | 任务书硬化规则部分落地，绑定断言未见记录，措辞过宽仍可触发 workdir_escape | 控制面注入每个交付运行的执行合同已写明写入只在工作树内（eaed753 起），不再依赖 Lead 任务书措辞；越界由隔离门判定并带落点（TD-373、TD-399） |
| TD-344 | 权威边界句五处逐字等重复与缺口（2026-11-08 地图第二轮） | 第 166 批收掉其余重复；第 168 批按 Owner 12-01 决定：权威边界句只在 `docs/01-prd.md` §0，SKILL.md 保留整句投影，README、architecture 改指针，ADR-0018 冻结；守卫 M12-0-01 改为只认家与投影、其余活文档不得再抄 |
| TD-400 | `runs wait` 定时叫醒的两处边缘：到点判出冲突时顶层 `reason` 仍写 `check_in_due`；重挂命令照抄的 `--run-dir` 含 `$` 时被 PowerShell 展开 | 第 179 批：单、多目标的顶层 `reason` 跟着聚合结局走（冲突写 conflict）；`--run-dir` 含空白或 PowerShell 特殊字符（含 `#` 与弯引号）时用单引号、单引号类字符双写，真实 pwsh 解析回原值；顺带修了中断快照的 RangeError |
| TD-402 | 越界事件"先越界、后被删"时，树内回退的 `resolvedPath` 和 `physical_outside` 并排显示 | 第 179 批：能证明 `resolvedPath` 在本 run 工作树内、`physicalLanding` 在树外时，诊断与看板不输出回退值，以 `physicalLanding` 为主；`~\...`、`\\?\` 显示形式先还原再比较，证明不了照旧输出 |
| TD-156 | runs/ 无保留策略，全量扫描随文件数增长变慢（当时约 2–4 s，逼近 5 s 阈值） | 12-02 实测：canonical 的 runs/ 守卫一次扫描约 25 ms（runs/ 下 34,382 个文件），离阈值两个数量级；保留策略等真有读面变慢再另立条目 |
| TD-133 | delta 认证的空转形状、演练卫生面、存量 worker 重跑三项没处理 | 第 184 批核对：零 case 已拒跑 exit 2；演练 cwd 在临时目录、转录发布前核对在场；越界写取证由 0084 的 containmentEvidence 承担；12-02 v0.14.0 逐车道重跑全过 |
| TD-280 | zcode / kimi-web 的严格评分演练以 failed 收尾，认证演练没有重跑 | 第 184 批核对：报不出退出码的后端把 commandsPassed 记不适用、只降 conditional（run-reliability.mjs:264-281）；12-02 v0.14.0 逐车道重跑，zcode、kimi 记 conditional |
| TD-334 | 复用运行的 native 会话 id 只在正常收口时写下，停止的 codex 子运行续不了（no_provider_session） | 第 165 批（决定 0142 §5）运行中途拿到 native id 即写 run.provider_session_bound，停止路径随之覆盖；B165-BIND-1 钉住续派预检从 no_provider_session 变 ok（第 184 批核对） |
| TD-397 | 普通隔离沿联接点建树：源仓 `.wao-worktrees` 是指向仓外的联接点或符号链接时，工作树或私有克隆照样建到仓外 | 第 185 批：建树与私有克隆前逐段 lstat 校验隔离根，链接或非目录即具名拒绝（git 与 exclude 都还没动），所有隔离模式都不再退回源仓；普通建目录失败保留原降级；拒绝时释放 runId 占用 |
| TD-84 | 目标项目未 init 时 `wao declare` / `wao stage` 以 ENOENT 崩溃 | 第 188 批：写声明前 `mkdir(.wao/pipeline, recursive)`，未 init 的目录上声明成功，列表路径缺目录仍返回空 |
| TD-124 | `runs/` 卫生守卫：单行多段 join 逃逸、白名单按行正则不锚定内容、深度 2 以下写入者未覆盖 | 第 188 批：`"runs"` 后跟逗号也命中；白名单改为文件加整行文本相等（同文件另三行纯内存换算逐行登记）；深度边界维持 `scripts/canonical-test.mjs` 注释所写，已知写入者都在 0–2 层 |
| TD-141 | 机器护栏只覆盖被断言的面，需出「机器护栏对文档化不变量」对照清单 | 第 188 批出清单（见该批提交说明）：AGENTS.md 不变量 5 补断言（依赖恰为两个、只在 `src/mcp/**` 引用，layering 守卫）；1/2/4/6 属语义、`/tmp` 与 talking-cli 无现存违例，接受不加守卫 |
| TD-380 | 静默提示旧回退模板按对象下标取运行时状态文案，原型键显示 JavaScript 内建值 | 第 188 批：闭集与 `Object.hasOwn` 双重判断，命中才取文案，否则固定文案 |
| TD-381 | `run_diagnose` 顶层 `state` 原样回显转录里的 `run.state_change.to` | 第 188 批：只认 `RUN_STATES` 闭集，其余写 `unknown` |
| TD-398 | WAO 的文件锁只凭时间戳判过期，持有者超时仍在锁内时第二个进程即可接管 | 第 186 批转录追加锁、第 189 批谱系根锁、复用路由锁、exclude 锁、recycle 锁与 kimi 启动锁都改为命名管道独占锁（`src/exclusiveLock.js`），删掉过渡锁文件；kimi 待就绪子进程另记按端口的记录；余下测试闸（心跳）、全量标记（证实进程已死）、注册表写锁（从不接管）不按时间接管 |
| TD-168 | 测试冗余清扫：9 月扫描留下 35 个删并候选待逐条定谳，`cli.test.js` 待按命令面整理 | 12-02 弃用那批候选：扫描当时已降级为线索（审查席抽查 4 条高风险论断全被推翻），套件此后从 235 个文件变为 413 个；`cli.test.js` 已降到 1701 行、60 个测试；同类清理改由触碰测试时的必要性四问承担 |
| TD-331 | `test/migration-0045/` 的 15 个测试文件从没逐个审过，不知哪些守现行合同、哪些只测一次性迁移 | 第 190 批：逐个定性后 13 个守现行合同的按领域挪回 `run-lifecycle/`、`registry-roles/`、`mcp-surface/`、`application/`；删三个不再用的迁移与对拍脚本及其测试；迁移器测试留在 `test/migration/`；退役未接线的 legacy 名字投影（Owner 12-02） |
| TD-404 | `wao worktree reclaim` 生成计划要 35–131 s：每次整份读取解析全部转录，各树、分支、谱系克隆的 git 核对逐个串行 | 第 187 批合并同一克隆上的 git 调用；第 191 批 git 核对有界并发（6），转录精简事实按文件缓存（`.reclaim-facts-cache.json`）。12-02 真实数据插电：旧 18–34 s，新首次 22 s、之后 2.3 s，计划逐项一致 |
| TD-406 | 文档守卫多数在查"某句话在不在"，换个说法就漏，还会把旧措辞冻住 | 12-03 逐个分类 192 个后分三批处理：第 199 批退役 61 个；第 200 批 38 个改成对照代码取值、1 个删除、3 个决定措辞锚退役、两个上限守卫只留上限、车道档位值搬进车道测试；第 201 批 21 个改成只查指针。上限与 Owner 冻结内容按 Owner 批复保留。`docs-consistency` 现 121 个测试 |
| TD-405 | 源码注释里写着规矩或点名文档，没人维护，会和家里的规矩打架 | 12-03 逐行分类全部 104 行（`src/`、`scripts/` 注释里点名文档的行）：93 行只说代码做什么、出处真实存在，保留；第 203 批改 11 行——5 行复述规矩改成指针，6 行指向已不存在或说反了的修正（如 `waoStage.js` 仍写"SKILL 必须与阶段号一致"）。新写注释照 ssot §2 只描述机制 |
| TD-310 | 带 sessionReuse 的只读运行（`lead_workspace`）每轮分到新的链接工作树，却续接上一轮的会话，deepseek-acp 以"session cwd does not match"拒绝 | 第 204 批：只读复用轮改跑与复用槽同寿的按代私有克隆（`<runDir>/.lead-workspace/clones/`），同代各轮同一目录；旧代与孤儿克隆由 `wao worktree reclaim` 的 `leadWorkspaceClones` 面回收。真实 deepseek-flash 两轮冒烟：同目录、真续接、HEAD 跟上源仓 |
| TD-254 | readOnly×lead_workspace 错位：kimi 服务端会话的 cwd 钉在首轮树，复用轮可能另建树 | 随 TD-310 一起改（第 204 批）：只读复用轮同代各轮同一克隆目录，续接时 cwd 不变 |
| TD-407 | 观察：coder 合同加"修 bug 或审查发现时找出违反同一条规矩的所有地方一并修"能否改变 worker 只修被点名场景的习惯 | 同题对照（第 204 批首轮续修原题，旧/新合同各 2 个 deepseek-flash 同时派，sol 盲评）：任务书没点名的 8 条同类路径，旧组各全修 3 条、新组各 2 条加 3 条部分，看不出差别；四个都没先列清点路径。第 206 批撤回那句 |
