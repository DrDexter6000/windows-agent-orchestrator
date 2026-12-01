# Decisions Map

<!-- 索引：所有决策。一行一条，不放正文。渐进式披露。 -->
<!-- 格式：<编号> | <标题>，一行不超过 240 字节。标题只用来认出这条决定，摘要写在决定档里。 -->
0001 | state read 丰富查询（grep/过滤）
0002 | 单 agent 调 subagent 的 handoff 自动化
0003 | 旧 docs/ 体系迁移到 .wao/
0004 | WAO 开发文档自审：工具文档 vs 过程文档，迁徙适配分析
0005 | 角色矩阵定稿：Lead/Researcher/Coder-HQ/Coder-Low/Coder-MM/Tester/Auditor
0006 | 外部审计收口里程碑（P0-P2 处理）
0007 | Safety+Contract 收口里程碑完成（C1-C6）
0008 | agents.example.json 对齐决策 0005（进程式切线落地）
0009 | 2026-06-24 阶段性反思 — parser 证据链 bug + 臆测纪律
0010 | Lead-UX 方向：从"操作员"到"声明者"（指向 M7 的 UX 设计骨架）
0011 | 验收契约格式：选"用户验收脚本"（spike 收敛三选一，待 owner 确认）
0012 | daemon IPC 选型：命名管道（`node:net` over `\\.\pipe\wao-daemon`，T0b spike 后 owner 拍板）
0013 | 进程隔离 Job Object：复用 Node 内置（v22）vs 自定义实现（行业调研+零依赖约束后 owner 拍板）
0014 | FL7b coder_hq provider instability fallback
0015 | Worker credential boundary: minimize now, broker before unsupervised release
0016 | Supervised Phase 3C may resume; broker remains an unsupervised release boundary
0017 | MCP-first control surface: MCP Server is agent-facing primary, CLI is fallback, shared application services
0018 | WAO mechanical containment — no auto supervision (docs-only product-contract reset; partial supersedes 0010 product direction, retains 0017)
0019 | 方案与验收三方会审惯例（advisory 劝诫级，非门禁；Lead + coder_hq/low 取一避同族 + auditor/mm 取一；Owner 2026-08-15 裁定并细化）
0020 | TD-119 批次会审分歧仲裁：采纳 auditor FAIL
0021 | MCP 工具面字节稳定性分层（追认 M12-16 regime：name/顺序+schema/annotations 哈希冻结、description 天花板下可修订；减面两级；2026-08-16 外部审计触发）
0022 | onboarding 角色矩阵展示契约（Owner 两轮反馈定稿）
0023 | 三席会审产品化
0024 | onboarding 矩阵双源展示契约（已配置行 + 模板候选，0022(6) 部分取代）
0025 | lane 架构与模型×harness 组合权（每角色 ≥1 lane、独立 agentId 并存、delta 认证方案 A）
0026 | lane 认证身份维度补全（provider 指纹与全量新鲜度；fingerprint-only+lastFullHealthyRunAt+台账合并边界钉死；双执行席对比集成）
0027 | 第三方审计处置（Owner 四条裁定：治理称重不裁流程/Node v24 修复观察主路径/护栏体检够用就好；审计七条逐条裁定+TD-140..143）
0028 | zcode-as-backend 放弃迁移保持 claude-code（TD-116 裁定升格归档；重看触发器两腿未满足）
0029 | 认证两段式入册与突发迁移（修订 0025：入册先行+smoke 地板+承重前 delta；死通道原位迁移；取消定期全量重刷）
0030 | 等待到期语义——通知不杀（Owner 方向裁定：语义决策归 Lead；TD-151 根修立项待排期、TD-154 档位降级）
0031 | DSH ACP 后端落地方案（B-2）
0032 | 两层验证与认证（组件层 + 组合层）
0033 | canonical 看门狗预算重推导的授权仲裁（auditor R5）
0034 | 状态卫生、源头修复与重建平权（Owner 三原则）
0035 | 卫生机制首批落地（修订 0034 §5 反税边界）
0036 | coder_mm kimi-web lane 投用（Owner 例外认定，2026-10-01）
0037 | coder_hq/coder_low zcode lane 投用（Owner 例外认定，2026-10-02）
0038 | semver 采纳、v0.2.0 发版基线与 v1.0.0 门槛
0039 | 会审产品化（run_consult）立项与设计契约 v0.2
0040 | 品牌命名终稿 Agent Union（术语包+Soviet 代号+占坑）
0041 | researcher zcode/GLM-5.3-Flash lane 的 adversarialEscape 例外认定
0042 | --agent 退出码归属 + 卫生 advisory 弹行规则
0043 | 宿主描述符表与接入能力三轴（TD-191①②）
0044 | lane 变更与模板改版分离 + drift 侦测扩展（d′）
0045 | 终局身份模型与 0.3.0 一步到位合同
0046 | 席位矩阵模型名化与画像元数据合同
0047 | 防向下派发双层机制
0048 | 2026-10-08 friction 处置三裁定（双席会审 consult_20261008132958144con470 后 Owner 批示按方案实施）
0049 | 安装权威收敛：认 A 单一物理安装（junction 暴露）
0050 | 归档目录布局：平级月桶维持（随项目桶否决）
0051 | run_consult 载荷合同：机械回执+按席分页（0039 修订）
0052 | 洞②修订：显式派发复用开门与失败即弃护栏
0053 | B′ 根修关账与 tester/coder 复用入册
0054 | 干扰形登记册与自动裁定（verdict 派生合同修订）
0055 | 会审席位只读违规自动 FAIL
0056 | TD-250 kimi serve 进程荚泄漏：终态会话卫生+手动 serve 维护族
0057 | TD-251 worktree 生命周期根修+会话仓存量卫生+私有主目录阶梯①
0058 | TD-254 线系闭合出口+TD-253 私有主目录②③④
0059 | 干扰登记册 B2 门修订：文件级失败回响判定（解除死机制）+案 A/B 收口
0060 | TD-256 批：门禁可见性+收账出口+TD-252 收口+D3 存量实迁（含三处旧缺陷修复）
0061 | TD-258/259 批：onboarding 凭据探测面扩展（key_only 两态）+模板两缺陷改版
0062 | TD-260 批：发版检查单（milestone-discipline §9）+frictions 三方会审收口
0063 | TD-261/262 批：serve recycle 死实例复活+重启健壮性+resume 的 ephemeral 恢复
0064 | lane-traits 读取面（wao lanes）+ seatRole 语义澄清
0065 | 0045 §1.2 终局执行：对抗性派生取代 seatRole 人工声明（TD-264 关账+TD-263 随关）
0066 | MCP 宿主适配：注册状态只读探测、六宿主入表、表外宿主通用片段
0067 | 停滞收口的归属：没有生命体征才由控制面收口，有生命体征由 Lead 决定
0068 | 生命体征口径适用于所有车道
0069 | Lead 中止前先探明并说明理由；run_activity 给出命令原文
0070 | Lead 看得到工具调用的输入与输出尾部；进程式后端静默期取样；MCP 硬上限抬高
0071 | kimi 车道的命令在途可见
0072 | deepseek 车道的命令在途可见；评分的退出码推断按后端声明门控
0073 | 命令退出码证据轴不适用的车道评 conditional；deepseek 沙箱建不起来时给出原因
0074 | 车道不靠人工步骤就能用：deepseek 权限模式按车道声明、kimi 私有主目录、同车道并发实测
0075 | kimi worker serve 在派发时按需拉起
0076 | 文档体系：一项事实一个归宿；台账与决定索引守形状
0077 | 全量测试每批只在最终候选上跑一次；只改测试或文档的交付用定向验证
0078 | MCP 工具面的上下文预算、扩面前提与红线
0079 | kimi worker serve 空闲退出：跟着 serve 走的看护进程
0080 | 车道暂停派发说明：车道表的一个字段，各读取面现算
0081 | 车道当前型号只写在配置里：由车道表现算的守卫，加就地标记
0082 | 存量 worktree 与分支按计划清退：分支在 bundle 保全后可删（谁判定见 0103）
0083 | 宿主 Lead 的 WAO 反馈进本机收件箱：CLI 入口，位置锚在主检出
0084 | 越界写拦截的认证改为组合证明：活体写入取证加确定性链式测试
0085 | 隔离运行在终态的零丢失自动回收：只删干净的树，分支一律保留
0086 | codex 车道的越界写由 OS 沙箱挡住：每次调用显式传 workspace-write，认证改用沙箱执行证据
0087 | 车道画像改为分项打分：依据随格，换代待复核，进 lead_preflight，实测格由 Lead 维护
0088 | lead_preflight 的车道画像带上每条车道的全部注意事项
0089 | 车道画像的读与维护：lead_preflight 一次看全，巡检时复核，纯画像数据改动不跑全量
0090 | 车道怎么用只写在画像：角色与原则文档不写车道名，会审副审来自不同族系
0091 | dsh 进宿主表：Cordis profile patch 的 YAML 片段，探测按 profile OR 合并
0092 | 车道画像以实测为准：实测可以覆盖 Owner 的手动输入，Owner 特别标注的除外
0093 | WAO 有活在跑时自己保持唤醒：运行驱动、验证命令与全量测试期间申请系统与显示都需要
0094 | 退役 workflow/DAG 层与 wao state：多步编排归 Lead，WAO 只留派发、会审与续接原语
0095 | Lead 及时得知运行收口：通用的收口等待与下一步提示，不做宿主专属推送
0096 | 验证者已不在时等待器如实退出；consult 回执与 CLI 给出下一步
0097 | 选车道的关键事实送到 Lead 面前：成本档、实测分数、Owner 规则一处，派发时回显所选车道的事实
0098 | 交付读面显示"有提交声明采纳了这个运行"：在主分支上找 WAO-Adopted-From，三态呈现
0099 | 同一仓库的链接工作树算同一个项目：运行进主工作树的项目桶
0100 | 按 runId 解析转录时扫描全部项目桶：桶数上限改成 lead_preflight 的提示
0101 | 派发时声明"无可跑验证"的交付，Lead 审查后可以接受
0102 | ephemeral 只读运行改用源仓的私有克隆，不再用链接工作树
0103 | 清退计划由 Lead 判定后直接 apply，事后汇报；批准人只写在一处
0104 | SSOT 四原则以 ssot §2 为家；AGENTS 只留指针并写入精简优先
0105 | opencode worker 后端退役：代码与测试封存进 tag，专页入档；恢复一律重放、取回一律转录
0106 | claude-code 的 provider 通道退役：registry 统一拒绝 provider 块，providerKey 维恒 null，封存进 tag
0107 | 技能链接命令 skill link/unlink：核实槽位里的 wao-orchestrator junction（Owner 批准的窄口子）
0108 | 私有注册表跟随车道表 registry align：只读预览 + 逐车道显式采用，写前备份与哈希护栏
0109 | 0.x 版本号：要动手的升 MINOR、向后兼容的升 PATCH，每版一份快照（部分取代 0038）
0110 | 只改文档的批次不跑全量：横切守卫组加读这些文档的测试（部分取代 0077）
0111 | 链接工作树的 .wao 本地状态落到主工作树（decisions 留在工作树）
0112 | 评审出的窄缺陷交回原 worker 续修，WAO 在交付收口时提示可用 run_continue（修订 0095 第 3 条）
0113 | lead_preflight 列出待 Lead 收口的事项（open item: 观察行；候选集是 wao/run_* 分支）
0114 | 续修接回原会话：谱系身份只取谱系自身的事实，车道+角色派发可续，续修轮的用量与缓存可量
0115 | 使用手册在任何项目里按节可读：wao manual，页首 read_when 是“何时读”的唯一来源，不物理拆页
0116 | 交付审查可一次读完，续修轮可只看这一轮的改动；都走同一安全投影
0117 | zcode 轮询没应答不算失败：同一请求接着等，这一拍按无进展计
0118 | worker 交付验证跑定向测试，批次的全量只在最终候选上跑一次
0119 | 重新打包的验证者持 owner 心跳租约，等待器据此证明它已不在
0120 | 后台 runner 经 WMI 起的启动桥启动，不随宿主重启 MCP 服务而死
0121 | zcode 停滞门用一个作业对象认运行的进程（Windows 临时方案）
0122 | 保持唤醒期间按用户的屏保设置代为启动屏保
0123 | kimi-code 与 deepseek-harness 两个 worker 后端退役，巡检留未接线通道观察表
0124 | 收口等待证明不了 runner 已不在时以退出码 5 报警；开机事实只陈述、不放行
0125 | MCP 工具面 23 → 20：删除共享项目选择，撤出 workspace_status 与 run_wait
0126 | 采纳了续修谱系的后代，祖先由谱系派生为“被取代”，不再逐条拒收
0127 | SKILL.md 保持单一入口，情形细节下沉到使用手册已有的节
0128 | 会审结论的可靠获取：适配器按逻辑发言发事件，声明字段作为正式结论通道
0129 | MCP 工具面 20 → 17：registry_list/runs_list/run_delivery_review_bundle 能力并进幸存者后删除；run_dispatch_contract_check 保留（check-only 无等价物）
0130 | 规矩下沉——run_continue 合同可继承、八写类工具目标 schema 必填、delivery.mode 可省、worker 暂存改动重置后继续打包
0131 | Owner 看板第二版：每个运行目录一个跨项目只读看板、常驻实例、观察边界按 Owner 意图修订
0132 | Owner 看板 Activity 实时流 /api/worker/stream：帧复用 Activity 投影，游标对不上回 reset，连不上退回 5 秒轮询
0133 | 带交付的后台派发默认可续修：后端当前环境能续才自动开，结果回显 continuable/continuableOff（取代 0112 第 3 条）
0134 | 派发那一刻带 Owner 车道规则原文与此刻高峰（laneRules），派发结果带 [车道] 任务名（label）（修订 0097 第 4 条）
0135 | 撤掉手写 reviewPending，待复核只看 ratedAgainst；Owner 车道规则改为合计 1000 字的总字数预算（修订 0087、0097）
0136 | 车道四轴只有一个家 config/lanes.json：默认注册表读合并后的生效条目，外来注册表自包含，读坏即拒（取代 0045 G4，修订 0044、0081、0090、0108）
0137 | 车道的仓库事实只在车道表，注册表只写本机差异（laneOverrides + 自包含 agents），任何路径都合成（取代 0136 第 2、5 条，了结 0108，修订 0044、0064、0081、0090）
0138 | daemon 退役：后台运行只由脱离 runner 驱动，resume-on-start 不替代，settle 去掉 daemon 门（取代 0012，修订 0096、0119、0124）
0139 | 续跑先原子认领再起进程；stop、settle、repackage 与它对同一 runId 互斥（修订 0138、0069、0124）
0140 | 会审席位默认续接自己上一轮的会话：谱系槽、WAO 目录里的私有克隆、命名管道槽锁
0141 | 等待默认每 30 分钟叫醒 Lead 并带事实摘要；只读写入与范围外写入也叫醒；不数命令重复（TD-139、TD-395）
0142 | 去掉 correctable / continuable 外部开关；run_correct 为唯一纠偏入口，先停再续一次做完；续派首轮交代上一轮结局（修订 0133）
0143 | 会审要不要、用哪档车道、几席、几轮，由 Lead 按事判断（修订 0023、0090 第 3 条）
