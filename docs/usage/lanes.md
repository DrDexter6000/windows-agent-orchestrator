---
read_when: 配置一条车道、kimi 与 deepseek 车道的前提、维护 kimi 车道的 serve、认证入口
---
# 车道配置与维护

> [使用手册](../usage.md)

## registry 配置详解

车道配置分成两份文件，作用域不同：

- **`config/lanes.json`（仓库跟踪、无密钥）**：每条车道的**全部仓库事实**——四轴、默认接线 `wiring` 与认证档位 `certification.profile`。升级型号、换 effort、改默认参数都只改这里。
- **`config/agents.json`（你的机器差异，gitignored 不入库）**：只有两块——
  - `laneOverrides`：键=车道 id，值=**这台机器**的差异（`{}` 即启用该车道）。四轴与认证档位不允许出现在覆盖里（配置错误：那些只从车道表来）。
  - `agents`：自包含试验条目，永不与车道表合并；**车道 id 不能出现在这里**（撞名=配置错误，旧格式文件用一次性迁移转成新格式）。

任何路径的 `--registry` 都与本安装 `config/lanes.json` 合成：生效条目 = 车道四轴 + `wiring`，再按覆盖的顶层键**整键替换**（`"args": []` 清空默认参数，`"env": {}` 同理）。

```jsonc
{
  "laneOverrides": {
    "sol": {},                                          // 启用车道：仓库默认接线原样
    "opus": { "args": ["--dangerously-skip-permissions"] }, // 覆盖顶层键（整键替换）
    "glm-flash": { "binary": "C:/Users/<you>/AppData/Local/Programs/ZCode/resources/glm/zcode.cjs" },
    "kimi": { "serveUrl": "http://127.0.0.1:58628", "kimiHome": "C:/Users/<you>/.wao/kimi-home" },
    "deepseek-pro": { "env": { "DSH_PERMISSION_MODE": "danger-full-access" } }
  },
  "agents": {
    // 自包含试验条目（可选）：自带四轴与接线，永不与车道表合并
    // ── claude-code（官方 OAuth 原生通道；无 provider wrapper 块）──
    "my_claude_exp": { "backend": "claude-code", "model": { "id": "<modelId>" }, "reasoning": { "effort": "<effort>" }, "cwd": "." },
    // ── zcode（自包含条目自己的 binary；车道覆盖里只写 binary）──
    "my_zcode_exp": { "backend": "zcode", "binary": "C:/path/to/zcode.cjs", "model": { "id": "bigmodel-api/<modelId>" }, "cwd": "." }
  }
}
```

### 本机值（覆盖里写什么）

只有**本机**才知道的值写进 `laneOverrides`；仓库默认值已在车道表里，不要重复抄。`wao onboarding --agent <车道> --apply` 只写它核实过的值，找不到就拒绝并点名缺的键（绝不写占位）：

- **zcode 车道**：`binary` = 桌面捆绑 `zcode.cjs` 的绝对路径。标准安装位置是 `%LOCALAPPDATA%\Programs\ZCode\resources\glm\zcode.cjs`（装在别处就按实际目录手工写；桌面更新会漂移）。
  - 承重环境桥：`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 与 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 必须能解析到真实文件。解析顺序与子进程一致：覆盖里的 `env` → 进程环境 → Windows User 作用域。**能解析到就不要在覆盖里写**（agent-env 先于 User 作用域，写错会盖掉有效配置）；解析不到就**不要写占位**——就绪面会如实显示未就绪并点名缺哪个变量。默认位置见 `%USERPROFILE%\.zcode\v2\`（个人配置 `provider_config.json`；内置配置在 `runtime\provider\windows-x86_64\<桌面版本>\...\zcode-builtin.json`）。
- **kimi 车道**：`serveUrl` 必须是你自己拉起的本地回环端点（见下文「kimi 车道的 worker serve」）；`kimiHome` 与 `serveWorkspaceDir` 同属本机值。没有可信端点时该车道显示为未启用，onboarding 不会替你编端口。
- **deepseek-acp 车道**：凭据名在车道表（`credentialEnv: DEEPSEEK_API_KEY`）；Windows User 环境变量由你在本机设置，不在覆盖里写密钥值。`env` 里可写承重的非密钥变量（如 `DSH_PERMISSION_MODE`）。
- **`sessionReuse`**：车道表声明 `lead_workspace` 的车道由角色政策决定复用（见 `config/roles.json`）；本机覆盖 `"sessionReuse": null` 表示"每次开新会话"（旧行为的等价写法）。

遗留的 `seatRole` 字段归一化直接忽略（`registry validate` 给弃用提示）。会审席位怎么判定见[会审](consult.md)。

车道画像、认证简表与就绪探测一屏见 `npm run cli -- wao lanes`（只读参考面）；开工时 `lead_preflight` 带一份紧凑表，证据与样本出处看 `wao lanes --evidence`。

车道表（`config/lanes.json`）每条车道可选带 `dispatchHold`：Owner 的暂停派发原话（去首尾空白后非空、≤200 字符、不含控制字符或行分隔符；不合法整表拒载）。WAO 只告知、不拦截：读车道表的各个面和派发时的 stderr 提示都会带上它；派不派由 Lead 决定。它不是接线轴，不参与派发解析的任何裁定。

### 旧格式迁移

车道键还在 `agents` 里的旧注册表会被以 `registry_migration_required` 拒绝。先预览再加 `--apply` 运行 `scripts/migration/registry-lane-overrides.mjs`（升级时 `install.ps1` 自动执行）。

## 认证正文总落点（certification runbook）

认证操作正文都在 `docs/certification-runbook.md`（唯一权威），本页不重复，只留入口：认证结果用于派发选择的边界、DSH 通道适用限制与能力交叉警告、backend 能力对照表（权威投影是生成层 `docs/surface/certification.md`，由 `npm run gen:certification` 再生成，禁止手改）、认证与转录维护命令（smoke / reliability / prune）、单次派发换模型 / 换推理力度（含 MCP 覆盖特有规则）、retry 的 per-dispatch 覆盖继承、认证与当前就绪（历史认证 ≠ 当前凭据/授权/容量）。

## 接入新模型 / 新运行时

见 `docs/certification-runbook.md` §接入新模型 / 新运行时（lane 内操作 vs Owner 决策）。

## 上游 harness 原语对照

见 `docs/certification-runbook.md` §上游 harness 原语对照（实测）（含基线日与刷新期限）。

## delta 认证规程

见 `docs/certification-runbook.md` §delta 认证规程。

## 认证检查结果五态与能力轴分层

见 `docs/certification-runbook.md` §认证检查结果五态与能力轴分层。

## deepseek 车道的目录权限前提

> **deepseek 车道的目录权限前提（deepseek lane prerequisites）**：DeepSeek Harness 缺省给命令套一层 Windows 沙箱（`workspace-write`），它要求工作目录**由当前用户拥有并且有完全控制**。只有"修改"权限的目录上（非系统盘的项目目录常见），沙箱内的命令在执行之前就以 `SetNamedSecurityInfoW failed (Win32 5): grantWrite(...)` 失败。两种做法，WAO 都不替你选：
>
> 1. **按车道声明权限模式（一次设好，所有项目通用）**：在 registry 的车道条目里写 `"env": { "DSH_PERMISSION_MODE": "danger-full-access" }`（取值只能是 `read-only` / `workspace-write` / `danger-full-access`，拼错即拒）。此后少了两样：harness 的写入沙箱（命令可以写到工作目录之外）和审批请求。WAO 的工作树隔离与交付范围审计还在，但它们是事后检测，拦不住 shell 的副作用。
> 2. **保留沙箱、修目录权限**：由操作者对每个项目目录执行 harness 自带的修复脚本。它会改权限：给目录链上缺权限的目录补上当前用户的完全控制项，并扫描项目目录的子树、**移除其中应用包（AppContainer）的显式允许项**（那些应用会失去对这些对象的访问）；文件内容与所有者不变，每处改动先备份并打印恢复命令。`pwsh -NoProfile -File "<npm 全局目录>\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\dsh-sandbox-windows-acl\assets\diagnose-windows-sandbox-acl\scripts\diagnose-windows-sandbox-acl.ps1" -Path "<项目目录>" -AllowRoot "<项目目录>" -Out "<存放恢复文件的目录>"`；不要用管理员身份运行。结果以末尾的 `nextAction` 为准：`verify_original_confined_operation` 才算修好，`stop` / `restore_pending_then_stop` 就停下按它打印的恢复命令处理。

## kimi 车道的 worker serve

### 拉起 worker serve

kimi 车道指向独立 serve：

```powershell
pwsh -File scripts/kimi-serve.ps1 -KimiHome <主目录> -Port 58628 -WorkspaceDir <工作区>
```

- 主目录 = 车道的 `kimiHome`，缺省 `~/.kimi-code`。
- 工作区 = 稳定目录 `D:\projects\.kimi-serve-worker-ws`。不要用可删的临时目录。
- serve 的环境剔除与注入（密钥类、`WAO_*`、Lead 宿主的 `CLAUDE*`/`ANTHROPIC*`——一律不分大小写，且 WAO 拉起与手动脚本同一套规则——不进 serve 环境；`KIMI_CODE_HOME` 与 `WAO_IN_WORKER=1` 注入；机制见[架构](../02-architecture.md) §2.6）把 env 传给它的 MCP 子进程与工具 shell，因此 worker 自助派发被拒：席位内 run_dispatch 被拒且报 `Detected worker context: env-marker`；工具 shell 里 `WAO_IN_WORKER` 非空。
- Owner 人类用主 serve（默认端口 58627，不带 `WAO_IN_WORKER` 标记）。
- 车道写了 `serveWorkspaceDir` 时，派发发现 serve 没在跑会自动拉起；没写就手动拉起。
- WAO 拉起的 serve（按需拉起与 `serve recycle` 重启）空闲一段时间后由看护进程优雅关停，下一次派发会重新拉起；派发的第一条 system 说明写着看护的 pid，`serve recycle` 的结果带 `idleWatch`。判定与边界见 `docs/02-architecture.md` §2.6。手动脚本拉起的 serve 没有看护，一直运行到有人关掉；要让 serve 常驻就用脚本拉起。

### KIMI_WEB_TOKEN

- 是什么、从哪来：`kimi web` serve 的持久 Bearer token，由上游 serve 签发，**持久化在 `<kimi 主目录>/server.token`**。文件内的值就是活体凭据（用它调 `/api/v1/meta` 得 200 可验证），跨启动与优雅 shutdown 均不变。headless 获取配方就是读这个文件：重定向或无 TTY 的启动**不打印** token，上游 `--help` 里的 "printed at startup" 只适用于交互式控制台启动。
- `rotate-token` 子命令生成新持久 token，旧 token **立即失效**。token 按主目录隔离（`KIMI_CODE_HOME` 分家后两家互不相通）；轮换影响同一主目录内的全部 serve，轮换前先想清楚。
- 怎么注入：Windows User 作用域（`setx KIMI_WEB_TOKEN <值>`）。WAO 派发链读 env 有 HKCU 回退，**不需要新开终端**；需要新终端（或用 `[Environment]::GetEnvironmentVariable(...,'User')` 读取）的只有直接读进程 env 的第三方工具。值不回显；registry 只声明名（`tokenEnv: "KIMI_WEB_TOKEN"`）。Git Bash 下的引号纪律见 `docs/certification-runbook.md` 代跑取证段。
- WAO 的边界：WAO 从 registry 的 `tokenEnv` 指定的环境变量读取 Bearer 凭据，不负责令牌发放。声明了 `kimiHome` 的车道不读它，直接读主目录的 `server.token`。

### 进程荚与维护命令

serve 为每个会话在创建时拉起 6-8 个助手进程（datasource/analyzer/officecli/mcp.json 条目）且**永不拆除**：没有空闲 GC，会话或工作区删除都不触发，上游也没有停荚端点。唯一的全量拆除原语是优雅 `POST /api/v1/shutdown`。治理分三层：

1. **终态会话卫生（自动）**：kimi-web run 以 completed 收口后，WAO 自动调 serve 的会话删除 API（门 = routing 缺席 + completed-only + 删前 busy 预探针；失败仅记事件，不影响 run 结果）。failed/aborted 的会话**故意保留**，作为迟到收取的取证源。delivery 被 accept 时，线系会话同样自动释放。转录事件族：`run.upstream_session_deleted` / `_already_gone` / `_delete_skipped` / `_delete_failed`。这只治会话仓/events 文件堆积，**不拆进程**。

2. **手动维护命令**（`npm run cli -- serve …`，或全局 shim `wao serve …`）：

   ```powershell
   npm run cli -- serve status                    # 实例元数据/荚规模/会话计数
   npm run cli -- serve sweep                     # 清扫规划（默认 dry-run）
   npm run cli -- serve sweep --apply             # 删"worktree 已亡"的 WAO 认领会话
   npm run cli -- serve recycle --workspace-dir D:\projects\.kimi-serve-worker-ws
   ```

   - `sweep` 按 WAO 转录的 `session.created` 认领（扫全部项目桶），只删"worktree 已亡"（形状 + 干净 ENOENT + 父目录在场三条件）的会话；台账在 `.wao/runs/serve-maintenance/sweep-ledger.jsonl`。跨 serve 生效（kimi 会话仓实例间共享）：58627 上由 WAO 历史派发产生的会话同样会被认领。
   - `recycle` 双门（WAO 全项目桶无 active run + serve 会话集合 soak 比对全 idle）→ 优雅 shutdown 全量拆荚 → 按上面的配方重启（env 由命令组装，`WAO_IN_WORKER=1` 恒注入）→ 就绪验证 → 端口核对。`--workspace-dir` 缺省取目标车道声明的 `serveWorkspaceDir`，车道没声明才要求显式给出。重启的子进程被挤到别的端口（目标端口被占、kimi 改绑下一个端口）时会被请优雅退出，结果带 `displaced` 指明去向、`ready: false`、退出码非零。就绪后的新 serve 由上面的空闲看护接管。只动 kimi 车道 serveUrl 指向的 worker 实例；Owner 主 serve（58627）名下的存量荚由 Owner 自行重启解决。
   - serve 已死（双面连接拒绝 × 两探 + 实例 pid 已死）时，recycle 跳过杀步直接重启（`revived: true`）；pid 活着但端口拒绝 = 可能正在启动，拒绝执行（`serve_not_listening_pid_alive`）。
   - exe 在一切副作用之前解析：显式 `--kimi-exe` 缺席即拒，缺省链 kimiHome/bin → PATH → `%USERPROFILE%\.kimi-code\bin`。重启失败或未就绪时退出码非零并附手动配方指路；shutdown 后 kimi 自清实例文件，重跑 recycle 会 `no_instance` 拒绝，须按配方手动拉起。
   - 时机：跑批间隙手动调用即可。忘了的后果是荚多攒几天（有界烦恼）；上游提供 idle 荚 GC 或 :delete 连带拆荚后，recycle 退役。

3. **会话隔离与树的回收**：readOnly 非复用 run 的强制隔离是 ephemeral 私有克隆——停止确认且没有新提交才删，否则留着（规则见架构 §4.3①）；delivery 验收后线系树按四道门释放（这条路径不删分支 `wao/<runId>`，分支的清退见[维护](maintenance.md)）。删树时内容与 git 元数据先删掉，但**空目录壳**可能被泄漏荚的工具壳占住句柄（Windows EPERM）——`serve recycle` 杀荚后自动清扫（输出 `emptyWorktreeHusksSwept`）。sweep 探针含 busy/main_turn_active 双字段，apply 逐项复探。存量会话可走 v2 `sessions:archive` 批量归档：归档态转录仍可读、restore 可逆，台账 `.wao/runs/serve-maintenance/archive-ledger.jsonl`。

### 私有主目录（根治助手进程堆积）

助手进程是主目录里的插件与 `mcp.json` 拉起的。不装它们的私有主目录（`KIMI_CODE_HOME`）下，serve 不拉任何助手进程——这是根治办法（为什么见决定 0074）。

车道条目写 `"kimiHome": "<私有主目录绝对路径>"` 即指向它：

- token 取自 `<kimiHome>/server.token`（不读环境变量）。
- `serve status|sweep|recycle` 以它为缺省主目录。
- 换主目录要换端口（清扫按 `serveUrl` 分家）；旧主目录的会话不会跟过来。

私有主目录要先单独登录一次（`kimi login`，勿复制 credentials），并用上面的脚本拉起一次（生成 `server.token`）。此后 serve 没在跑时由派发自动拉起（车道写了 `serveWorkspaceDir` 的话），否则手动拉起。

## 认证清单门禁（MCP 边界，默认关）

见 `docs/certification-runbook.md` §认证清单门禁（MCP 边界，默认关）（怎么开、怎么回退、成员资格与门禁只在 MCP 边界的理由）。
