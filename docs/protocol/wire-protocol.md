# 双平面通信协议规范 (Wire Protocol v1)

本文定义 `cli` / `frontend` 客户端与后台守护服务 `server` 之间的统一通信协议，对应源码契约目录 `contracts/wire/`。

---

## 1. 传输通道与鉴权

| 通道 | 适用客户端 | 端点与权限 | 鉴权方式 |
| :--- | :--- | :--- | :--- |
| **Local Unix Socket / Named Pipe** | `harbor` CLI、本地脚本、受管 Agent 子进程 | `~/.harbor/run/daemon.sock` (`0o600`, 父目录 `0o700`) / Windows Owner-SID Named Pipe | 依托操作系统同 UID 文件权限与 `0o700` 非软链父目录信任校验免 Token 直连，首帧发送 `hello` 协商协议代际与 `buildId` |
| **Daemon WebSocket** | 工作台代理或持有本机凭据的可信原生客户端 | `ws://<host>:<port>/ws` 或经 TLS 终止后的 `wss://.../ws`（默认绑定 `127.0.0.1`） | 校验 `Host` 与 `Origin` 白名单（无 `Origin` 与回环默认允许；远程/桌面 Origin 需配置在 `allowedOrigins` 中），`hello` 握手帧携带 `token` |
| **局域网内置 Hub WSS/WS** | 已授权浏览器 | `ws(s)://<可达的主机地址>:<port>/ws`（默认关闭，`allowLan = true` 显式启用；支持可选 fail-closed 本地 TLS） | 无 Cookie，经应用层 **E2EE v2**（Ed25519 身份密钥 + X25519 前向保密 + transcript 绑定 ChaCha20-Poly1305 + 6 位 SAS 核验）接入 |

本机浏览器仅向同源工作台代理提交临时会话。代理核验后替换 HELLO 凭据，浏览器不读 `daemon.token`。直接接入的原生程序须满足[本机凭据与目录条件](../architecture/runtime-layout.md)。

### 1.1 能力协商 (`hello` 握手)

RPC 客户端在业务请求前完成 `hello` 握手，校验协议代际、能力交集与网络/设备凭据（本机 `daemon.sock` 由 `0o700`/`0o600` 同 UID 文件系统权限保护免 Token，WebSocket 与远程通道强制校验 Bearer `token` 或 E2EE 设备签名）。受管进程在 `hello` 中携带 `managedSessionId` 与 `managedAgent` 来源信息，服务端结合 `sessionService` 权威会话记录核实角色并执行业务防呆护栏。Unix Socket 双方都提供 `buildId` 时，标识不一致会被拒绝。

当前兼容基线为 `harbor.compat.v1`，协议代际为 1。旧 Peer 权限格式、E2EE 握手版本与业务协议代际分别处理。现有协商和相邻转换框架支持模拟升代验证，正式转换链尚无跨代步骤。见 [ADR-0020](../adr/ADR-0020-two-package-protocol-compatibility.md) 和[兼容性验收边界](../security/compatibility-and-migration.md)。

## 2. 双平面帧格式设计

为避免终端高吞吐原始输出（如构建刷屏）阻塞 JSON-RPC 控制指令，协议采用**统一封装头 + 双平面负载**：

```text
[u32 BE payload_len][u8 kind][payload]
```
- 单帧最大负载上限：**16 MiB**。WebSocket 与 Unix 通道对超长响应返回带原请求 ID 的 `BACKPRESSURE` 错误。

| `kind` | 名称 | 方向 | 负载说明 |
| :--- | :--- | :--- | :--- |
| `0x01` | `CTRL_RPC_REQ` | Client → Server | UTF-8 JSON-RPC 2.0 请求帧 `{ id, method, params }` |
| `0x02` | `CTRL_RPC_RES` | Server → Client | UTF-8 JSON-RPC 2.0 响应帧 `{ id, result \| error }` |
| `0x03` | `CTRL_EVENT` | Server → Client | UTF-8 JSON 服务端主动推送事件（`AgentEvent`, `WorkspaceEvent`, `SessionEvent`, `BotEvent`、本机 `hub.changed`、定向 `terminal.control`） |
| `0x04` / `0x05` | `ATTACHMENT_REQ` / `ATTACHMENT_RES` | 上传请求 / 读取响应 | 仅 E2EE 内，协商 `attachment-bytes-v1` 与 `chat-attachments` 后可用 |
| `0x06` | `HISTORY_KEYS` | Server → Browser | 仅 E2EE 内，协商 `history-keys-v1` 后可用 |
| `0x11` | `PTY_WRITE` | Client → Server | `[u16 BE sid_len][sid_utf8][raw_bytes]`（终端按键输入） |
| `0x12` | `PTY_FENCED_WRITE` | Client → Server | `[u16 BE sid_len][sid_utf8][i32 BE expected_fg_pgid][raw_bytes]`（**前台进程组围栏写入**） |
| `0x13` | `PTY_FLOW` | Client → Server | `[u16 BE sid_len][sid_utf8][u8 action: 0=pause, 1=resume]`（背压流控，服务端自带 5s 超时防死锁） |
| `0x81` | `PTY_DATA` | Server → Client | `[u16 BE sid_len][sid_utf8][u64 BE seq][i32 BE fg_pgid][raw_bytes]`（带递增序号与前台 pgid 的终端字节流） |

---

### 2.1 密文内可选编码

外层协商、限额和回退见[中继协议](nodes.md)。以下编码均在加密前执行。接收方先认证密文，恢复原 RPC 或事件后仍按原权限、对象归属与序号规则处理。

- **附件**。仅对 `attachment.upload` 请求与 `attachment.read` 成功响应取出分块。载荷为 `[u32 BE 元数据字节数][去掉 data 的 UTF-8 JSON][原始分块]`，元数据最多 64 KiB，分块 1 至 256 KiB。直接 RPC 使用 params 或 result，跨主机按 node.call 的 workbench 输入或嵌套响应定位。Peer 在密文内用单字节 04 或 05 后接相同载荷。拒绝重复 data、截断和超限。分块偏移、完成标记、文件上限和断线清理不变。
- **流式事件**。协商 `delta-batch-v1` 后，同一通道、会话、轮次和消息连续的 `message.delta` 首条立即发，后续从入队开始最多等 8 ms 定时器，每批最多 32 条、64 KiB 且满足路径限额。浏览器接收顺序拼接的完整帧，Peer 多条时接收 JSON stream 数组。交互、结束、RPC 回复、终端和切流先冲刷，单条超批限走原单帧检查。发送前核验授权，撤权或断线丢弃待发批次。密封后写入失败关闭通道，避免序号缺口。
- **固定字段压缩**。只对 `agent.history` 和分页 `agent.subscribe` 响应的 events 使用静态字典，将每条恰好五个字段的外壳表示成 `[seq,timestampMs,sessionId,workspaceId,event]`。正文、工具输入、凭据及外部可控值原样保留，不进入字典，也不共享压缩上下文。字段不匹配、少于 32 条、原文不足 8 KiB 或节省不足 5% 时跳过。最多 4096 条，解码在展开前按每条固定增加 54 字节校验，展开后不得超过路径上限或 4 MiB。无通用解压入口。

## 3. 核心控制面 RPC 方法清单（v1）

### 3.1 守护进程与健康检查
- `daemon.status` 返回 `running: true`、[启动元数据](../../contracts/wire/internal/rpc-schema.ts)（`pid`、`bootId`、`protocolVersion`、`socketPath`、`wsUrl`、`startedAtMs`）、`activeSessions`、`activePtySessions` 和可选 `processHost`。`startedAtMs` 是 Unix 毫秒时间戳。`activeSessions` 统计 `management=active` 的会话，含已休眠会话。`activePtySessions` 单独统计 PTY 运行时中的会话。
- `daemon.autostart`：`{ action: 'status' | 'enable' | 'disable' }` → 返回 `{ supported: boolean, enabled: boolean, platform: string, servicePath?: string, reason?: string }`。管理当前操作系统用户登录时的后台守护进程自启动项（macOS `~/Library/LaunchAgents/dev.harbors.daemon.plist`、Linux `~/.config/systemd/user/harbors-daemon.service`）。所有可信工作台均可查询和切换目标主机自启，受管 Agent 禁止修改。系统不支持或需要现场确认时返回明确原因。
- `daemon.shutdown`：触发优雅停机（落盘状态并按策略清理/保留会话）。

### 3.2 Workspace / Worktree 管理
- `workspace.list`：默认列出已纳管仓库与所有 Worktree（含可选 `icon?: string | null` 专属线框图标标识）。传入 `workspaceId` 时只查询该项目并读取实时分支，非 Git 目录返回空 `branch`。兼容旧节点时客户端仍按 ID 筛选返回的数组。
- 工作台通过 `agent.create` 的独立参数形式 `{ temporaryDirectory, lazy: true, mode: "structured", useDefaultAgent: true }` 创建临时对话。也可指定 `agentKind` 和标题。仅接受可读可进入的绝对目录，记录真实路径。服务端生成与会话一一对应的作用域 ID，不写工作区表。未登记的 ID 不能充当项目授权。受管进程不可发起，禁止混用工作区、Worker、旁路及命令覆盖参数。
- 工作台明确确认后发送 `workspace.register` 的 `{ sessionId, confirmRegistration: true }` 形式。服务端从活跃临时主会话取目录，复核权限、路径和冲突，沿用原作用域 ID 登记并广播项目事件。旧端缺少必填的 `workspaceId` 或 `repoPath` 时拒绝新形式，客户端不降级重试。
- `workspace.register` 用 `{ repoPath, name?, icon? }` 登记已有目录。`workspace.create` 用 `{ repoPath, name, baseRef?, icon? }` 创建工作区，名称必填。两者均返回工作区元数据，见[工作区处理器](../../server/rpc-dispatcher/internal/handlers-workspace.ts)。
- `workspace.update`：`{ workspaceId, icon: string | null }` → 更新项目专属线框图标标识，返回更新后的 `WorkspaceInfo` 并广播 `workspace.updated`（本机桌面、已配对手机与已配对的跨机工作台均可调用）。
- `workspace.remove`：`{ workspaceId, destroy?, deleteBranch?, force? }` → 默认关闭会话并取消注册，保留磁盘文件。仅 destroy=true 时销毁无活动会话的干净受管 Git 工作树。deleteBranch 仅可用于销毁，force 仅允许强制删除对应分支。

### 3.3 持久会话与终端

协议 v1 增量扩展，保留原有 status、agentMode、agentKind、externalSessionId、resumable 字段。SessionRecord 额外返回以下信息，旧客户端可忽略未知字段。新客户端对缺失能力的记录禁用破坏性操作。

| 字段 | 取值 |
| --- | --- |
| sessionKind / runtimeKind | terminal 或 agent / pty 或 structured |
| management | active、archived |
| runtimeState | starting、online、dormant、stopped、exited、failed |
| activity | idle、running、waiting_approval、waiting_input |
| capabilities | 允许操作的数组，取自 rename、archive、restore、delete、stop、hibernate、interrupt、send、approve、configure、attach |

除列表外下列命令都需要 sessionId。服务端始终复核，冲突返回 CONFLICT，失效 ID 返回 NOT_FOUND。

| 请求 | 附加参数和结果 |
| --- | --- |
| session.list | 可选 workspaceId、includeArchived，默认仅正常会话，返回记录数组 |
| session.get / session.capabilities | 分别返回完整记录和操作数组 |
| session.history | 本机按会话读取可见消息，参数和边界见下文 |
| session.rename | title，返回更新后的记录 |
| session.promoteSideChat | 清除附属旁路会话的 `sideOfSessionId`（置为 `null`），升格为正式独立会话（解锁完整配置切换能力）并广播 `session.updated` |
| session.stop | 显式结束进程，返回记录。中断当前轮仍用 agent.sendTurn 的 interrupt |
| session.archive / session.restore | 返回记录。归档按需先安全休眠（主会话归档时其名下未升格的 `sideOfSessionId` 附属旁路会话同步静默休眠），恢复不启动进程 |
| session.delete | 正式会话须先归档且 `confirm: true`（删除主会话时自动级联删除其名下全部未升格的 `sideOfSessionId` 附属旁路会话）；未升格的 `sideOfSessionId` 附属旁路会话支持在空闲/停止后凭 `confirm: true` 直接彻底销毁（不经隐藏 `archived` 中转），返回 `{ sessionId }` |

session.archived 和 session.restored 广播携带 session，session.removed 携带 sessionId。请求响应只回原连接。重复归档或恢复当前状态不重复通知。本地历史由 agent.history 独立读取。详见 [ADR-0008](../adr/ADR-0008-session-lifecycle.md)。


- `terminal.create`：`{ workspaceId, cols, rows, command?, env? }` → 启动受管 PTY + Headless VT 仿真器。
- `terminal.attach`：`{ sessionId, cols, rows, afterSeq? }` → 返回 `{ snapshotAnsi, seq, fgPgid, mode?, deltaBase64? }` 并订阅后续 `PTY_DATA`（同时释放该会话的流控暂停）。未传 `afterSeq` 或服务端回放缓冲已溢出时返回全量快照（`mode: 'snapshot'`）；传入 `afterSeq` 且可与服务端有界回放缓冲无缝衔接时返回增量字节（`mode: 'delta'`、`deltaBase64`，当 `afterSeq === seq` 时为空增量），前端保留现有终端实例直接追加而不清屏。
- `terminal.detach`：`{ sessionId }` → 取消当前客户端订阅，后台进程保持运行。
- `terminal.resize`：`{ sessionId, cols, rows }` → 同步调整 PTY 与 Headless VT 尺寸。
- `terminal.kill`：`{ sessionId, signal? }` → 显式结束进程。旧 remove=true 请求被拒绝，须改用归档和确认删除。

### 3.4 Agent 原生会话、配置与唤醒导入

`tool.finished` 可携带 `subagents` 增量数组，每项包含子线程 `id` 和可选的 `name`、`task`、`status`、`message`。按父轮次、子线程 ID 和事件序号合并，缺失字段保留原值。工具成功不代表子线程完成。Codex 独立活动使用 `toolKind=subagent_activity` 的工具事件对传递，客户端仅在子代理面板展示。旧事件无需迁移。
- `agent.catalog`：列出已成功加载的 Agent 适配器（默认宿主不预装，允许显式注入）（请求时自动按插件目录与 `agent-links.json` 的 `mtimeMs` 指纹增量热重扫）及本机 CLI 安装探测结果，返回 `AgentCatalogEntry[]` 数组（保持结构稳定以兼容跨机旧节点；`AgentKind` 覆盖 5 个内置枚举与合法的自定义插件 `id`）。
- `agent.plugins`：`{ action?: 'list' | 'reload' | 'installLink' | 'installPackage' | 'checkUpdates' | 'installOnline' | 'installCli' | 'uninstall', targetPath?, pluginId?, confirmCli?, expectedPackage?, registryUrl?, progressOnly? }` → 返回 `{ catalog: AgentCatalogEntry[], rejected: AgentPluginDiagnostic[], agentsDir: string, linkedDirs: string[], hostApiVersion: string, harborVersion: string, canManageLocal: boolean }`。`checkUpdates` 成功后，目标主机在内存中保留最近一次成功检查时间，随线上目录结果返回可选的 `checkedAt`（ISO 8601）。检查失败不推进时间。`list`（默认，带 `mtimeMs` 自动增量发现）与 `reload`（强制穿透 ESM 缓存热重扫）支持本机、已授权手机与跨机完整工作台查询。官方隔离入口仅可查询受限的兼容信息，详见[入口能力表](../security/permission-matrix.md#入口能力表)。完整入口可查看被静态版本门禁拒载的插件（`invalid_manifest | incompatible_plugin_too_old | incompatible_host_too_old | load_error` 及 `upgradeHint`）；`installLink`（向 `$HARBOR_HOME/config/agent-links.json` 登记外部本地 Adapter 文件夹并热加载）与 `uninstall`（移除受管目录插件或取消外部目录链接）由本人从具备管理权限的完整工作台或人工 CLI 操作，路径按目标主机解释。本机活跃的结构化主会话与项目子会话还可执行 `reload` 和默认源 `checkUpdates`，返回 `canManageLocal: false`。强制重载前若插件目录指纹与上次扫描不同，先返回冲突。目录指纹是变化提示，不能代替包签名或操作系统隔离。安装、卸载、换源与授权仍由用户控制。
- `agent.commands`：`{ sessionId?, workspaceId?, agentKind? }` → 返回 `{ commands: AgentComposerCommand[] }`，聚合目标主机已缓存的引擎协议可用命令（如 ACP/Antigravity `available_commands_update`、Claude `init` 的 `slash_commands / skills`）与当前工作区/用户目录扫描到的自定义命令、技能（`SKILL.md`）及 Codex 提示词模板（`~/.codex/prompts/*.md`），并统一过滤 `/exit`、`/quit`、`/logout`、`/keybindings`、`/statusline`、`/resume`、`/config`、`/vim` 等纯 TUI 控制命令，供空白懒启动会话与已运行会话零等待呼出 `/`（及 Codex `$`）自动补全菜单。运行期子进程上报命令变更时透出 `commands.updated` 事件；`turn.finished` 可选携带 `suggestedPrompt` 供输入框零成本幽灵建议优先展示。
- `workspace.files`：`{ workspaceId?, sessionId?, query?, limit? }` → 受控检索目标主机上已登记项目工作区（或会话 `cwd`）下的相对文件与目录列表 `{ entries: WorkspaceMentionEntry[] }`（优先走 `git ls-files -co --exclude-standard`，非 Git 目录回退有界遍历，自动剔除 `.git`、`node_modules`、`dist`、`coverage`、`.worktrees` 等目录并防越界路径穿越），驱动项目会话与项目 Worker 会话的 `@` 上下文引用补全。
- `agent.create`：`{ workspaceId, agentKind, useDefaultAgent?, mode: 'structured' | 'pty', initialPrompt?, model?, effort?, speed?, defaultSafetyMode?, lazy?, sideOfSessionId?, commandOverride?, argsOverride? }`（传入 `sideOfSessionId` 时创建挂在目标主会话名下的单流附属旁路只读问答，校验父会话活跃且非嵌套附属会话，强制以 `plan` 只读档位锁定初始化；附属旁路会话不出现在左侧常规主列表与全部会话列表中）
- `agent.sendTurn`：`{ sessionId, content, interrupt?, enqueue?, clientMessageId?, attachments?: readonly { id: string }[] }`（工作台消息发送携带 `enqueue: true` 与 `clientMessageId`，服务端完成轻量校验、`clientMessageId` 幂等去重与附件元数据校验后立即持久化写入 `session_queues` 并毫秒级返回最新队列快照 + 广播 `kind: 'queue'` 实时事件，由后台单会话互斥协程事件驱动唤醒 `dormant` / 可恢复无进程 `error` 会话并串行投递；未传 `enqueue: true` 的 CLI / 直调 RPC 保持同步投递语义；当目标会话存在在途 Worker 派发单时，带非空 `content` 的 `interrupt` 或待发队列消息延续同一在途派发单待最终轮次完成后回传父会话，纯停止 `interrupt: true, content: ""` 则将该在途派发单结单为 `interrupted` 并向父 Bot 会话投递人工中断通知）。
- `agent.approve`：`{ sessionId, requestId, decision: 'allow' | 'deny', reason? }`（仅限真实人工工作台或人工终端调用；所有受管 Agent 子进程调用一律返回 `UNAUTHORIZED`）。
- `agent.setConfig`：`{ sessionId, configId, value }` → 实时调整模型、推理强度、速度及目标引擎支持的原厂执行权限模式（例如 `plan | default | accept-edits | auto | bypass`；客户端需获授权且当前会话具有 `configure` 能力。执行中或只有启动级选项时不可在线切换。未调 `session.promoteSideChat` 升格的 `sideOfSessionId` 附属旁路会话锁定 `plan` 只读，拒绝切换至其他权限档位；受管 Agent 子进程无权自调此接口）。
- `agent.hibernate`：`{ sessionId }` → 主动释放空闲结构化会话的后台子进程并转入 `dormant` 休眠可续聊态。
- `agent.readSummary`：`{ sessionId }` → 读取会话最新一轮回复摘要、工具调用计数与状态（供 Bot 与 `harbor session read` 使用）。
- `agent.waitTurn`：`{ sessionId, afterSeq?, timeoutMs? }` → 等待目标会话当前轮次收束（`turn.finished` / `waiting_approval` / `error`）并返回结构化摘要（供 `harbor session start|send --wait` 使用）。
- `agent.listExternal`：`{ workspaceId, agentKind? }` → 扫描当前工作区下外部 CLI（如 `agy acp session/list`、`~/.codex/sessions`）尚未导入的已有历史会话。
- `agent.importExternal`：`{ workspaceId, agentKind, externalSessionId, title? }` → 导入外部历史会话并拉取完整对话记录无缝续聊。
- `agent.subscribe {sessionId, paged:true, afterSeq?, limit?, maxBytes?}` 先注册本连接的单会话订阅，返回固定上界的历史页、当前有效 pendingApprovals 和 configOptions。首次不传 afterSeq，恢复传已确认的连续序号。
- `agent.setConfig {sessionId, configId: "switchAgent", value}` 为已有结构化会话更换引擎。value 是目标 kind。成功广播 session.updated 和带可选 `agentSwitch {from, to}` 的 session.status（dormant）。空白会话原有的 `configId: "agent"` 语义保持不变。切回已使用过的引擎后，在该引擎尚未开始新一轮且会话仍处于休眠时，`configId: "mode"` 只更新下一次启动的权限，不唤醒进程。服务端校验目标适配器能强制执行所选的通用档位。历史线程的旧权限不参与恢复。
- `session.history {sessionId, recent?, from?, to?, before?, search?, detail?, offset?, limit?}` 返回 `{items, nextBefore?, incomplete}`。默认最近 5 轮，recent 和 limit 各最多 100，limit 默认 30 条。from、to 含端点，before 不含端点。search 忽略大小写，最长 256 个字符。范围和搜索默认跨轮次。每次最多扫描 4 页，每页 500 个事件、2 MiB。多字符搜索最多先向前读三页，预留一页拼接扫描边界上连续的同一助手消息。遇到不同消息或序号缺口停止拼接。用 nextBefore 继续向前翻页，遇到缺口时检查 incomplete。每条含 seq、endSeq、role、text、truncated，按序正排。预览 1500 个 UTF-16 单元，用 detail 指定起始序号，offset 指定字符偏移，每次最多读取 32768 个单元。长回复达到物理扫描上限时，当前条目返回 `truncated: true` 和 `nextDetail`，下一次用该序号作为 `detail` 并重置 `offset` 为 0。仅有 `truncated` 时继续按本次返回的文本长度累加偏移。
- 历史只投影用户文本、助手可见文本和引擎变更。隐藏思考、系统事件、内部通知、工具参数、审批和附件元数据不返回。受管连接必须有活跃的 managedSessionId，仅本机结构化主会话可指定其他非旁路结构化会话。受管连接仍禁止原始历史和订阅。跨会话查阅时先合并当前读取范围内的消息片段，再按交接规则遮罩常见凭据，最后执行搜索和详情切片。手工写入正文的其他内容仍可见。
- `agent.history {sessionId, beforeSeq? | afterSeq?, throughSeq?, limit?, maxBytes?}` 只回请求方，不订阅、不恢复进程。默认读取末页。beforeSeq 和 afterSeq 互斥且不含端点，throughSeq 是本批补齐的含端点上界。
- `agent.unsubscribe {sessionId}` 幂等退订，返回 sessionId 和 unsubscribed。面板关闭或隐藏只改变本机订阅，后台会话继续运行。
- **本地图片安全预览（本机 HTTP Bearer-only 与 Hub E2EE 分块双通道）**：本机回环直连下支持 `GET /api/local-image?path=<absPath>`（**严格 Bearer-only**：仅接受 `Authorization: Bearer <session>`，任何携带 `?token=` 查询参数的请求直接返回 `401`；`realpath` 根目录限制、图片白名单后缀、`<= 25 MiB`、`nosniff`、SVG `sandbox`）；经由任何局域网或公网 `Hub` E2EE 通道连接的浏览设备，一律通过加密通道内的受控图片分块读取 RPC 拉取二进制块并在浏览器本地合成为 `Blob URL` 渲染，严禁向公网/局域网 Hub 发起明文图片 HTTP 请求或在 URL 中暴露任何 token。

### 3.5 多 Bot 与长期记忆管理（ADR-0005）
- `bot.list`：列出所有已创建的 Bot 实体（`botId`, `name`, `purpose`, `icon?`, `agentKind`, `homePath`）。Bot 可以没有会话，通过 SessionRecord.botId 查询所属会话。
- `bot.create`：`{ name, purpose?, icon?, agentKind, model?, effort?, speed?, safetyMode?, nativeLaunchMode? }`（两种权限字段互斥） → 初始化 `~/.harbor/bots/<botId>/`（`SOUL.md`、`MEMORY.md`、`memory/` 及同步指令文件），保存 bot 范围的默认执行配置与可选专属线框图标标识，不创建会话或启动引擎。
- `bot.update` 接受 `{ botId, name, purpose, icon?, safetyMode? }`，返回更新后的 BotRecord 并广播 `bot.updated`。名称非空，简介可清空，`icon` 为受控图标注册表键名（或 `null` 回退按名称确定性默认图标）。通过 settings.save 修改新会话的默认引擎、模型与权限档位，用户编写的角色和记忆文件保持原样。本机桌面、已配对手机及已配对的跨机工作台均可直接调用。
- `settings.save` 的 `values.codexNetwork?` 仅可用于 Codex 的 `agent`、`workspace` 和 `bot` 默认项，取值 `restricted`、`localhost` 或 `enabled`。省略时继承上级，旧数据保持兼容。会话在 `launch.codexNetwork` 保存创建时的解析结果，唤醒沿用该值。仅本机模式要求 app-server 支持并启用代理，校验失败不降级为全网访问。
- `bot.update` 的 `safetyMode` 可设为权限档位或 `inherit`，后者清除 Bot 的档位覆盖。权限配置存放在 `run_defaults` 中，[BotRecord](../../contracts/events/internal/domain-events.ts) 仅记录绑定的 `agentKind` 等角色信息。通过 `settings.save` 设置权限时使用 `agent`、`workspace` 或 `bot` 作用域，`safetyMode` 与 `nativeLaunchMode` 互斥。见[设置校验](../../server/rpc-dispatcher/internal/handlers-settings.ts)与[配置解析](../../contracts/events/internal/defaults.ts)。
- `agent.setConfig` 只更新当前对话，唤醒时沿用。可在线修改的字段由引擎决定。见[配置来源](../design/features/settings.md)和[原厂限制](../design/features/agent-chat.md)。
- 同机项目 `worker.start` 可选 `reuseSessionId` 指定会话或 `newSession: true` 强制新开。指定会话与新开、工作树、引擎配置覆盖和跨 Bot 委派互斥。可选 `independentReview: true` 新开隔离验收会话。`worker.start` 与 `worker.send` 的可选 `taskId` 必须属于当前会话实际执行范围。同 Bot、同项目目录及检出环境按本期、已完成直接前置、已完成同父任务依次选择，跨任务须先确认旧回执。派发持久化可空 `checkoutKey`（目录、工作树和分支指纹）与 `independentReview`（0/1），旧记录无指纹不自动复用。跨任务首轮 `worker.stop` 携带当前 `dispatchId`。复用命中时返回原会话、独立派发单及 `reused: true`。指定不可用返回 `CONFLICT`，不自动另开。派发单新增可空 `taskId` 和 `cycleRunId`，由服务端根据当前负责会话写入。旧记录不回填，客户端传入的任务号和书签均不能授予控制权。
- `worker.start` 可为同机项目指定 `--agent`、`--model`、`--effort`、`--speed`，不提供 `--safety` 或 `safetyMode` 覆盖。指定目标 Bot 时拒绝传入这四项配置覆盖。`worker.send` 续派不重置子会话。默认值与跨引擎处理见[委派规则](../design/features/worker.md)。

- 受管主会话经本机 CLI 调用 `bot.create` 仅传 `{name,purpose?}`，引擎由服务端确定。受管 Bot 主会话调用 `bot.update` 仅传 `{botId,name,purpose}`，目标必须是自身。其他字段拒绝。旁路问答只可查询可见任务。详见[受管 Bot 资料](../security/permission-matrix.md#受管-bot-资料)。
- **三层受管 Agent 控制面防越权护栏**：所有受管 Agent 子进程注入 `HARBOR_SESSION_ID` 与 `HARBOR_MANAGED_AGENT=1`，严禁调用 `agent.approve`、`settings.save`、`bot.remove`、`bot.createSession`、`agent.setConfig`、`agent.plugins`（`installLink`/`uninstall`）、`session.promoteSideChat`、`daemon.*`、`hub.*`、`lan.*`、`node.manage`/`node.call` 或销毁主工作区及无关会话；普通项目会话、项目 Worker 与附属侧边对话（`sideOfSessionId` 非空）均属于叶子执行节点，严禁调用 `worker.start` 派发子会话。
- `bot.createSession`：`{ botId, title?, sideOfSessionId?, agentKind?, model?, effort?, speed? }` → 新建独立结构化对话（或携带 `sideOfSessionId` 时创建初始 `plan` 只读的附属侧边对话）并返回 SessionRecord。通过 `session.created` 同步，初始状态为 dormant，agentKind 和 launch 保存创建时选择的引擎和可选 model、effort。首次发送和恢复时应用最新的执行权限。各次会话的 CLI 环境含 HARBOR_BOT_ID 和 HARBOR_BOT_SESSION_ID。
- Bot 与主会话在 `session.list`、`session.get` 和会话更新事件中提供可选的 `execution`。其中 `status` 表示整体状态，`sessionId` 定位当前需要处理的会话，`pendingApprovalCount` 汇总本会话、在途 Worker 及名下附属旁路会话（`sideOfSessionId`）的未决审批计数，`reason` 区分 Worker、回报、结果未知和失败。旧端缺少该字段时沿用原状态。顶层 `status`、能力和审批计数仍描述本会话进程，用于接收回报、休眠与唤醒。全局审批统计只累加本地计数。`activeWorkerCount?` 只计名下未结束的子派发。全部结束后仍有回报待消费时，计数可以为 0 且 `pendingWork=true`。旧端缺少计数时不能据此判定已完成。`pendingWork` 表示仍有派发或回报在途，`needsVerification` 表示结果不明，`failedWork` 表示存在未结清的失败，用于汇总执行状态与保护会话归档。
- 新建普通结构化对话时，`useDefaultAgent: true` 由执行主机选择可用的项目 Agent 或自动选择。显式指定引擎时仅应用匹配该引擎的项目覆盖。
- `agent.create` 可带 createdBySessionId 创建项目 Worker。服务器核对活跃的 Bot 对话、所属 Bot 与项目目录，派生 createdByBotId。两者仅为历史来源标识。原有仅带 Bot ID 的调用不推测会话来源。
- `bot.remove` 要求先归档全部 Bot 对话，移除 Bot 并归档其主目录，项目 Worker 保留。
- `bot.getMemory`：`{ botId }` → 读取磁盘最新 `SOUL.md`、`MEMORY.md`（附带 `soulHash`、`memoryHash`）、`memory/*.md` 列表与 `overriddenInstructionFiles`（被用户手改跳过覆写的规则文件名），并同步 CLI 指令文件（详见 [ADR-0013](../adr/ADR-0013-bot-instruction-assembly-and-memory-sync.md)）。
- `bot.setMemory`：`{ botId, soulMarkdown?, memoryMarkdown?, expectedSoulHash?, expectedMemoryHash? }` → 按可选哈希执行 CAS 乐观锁校验（不匹配时返回 `BOT_MEMORY_CONFLICT`），仅更新显式提交的源文件并原子刷新由 Harbors 管理的 CLI 指令副本；无法确认由系统生成或已经手动修改的指令副本保留原文。

---

## 4. 关键协议不变量
1. **快照/增量与实时流严格衔接**：`terminal.attach` 返回的 `snapshotAnsi`（全量 `mode: 'snapshot'`）或 `deltaBase64`（增量 `mode: 'delta'`）必然对应确定的 `seq`，客户端丢弃 `<= seq` 的历史帧并从 `seq + 1` 起按序应用。
2. **自动化写入必须使用围栏**：编排器或 CLI 自动注入命令时必须优先使用 `PTY_FENCED_WRITE`，当 `fg_pgid` 不匹配时服务端拒绝写入并返回冲突错误。
3. **背压防雪崩**：服务端对每个客户端连接维护有界发送队列；慢客户端未及时消费时触发丢弃/降级或保护性断连，绝不拖慢后台 PTY 进程与其他正常客户端。

## 5. 统一 Hub 端到端加密浏览接入与断线重连（ADR-0019）

通过 `hub.status` 和 `hub.manage` 管理目标主机的接入路径。配对、短码和设备身份见[节点协议](nodes.md)，可信设备的管理范围见[操作边界](../security/permission-matrix.md)。E2EE v2 的握手记录绑定 `initiatorKind`、`channelId`、`inviteId` 和 `canonicalHubKey`。双方独立派生短码，`e2ee.state` 不传输明文短码。

支持分类型接入的主机在 `hub.status` 返回 `accessEnabled`、`inviteHosts`（按 `node` 和 `device` 分组）及 `lanCandidates`（候选地址）、`lanBindHosts`（保存范围，null 表示旧版通配）和 `lanInterfaces`（当前邀请地址）。`hub.manage` 的 `setAccess { kind, enabled }` 控制该类型在所有 Hub 上的接入与重连，关闭时清理该类型的连接、未决申请和邀请，保留已配对记录。`setInviteHost { kind, host }` 仅改变本机邀请地址，传 `null` 恢复自动选择。地址变化使对应类型的旧本机邀请失效。界面通过 `setLan.hosts` 提交地址数组，尚无独立接入配置时以变更前的启用状态初始化两项接入（全新配置均关闭）。CLI 的 `--host` 对应单个 `host`，未配置独立接入时沿用兼容行为（首次开启局域网时两项均开启）。应读取 `hub.status` 核对两类实际接入状态。独立切换接入时用 `setAccess` 的 `preserveLan: true` 保留监听设置。见[节点协议](nodes.md)。

重连先取 `session.list` 和 `pendingApprovalCount`，按可见会话与 `afterSeq` 补齐记录。只恢复读取与订阅，写入结果未知时先核实。`terminal.attach` 返回当前连接的 `control` 状态，远端默认只读。用 `terminal.control { sessionId, action: 'take' | 'release' }` 接管或释放输入。`4003` 表示撤销或拒绝，`4004` 表示入口关闭。清理相应通道的状态，不重连已停用的入口。

## 6. 历史页与实时流

| 字段 | 解释 |
| --- | --- |
| sessionId、throughSeq | 会话和快照末序号。翻页和补齐沿用该上界 |
| fromSeq、toSeq | 本页覆盖的闭区间，包含确认的缺口。空页两端均为 0 |
| events、gaps | 升序事件和区间缺口。原因是 missing、invalid 或 oversized |
| hasOlder、hasNewer | 同一快照中是否还有前页或后页 |
| partialStart、partialEnd | 边界切进同一轮次，跨页按 ID 和序号拼接 |

事件预算默认 160 条和 512 KiB，最高 500 条和 2 MiB，按序列化 UTF-8 字节计量。页头和订阅附带的运行时快照单独计量，待办和配置合计上限 2 MiB，超限时返回 BACKPRESSURE，仍可通过 agent.history 查阅。优先在轮次间分页。单条超过本页预算时保留数据库原文，通常返回 `oversized` 缺口。例外见[历史解码](../../core/storage/internal/history-page.ts)。对原始记录不超过 16 MiB 的合法 `turn.started`，先尝试保留轮次、消息标识和有效附件等字段，必要时缩短 `userPrompt` 并加 `…[内容过长已截断]`。能放进本页就返回同序号的事件，仍放不下才返回缺口。因此 `gaps=[]` 只保证本页序号连续，不能保证提示词完整。实时单条过大时用 `kind=agent.historyGap` 通知 sessionId 和 seq，客户端按区间补读并显示缺失。当前轮有缺口时摘要标注 historyIncomplete=true。单轮摘要过大返回 BACKPRESSURE，可改读分页历史。

客户端重开或重连时，若增量首包未覆盖全部新增事件且新增超过 160 个序号，可用同一 throughSeq 请求 agent.history 末页。验证成功且视图仍跟随底部时，以末页重新建立历史窗口，沿用订阅的运行时快照。窗口之前的内容按 beforeSeq 翻阅，不计作已接收或已丢失。窗口内的实时跳号仍按连续性规则修复。

订阅者先暂存早于响应到达的实时事件，按序去重。只有已收到的连续事件和服务端明确确认的缺口能推进连续水位。遇到跳号定向读取缺段，向前翻旧页使用独立游标。工作台收到 `partialStart && hasOlder` 时，保持 `throughSeq` 不变，以该页 `fromSeq` 为下一次 `beforeSeq`。每批最多读取四页，全部验证通过后按序合并并更新游标。跨连接、切换主机、撤销授权或会话删除后丢弃旧请求。查看历史不会触发消息、工具或审批动作。参见 [ADR-0010](../adr/ADR-0010-agent-history.md)。

客户端无法识别的实时或历史事件不算已确认的缺口。例如，已读到序号 1，实时推送和历史补读都无法解析序号 2 时，客户端提示错误并保留 `lastSeq = 1`。重试从 `afterSeq = 1` 开始。若补回的序号 2 是有效的 `commands.updated`，客户端恢复可用命令列表并将游标推进到 2。

## 7. 消息语义和只读诊断（v1 增量）

RPC 由守护进程按方法路由，响应只发给原连接和原 id。方法策略和共享参数校验以 [policies.ts 的 schemas 表](../../contracts/wire/internal/policies.ts)为准。前端协议客户端和服务端对表内方法共同执行 `validateRpcParams`，例如 `settings.read` 拒绝未知字段。表外方法继续按分发器与各处理器的规则校验。授权以连接实际来源为准，客户端传入的 trace、设备声明或插件 ID 均不能授予权限。

| 请求 | 参数与结果 | 范围与限制 |
| --- | --- | --- |
| workspace.directories | { path?, offset? } → { path, parent, directories, nextOffset } | 任一可信工作台。默认用户主目录，接受绝对路径或 ~/。每页最多 200 个直接子目录名，忽略隐藏项、符号链接与文件，不读取内容。 |
| agent.approve | sessionId、requestId、decision、可选 reason → sessionId、requestId、decision | 已认证，后台复核会话能力、有效待办和提交占用。写入 |
| diagnostics.read | 可选 after、limit → records、cursor、hasMore、dropped、runtime | 本人从任一可信工作台或 CLI 读取目标主机脱敏诊断。拒绝 hook，不追踪本方法 |

所有 RPC 默认等待 15 秒。agent.create、agent.sendTurn、workspace.create 和 bot.create 默认 60 秒，agent.waitTurn 默认 185 秒，调用者可以显式覆盖。查询可以主动取消等待，显式开启重试时仅可在原连接就 TIMEOUT 或 UNAVAILABLE 再尝试一次。浏览器与 CLI 不自动重发写入。CANCELLED 仅表示停止本次等待。已发送写入超时、等待响应期间断线或无法确认提交时报告 OUTCOME_UNKNOWN，先核对状态，不能据此判断执行失败。中断任务仍须调用现有业务命令。

### 目录与会话变更通知

[ServerEvent](../../contracts/events/internal/domain-events.ts) 用 `kind` 区分资源域，用 `payload.type` 区分动作。客户端按以下标识更新投影。

| kind | payload.type | 载荷与处理 |
| --- | --- | --- |
| `workspace` | `workspace.created`、`workspace.updated`、`workspace.removed` | 新增或更新用 `workspace`，移除用 `workspaceId` |
| `bot` | `bot.created`、`bot.updated`、`bot.removed` | 新增或更新用 `bot`，移除用 `botId` |
| `session` | `session.created`、`session.updated`、`session.archived`、`session.restored` | 用 `session` 替换记录，按管理状态调整列表 |
| `session` | `session.exited`、`session.removed` | 退出携带 `sessionId` 和可空 `exitCode`，保留会话记录。移除才按 `sessionId` 删除 |
| `settings` | `settings.changed` | 通知不带配置值，重新调用 `settings.read` |

### 7.1 关联与阶段

RPC 请求、响应和服务端事件可含顶层 trace，包含 UUID 格式 traceId、spanId 和可选 parentSpanId。旧客户端可忽略，缺失时由接收端生成。RPC id、业务审批 requestId、会话、轮次、事件序号各自独立。诊断中前两者分别表示为 rpcId 和 approvalId。非 UUID 的外部标识使用关联标签，可能碰撞，禁止用作业务身份判断。每条诊断带时间、来源和目标，可附耗时、结果、错误码、连接或面板实例标识。无正文和原始错误。

| 阶段 | 观测边界 |
| --- | --- |
| request / received / dispatched | 发起、收到、分发到处理者 |
| committed | 本地状态变更成功或后台事务已成功后发布事实 |
| sent | 当前发送端已写出响应或接受事件入队，无法据此判断客户端收到 |
| applied | 客户端已将对应事件纳入状态 |
| completed / failed / dropped | 本次调用完成、报错或未送达 |
| stream | 高频数据计数，保留最近一条的关联信息 |

审批请求成功与否取决于后台和适配器。单次提交期间及结果不明时，后续请求不能再次提交同一待办。提交后持久化 approval.resolved，再更新轻量状态和订阅者，不依赖响应和广播先后。外部工具执行结果由后续独立事件描述。断连或超时重新取得有效待办快照和缺失事件，不从已保存的审批记录推导执行权限。

### 7.2 增量读取

每个浏览器与守护进程各保留最近 1,000 条内存记录，重启后清空。after 为已读游标，limit 默认 200，最多 500。只取大于 after 的条目，下一次沿用返回的 cursor。hasMore 表示仍有后页。dropped 是累计淘汰和采集失败计数。高频聚合更新沿用 bucket 和累计 count，游标推进，展示按来源及 bucket 替换，不能按游标缺口推断业务丢失。runtime 仅提供 connections、sessions 和 subscriptions 计数。订阅按连接和会话去重，另计 PTY 挂接，兼容 all 计一个订阅。各客户端保留自己的视图、过滤和清空位置。

详见 [ADR-0011](../adr/ADR-0011-messages-and-diagnostics.md) 和 [接入指南](../guides/contributing/messages-and-diagnostics.md)。

## 任务管理（可选个人任务看板与漫游账本）

新建账本默认在可信工作台主机间完整复制，既有账本新增同步关系前须确认。参与状态见[节点协议](nodes.md)。沿用版本向量与 HLC 增量合并，本机回滚前像不复制。

v1 增量 RPC 使用原有鉴权、Unix Socket 和 WebSocket 通道，受本机 `task.manage` 业务插件开关控制（停用时返回 `UNAVAILABLE`）。任务采用全局唯一紧凑 `TaskUid`（兼容解析本机旧整数别名 `legacyLocalId` 与唯一短前缀）。完整字段及约束见 [TaskCommandSchema 和 TaskRecord](../../contracts/wire/internal/tasks.ts)。

- `task.list`：`{ compact?: boolean, selected?: string | number, boundOnly?: boolean, query?: string }` → 返回当前接入主机漫游账本中的 `TaskRecord[]`（含归档项；非受管调用传 `compact: true` 时保留 `description`、`acceptance`、`sessionIds`、`sessionRefs`、`sessionMirrors`、`runs`、`activeCycleRunId`、`activeLaunchId`、`missedScheduleAtMs`、`launchSafetyMode`、`nativeLaunchMode` 与 `schedule` 以支撑原地瞬开、历次运行历史与多会话状态聚合，仅对非 `selected` 项裁剪 `history: []`）。可选 query 按编号、标题、描述、验收条件、标签及历史备注做不区分大小写的子串匹配（1 至 512 字符）。受管会话跨树查询，保留任务历史，排除会话快照和实时预览。响应可附带调用方视角的 `sessionRelation`，取值为 `execution`（当前负责）、`subtree`（负责范围内的子项）、`linked`（仅关联）或 `inherited`（继承查阅，含当前项目委派）。该字段不写入账本，不参与鉴权。旧版已启动任务在[一次性升级修复](../design/features/task.md#显式启动派发与手动绑定的共存边界)时沿用 `launchSessionId`，不接受客户端声明执行关系。`boundOnly: true` 包括直接绑定及允许继承的父会话绑定，排除仅凭创建者身份可见的草稿。纯计算节点不被前端轮询 `task.list`。
- `task.change`：接收 `action`、任务引用 `id`（`create` 除外）、可选乐观锁 `version`、`fields`、`sessionId` / `sessionSnapshot`（`link` / `unlink`）、`note`、`at`、`minutes`、结构化 `recurrence` 与可选 `endRecurrence`（对循环任务彻底结束循环并置 `done`），返回变更后的 `TaskRecord`（`delete` 返回被删记录；旧协议字段 `keepCurrentInstance` / `sourceRuleId` / `executionGrant` 静默兼容解析，不再签发或派生子卡）。写入结果未知时先查询，禁止自动重发。
- 任务状态统一收敛为六态：`todo | in_progress | paused | pending_review | done | cancelled`，任务状态与会话运行状态独立；单向跨机活书签列表 `sessionIds: string[]`（保留手动参考会话与当前最新一期活跃会话，旧期次自动化会话归档入 `runs[]`，向后兼容首项 `sessionId`）仅保存在任务插件侧，核心会话与 Bot 零感知。
- `fields` 包含 `title`、`description`、`acceptance`、`priority`（`0`–`3`，默认 `2`）、`tags`、`parent`、`depends`、`planned`（`YYYY-MM-DD | null`）、`due`（Unix 毫秒 `| null`）、`source`、可选本机或跨主机指派 `assigneeBotId` 与可选初始关联会话 `sessionIds`。服务端合并校验父子关系与前置依赖 DAG 无环；双向禁止循环任务与普通任务建立 `parent` / `depends` 关系，开启循环时自动清空固定 `due`；已取消子任务不阻塞父任务。
- 状态与备注动作：
  - `create` / `edit`：新建或编辑内容。选择 Bot、计划日期或截止日期不派发；`edit` 仅在定时/周期配置实际变化时重算 `schedule.at`。`launchSafetyMode` / `nativeLaunchMode` 仅兼容旧记录，可在编辑时传空值清除。服务端拒绝为任务、循环规则或单次运行指定权限，默认继承目标 Bot 配置。
  - `link` / `unlink`：单向关联或解绑已有会话书签。任务中心新关联只选择本机或跨机 Bot 对话，历史项目和终端关联可查看或解绑；`link` 绝不向目标会话发送消息，`unlink` 仅移除书签引用、绝不关闭或删除原会话。
  - 暂停和取消分别写入独立可选标量 `pauseFence` 和 `cancelFence`，显式恢复或重新打开才释放对应限制。合并时取消优先，普通状态更新不能覆盖停止。每项在途执行用 `stopRequest` 记录请求 ID、停止范围根任务、执行主机及已知会话，纯计算委派另记原发起主机。执行端或原委派方核实停止后写入匹配的 `stopAck`。缺少匹配回执时详情投影 `stopPending`，旧端不回执时保持待确认。沿用已授权账本同步，不为停止扩大同步范围。
  - `manualHold` 标记人工中断。执行主机用 `wakeUncertain` 投影未核实的唤醒，按原会话和 `clientMessageId` 比对启动事件。用户核对后可提交带当前版本和 `verifyExecution: true` 的 `comment` 释放限制。此操作不重发原通知，也不能代替停止确认。工作台用 `executionOffline` 标明执行主机离线待核实。
  - 普通任务可由用户或范围内的负责人推进。`pauseTask` 将 `in_progress` 转为 `paused`，`resumeTask` 恢复进行中。暂停期间暂存未派发的 `pausedLaunchId`、`pausedDispatchAtMs`，停止调度。原 `pause` 和 `resume` 仍只改变排期。
  - `comment` 可附 `attention: request | blocked`，随历史备注同步，缺省静默。用户在主任务待验收时可通过带当前 `version` 的 `comment` 指定 `finalReview: delegate | revoke`，与 `attention` 互斥。返回的 `finalReviewDelegated` 仅为本机展示字段。授权不随账本复制，不能从历史文本恢复权限。
  - 任务变更与本机待发事件在同一 SQLite 事务提交。按负责会话合并事件，同一目标、来源和事件类型保留最新版本。账本变化、会话和队列事件及启动恢复触发核对。发送前再次检查当前任务、受托范围、上级状态和最近轮次，在实际发送前持久认领。缺失成功回执的认领保留待核实，不自动重发。通知携带事件类型、任务编号、版本和至多八个待核对的候选子项编号，详细交付从账本读取。依赖阻塞状态变化时才通知下游，负责 Bot 直接启动上级代办项或向自己报告阻塞时不回送唤醒。
  - `submitReview` 复用完成操作的依赖和有效子项检查。`submitReview` 将进行中的普通任务转为 `pending_review`，`returnReview` 退回进行中，`complete` 表示通过验收。暂停或待验收时，即使归档也继续阻塞下游。暂停任务需先恢复才能完成。
  - 漫游增量用可扩展标量键 `heldStatus` 表达两种新状态，新端按 `status` 的同一字段时钟合并。旧读者只认识上次的普通状态，继续写入可能覆盖暂停或待验收。因此[节点协商](nodes.md)缺少 `task-progression-v1` 时阻止账本交换及跨机任务操作。旧记录的 `review` 仍迁移为 `in_progress`。
  - `task.change` 的 `start` 可带 `inlineParent: true`，不能混用 `delivery`、`newSession` 或字段修改。成功后 `TaskRecord.inlineParent` 随可选标量同步，不生成启动号或写入 `launchSessionId`。缺省沿用原行为。旧端拒绝新参数时禁止降级重发。核心导出的 `effectiveTaskOwner(rows, task)` 按当前父链解析实际会话，缺失、冲突、循环或上级停止时返回 `undefined`。会话占用仍只按独立执行记录计算。
  - `start` / `take`：依赖满足的 `todo` 进入 `in_progress`。与定时、循环触发共用[启动规则](../design/features/task.md)。已指派且有关联的普通任务由客户端选择目标并走投递确认流程，裸 `start` 拒绝，`take` 只标记进度。新开执行目标离线时等待。`activeLaunchId` 标识本次启动意图，`activeCycleRunId` 标识当前执行期次。两者均不授予权限。跨机调用使用 `reservedSessionId` 去重，编号格式和结果核实见[节点协议](nodes.md#跨主机委派启动)。
  - 普通任务复用会话时，`start` 携带 `version`、`sessionId` 与 `delivery: { id, phase, handoffFrom? }`。发送前用 `reserve` 校验空闲和独占，移交时指定原会话。任务记录 `pendingDelivery: { id, sessionId }`，不提前推进状态。收到预留回执后才发送。相同投递号用最新版本 `confirm` 写入 `launchSessionId`，明确未送达用 `release` 释放。结果未知时保留预留，人工核实后再操作。显式新开使用 `start` 加 `version`、`newSession: true` 和可选 `fields.assigneeBotId`，产生独立启动号。旧端拒绝未知字段时禁止降级重发。
  - `backlog` / `reopen`：`backlog` 对普通任务退回 `todo` 并保留会话关联与恢复目标，对循环任务取消当期活跃运行回到等待下一期；普通已完成任务的 `reopen` 完整保留全部 `sessionIds`；循环任务刚完成本期后的 `reopen` 依据 `lastCompletedCycle` 快照无损还原刚完成的 `run`、Checklist 勾选、`planned` 与原 `schedule.at`；存在 `launchError` 时的 `reopen` 仅清除失败的自动派发会话并保留手动参考书签。
  - `complete` / `cancel`：普通任务直接标记 `done` 或 `cancelled`；循环任务默认 `complete` 完成当期（记 `run.status = 'done'`、`after_completion` 按完成时刻重算 `schedule.at` 并回到 `todo` 等待下期），传 `endRecurrence: true` 则清除 `schedule` 并永久置 `done`。
  - `comment`：追加个人备注到 `history`，不触发任何会话消息。
  - `archive` / `restore` / `delete`：控制归档可见性；`restore` 与 `resume` 自动将过期的循环 `schedule.at` 推进到下一未来周期；归档、恢复均级联处理后代。永久删除要求用户传入 `confirmDelete: true`，整棵子树均已归档，且没有子树外的任务通过 `parent` 或 `depends` 指向树内任一项。父子两项均已归档时可一起删除，若外部任务依赖子项则整次拒绝。见[任务服务](../../core/task/internal/service.ts)。
- 统一三档定时模型、原地反复触发与 `runs[]` OR-Set：
  - `schedule` / `unschedule` / `pause` / `resume` / `runNow` / `confirmMissedRun` 直接作用于任务本身（无定时 / 单次定时 `{ at }` / 循环定时 `{ at, recurrence }`，其中 `recurrence.mode: 'calendar'` 支持 `daily | weekdays | weekly | monthly | custom_minutes` 绑定 IANA `timeZone` 与 `timeOfDay`，`mode: 'after_completion'` 支持完成后隔 `afterDays` 天，兼容旧 `{ at, minutes }`）。
  - `schedule` 只传 `at` 时替换成单次计划，`edit` 只改 `at` 时保留已有循环。分钟间隔兼容已记录相同 `scheduledAtMs` 的旧 `slot-*`。`runNow` 在进行中、存在活跃期次或待补跑时拒绝执行。撤销完成恢复待确认时间和未派发的启动标识，已关联会话不重复启动。
  - 每次定时触发或 `runNow` 原地重置 Checklist（`- [ ]`），并以 `runId`（日历槽 `slot-<YYYY-MM-DDTHH-mm>`、分钟间隔 `interval-<计划时间毫秒>`、完成后间隔 `after-<at>`、单次 `oneshot-<at>`、手动运行或循环重派 `manual-<36进制时间戳>-<36进制序号>`）写入 SQLite `task_set_elements`（`set_name = 'runs'`），合并时按期次去重。确认补跑优先复用原期次，缺失时用 `missed-<计划时间>`。按计划触发的同一期可合并，独立手动操作不保证合并。调度器按 Bot 归属主机单点评估（对等账本主机跳过非本机 Bot 定时任务），遵循[循环任务错过策略](../design/features/task.md)，只评估最近一期。超过 7 天时仅无 Bot 且采用 `catch_up_once` 的循环任务可补一期。其余情况按 `missedPolicy`（`catch_up_once | remind_only | skip`）及单次 Bot `> 15m` 规则决定自动拉起或写入 `missedScheduleAtMs` 等待 `confirmMissedRun`。日历循环 Bot 会话正常跑完回到 `idle` 后自动收尾该期 `run` 为 `done` 并休眠标记 `launch.automated = true`。
- 本机合并审计与无痕物理剥离回滚：
  - `task.syncLog`：读取当前设备私有的远端合并批次记录 `batches`（含离线依赖成环自动破环记录 `cycleFixes`）、节点同步开关水位 `peers` 与异常时钟漂移告警 `clockDrifts`。
  - `task.unmergePreview` / `task.unmerge`：按 `batchId` 或 `fromNodeId` 预览并执行「先自动关闭与目标节点的 `syncTasks` 共享 + 本机 `Before-Image` 逆向还原与物理抹除（Purge 零墓碑残留，绝不向对端广播删除指令）」，可选 `keepDirty` 保留本机后续手改条目、`stopSessions` 停止受影响本机会话。
- 受管调用由服务端核实会话身份。直接绑定匹配 `launchSessionId`、`sessionIds` 或旧 `sessionId` 的本机或本机限定 ID。项目子会话可继承父会话绑定用于定位。写入前在全账本依次解析精确 ID、旧整数别名、唯一前缀，再核对[负责范围](../security/permission-matrix.md#受管任务范围)。备注与交付在原任务 history 保存时间、动作、正文和 `session:<sessionId>`。需要本人确认的变更走[任务变更申请](#任务变更申请)。

### Worker 结果通知

负责人中断时 `worker_silenced` 保存仍在执行的派发编号（`dispatch_id` 为非空文本主键，无默认值，随原派发级联删除），迟到的完成事件仍可读取，不能自动发送。

结构化 `agent.create` 带 `createdBySessionId` 和初始指令，或 `agent.sendTurn` 带原会话 `fromBotSession` 时，后台登记本轮结果。`agent.waitTurn` 和 `agent.readSummary` 可带 `fromBotSession`，成功后按返回的 `lastSeq` 确认原会话已读到的位置。超时和其他会话读取不消费结果。

通知触发的 `turn.started` 带可选 `workerNotice`，包含 `worker`、`title`、`seq` 和 `outcome`（`completed`、`failed`、`waiting_input`）。前端将其呈现为系统消息，内部提示不写入 `userPrompt`，也不具备用户决定或工具审批效力。

`worker_dispatch_notifications`（以及兼容旧监视记录的 `worker_notifications`）保存待投递通知与重试状态。父会话忙碌或等待工具授权时暂缓；父会话显式中断时丢弃旧通知。发送前先认领，明确被拒时退避重试，发送结果不明时不自动重放。

### 运行默认值的兼容扩展

普通 `settings.read {}` 不启动 AGY 网络查询。执行主机声明 Antigravity 的 `modelOptions.input` 为 `catalog`、`onDemand: true` 且目录为空时，可按需发送 `settings.read { discoverModels: "antigravity" }`。响应结构不变。旧主机声明 `text` 或缺失此项时不发送扩展参数。空目录不代表引擎拒绝所有模型，用户可重试或使用引擎默认。适配器将 CLI 模型变体转换为 ACP 的 `model` 与 `thought_level`，启动后以实际握手结果校验。

会话创建时保存解析后的启动选择。底栏通过 `agent.setConfig` 更新该会话，运行时由 `agent.subscribe` 与 `config.updated` 同步。认证暂不可用返回 `UNAVAILABLE`，恢复时保留原外部会话关联。


`settings.read` 返回运行配置 `rows`、`codex` 与可选的 `modelOptions` 数组。`agent` 行按 `agentKind` 保存基础参数，`bot` 按 `botId` 保存覆盖项，`workspace` 按执行主机本地的 `workspaceId` 保存 `{ agent, model?, effort?, speed?, safetyMode?, nativeLaunchMode?, codexNetwork? }`，传空对象清除项目配置。跨机工作台在本地为项目和 Bot ID 添加主机前缀，发送时移除。旧 `global` 行仅兼容读写，不参与选择。旧主机可能不支持保存项目配置，启动请求仍携带 `agentKind`。每项 `modelOptions` 包含 `kind`、`input`（`text` 或 `catalog`）、可选引擎级 `effortLevels` 与 `models`（每项含 `name` 和 `levels`）。目录模式校验所选或继承模型的推理强度（未固定具体模型时允许插件支持的档位并集），声明了 `effortLevels` 的文本模式引擎（如 `claude`）无论是否填写模型均可配置推理强度。`settings.save` 接受 `scope: 'global' | 'agent' | 'bot' | 'workspace'`（本机桌面、已配对手机与已配对的跨机工作台均可修改，仅受管 Agent 子进程禁止调用；修改 Bot 的 `agent` 时服务端同步更新 `bots.agent_kind`），版本 CAS 检查不变；默认配置仅作新建会话初始带出值，不锁定已有会话底栏切换。`agent.catalog` 可返回 `modelInput`、`effortLevels` 和 `descriptionZh`。详见 [ADR-0014](../adr/ADR-0014-settings-center.md) 与[插件与模块边界规范](../architecture/plugin-boundaries.md)。

## daemon.plugins

远程工作台调用 `daemon.plugins` 前须协商 `workbench-management-v1`。跨机中转逐段检查协议能力交集，缺少能力时仅拒绝相应操作。协议能力不代表授权，目标主机仍校验实时配对信任状态。现有 CLI 与本机后台使用同包入口。

根据 [ADR-0020](../adr/ADR-0020-two-package-protocol-compatibility.md) 与 [ADR-0023](../adr/ADR-0023-agent-plugin-packaging-and-hot-update.md)，早期 `plugins-v1` 前后端动态 `<script>` 热补丁与 `/api/plugins` HTTP 脚本路由已退役（请求 `/api/plugins*` 固定返回 `404`）；`daemon.plugins` 完整保留 V1 RPC 协议兼容外壳，专门用于本机或全信任工作台查询与切换内置业务模块（`task`、`bot`）的主机级启停状态（持久化于 `config/business-v1.json`），所有入口严格拒绝受管 Agent 子进程：

- `status` 仅在显式传入 `businessVersion: 1` 时，为 `task`、`bot` 增加可选 `business`（`{ version: 1, generation, enabled, execution }`），各内置槽位 `revision` 固定为 `"builtin"`。旧宿主缺 `business` 字段表示未知，离线不视作停用。本人经可信工作台「设置 → 通用 → 功能模块」或 RPC 可写 `setEnabled`，要求 `businessVersion: 1`、`id`（`task` \| `bot`）、`enabled` 及当前 `revision`、`generation`（CAS 冲突不自动重试）。详见[业务插件控制协议](business-plugin-control.md)。
- `install`、`restart`、`rollback`、`uninstall`、`assets` 等旧动态热补丁子动作仅保留 V1 协议错误码兼容，不再加载外部前端 JS/CSS；Agent 适配器的 `.harbor-agent` 单文件打包与免重启在线/本地热更统一通过 `agent.plugins` RPC 与 `harbor agent` CLI 提供，详见[动态 Agent 插件系统规范](../guides/contributing/agent-plugin-system.md)。

## 聊天附件

客户端先检查握手结果 `chatAttachments === true`，再按 `session.get`、`session.list` 或会话更新中的
`attachmentCapabilities.images` 和 `.files` 分别启用选择器。缺字段时关闭对应入口。
结构化 Codex、Claude 默认支持两类附件。Codex 自定义启动参数时关闭图片入口。Antigravity 和通用 ACP 通过 `agent.detected.attachmentCapabilities` 上报握手结果，文件始终可用。握手前 Antigravity 允许暂存图片，通用 ACP 默认关闭图片入口。实际向引擎发送图片仅在 `agentCapabilities.promptCapabilities.image === true` 时可用。PTY 均关闭。

- 本机 HTTP 使用 `Authorization: Bearer <token>`（工作台代理层使用会话令牌 `Bearer <session>`），POST 须带匹配的 Origin，GET 沿用同源规则；远程/局域网浏览通道经 E2EE v2 会话鉴权并校验配对状态与会话归属，不使用旧设备 Cookie。
- `POST /api/sessions/:sessionId/attachments` 每次传一个二进制请求体，文件名用 `encodeURIComponent(name)` 放入 `X-Attachment-Name`。仅接受活跃管理状态的会话。成功返回 201 和 `ChatAttachmentMeta`，字段为 `id, name, mimeType, size, kind`，大小单位为字节。超限返回 413。
- `GET /api/sessions/:sessionId/attachments/:id` 返回原始字节。PNG、JPEG、WebP 按文件头确定类型，每张最多 4 MiB。普通文件限白名单内 UTF-8 文本或 PDF，每个最多 10 MiB，一律下载。具体白名单和上限见 contracts 的 `CHAT_IMAGE_TYPES`、`CHAT_FILE_EXTENSIONS`、`CHAT_ATTACHMENT_LIMITS`。
- 调用 `agent.sendTurn` 时只传当前会话的附件 ID，最多 8 个且合计不超过 20 MiB。仅附件消息传 `content: ""`。待决回复须含非空白文字。中断不能带附件，空文本加 `interrupt: true` 表示停止当前轮。
- 适配器在 `sendTurn(content, options)` 中收到 `options.attachments`，包含仅供本机使用的 `path`。启动参数 `attachmentDir` 仅指向当前会话的 `chat-inputs` 副本目录。上传原件保存在独立的 `chat-attachments` 目录，提交消息时校验后生成权限为 0400 的副本。Codex 用 `-i` 传图片，无需为此授予目录写权限。文件权限不能隔离以同一用户运行的进程。
- 256 KiB 以内的文本直接嵌入提示，较大的文本和 PDF 需要 Agent 自行读取文件。适配器在对应的 `turn.started.attachments` 中回传公开元数据，历史不存路径或文件内容。同一会话发送尚未返回时，新的发送会收到 `CONFLICT`，停止请求仍可用。
- 外置进程宿主按帧上限分段写入管道，同一条消息的各段连续入队。适配器已发布开始事件后若输入写入失败，发布失败的结束事件并恢复空闲状态。
- 发送成功后标记引用。失败可以重试。启动时和每小时清理上传超过 24 小时且未引用的文件。休眠与归档保留已引用附件，永久删除会话时一并清除。

### 附件存储兼容性

daemon 首次打开已有数据库时新增 `chat_attachments` 表及 `sessions.attachment_flags` 列。该列允许 NULL，无默认值，旧会话缺少能力记录时使用适配器默认值，随后按能力协商结果更新。历史消息无需回填。升级已有实例前应确认数据库变更并备份。

## 工作台的本机连接

`harbor start` 和 `pnpm start` 代管本机认证。工作台在 HELLO 校验本次启动授权，失效时用 WebSocket 关闭码 4001 触发浏览器自动续期，网络故障自动重连。CLI 在端口已占用时通过 `POST /api/open` 发送随机数并验证响应，只接受已验证的同一实例。此入口拒绝携带 Origin 的浏览器请求，响应不包含可直接使用的凭据。详见[本机工作台启动与认证](../architecture/runtime-layout.md#本机工作台启动与认证)。

工作台仅转发经过临时凭据校验的会话附件 GET 和 POST。转发目标由本机控制连接决定，客户端只提供文件名、内容类型及请求体。LAN 设备仍使用独立的配对授权。

`/api/local-browser` 仅由回环工作台提供。请求须携带工作台页面的 `X-Harbor-Scope`，POST 还须匹配 Origin。首次申请由用户点击发起，POST 携带六位数字 `X-Harbor-Confirm`，系统批准后返回临时会话及该浏览器的独立密钥。数字仅用于人眼核对，不能代替系统批准。并发确认返回 409，拒绝或超时返回 403。

再次访问时，浏览器 GET 读取本次工作台进程的随机挑战，使用浏览器密钥计算 HMAC-SHA256。POST 的 `X-Harbor-Proof` 包含浏览器 ID 和签名，用点分隔。成功仅返回临时会话，校验失败返回 401，不自动弹窗。浏览器长期密钥不进入 WebSocket、图片链接或插件请求。

### Worker 与一跳 Bot 委派记录

[Worker 处理器](../../server/rpc-dispatcher/internal/handlers-worker.ts) 区分会话 `sessionId` 与单次派发 `dispatchId`。受管来源优先使用经核实的父会话，不能用请求参数改投其他父会话。

| 调用 | 参数与结果 |
| --- | --- |
| `worker.list` | 可按 `parentSessionId`、`workspaceId`、`botId` 筛选，返回 `{ session, latest }[]`。指定工作区时不合入跨机投影 |
| `worker.get`、`worker.dispatches` | 传 `sessionId`，分别返回 `{ session, latest }` 和该会话的派发记录列表 |
| `worker.stop` | 传 `sessionId` 中断单个子会话，保留历史。显式传 `all:true` 并指定或由来源确定父会话时，对其全部未结子派发请求中断并撤下待发通知。确认后返回 `{parentSessionId, stoppedCount, dispatchIds}`。远端未确认时返回 `OUTCOME_UNKNOWN`，相关派发以 `uncertain` 保留，允许核实和重试。缺少目标或同时指定单个和全部时拒绝执行 |
| `worker.read`、`worker.wait` | 传 `dispatchId`，返回 `{ dispatch, summary? }`。可附带 `sessionId` 校验归属。来源会话读取或本地前端显式 `acknowledge: true` 时可能消费对应回报 |

**批量等待**。`worker.wait` 接受整数 `timeoutMs`（1–180000，默认 180000）。本机等待空闲，跨机可在结束、`uncertain`、`waiting_input` 或 `waiting_approval` 时返回。超时后用原派发编号查询，避免重复启动。

- `dispatchIds` 数组或逗号分隔的 `dispatchId` 会去重。`all:true` 使用[父会话未消费集合](../../core/worker/internal/service.ts)，含未结束派发和已结束但通知仍为 `pending`、`sending`、`unknown` 的派发。
- 各项并行等待，共用截止时间。无目标返回 `{items: [], allSettled: true}`。等待出错时整个 RPC 返回首个错误。成功时 `items` 的每一项采用单条结果结构。
- `allSettled:true` 表示本次等待已返回。即使只有一条 `status: "waiting_approval", finishedAtMs: null` 也可能为真。判断任务是否完成和成功要逐项检查 `dispatch.finishedAtMs` 与 `dispatch.status`。

**读取派发结果**。`worker.read` 聚合本次派发的多轮回复，附 `failureReason`。摘要及分页中的 `totalChars`、`offset`、`limit`、`nextOffset` 均按 UTF-16 码元计，默认限额 32,768，上限 131,072。无 `offset` 时最小限额 256，超长时保留头尾并提示中间段位置。顺序读取从 `offset:0` 开始，`limit` 最小为 1，后续使用返回的 `nextOffset`，直到它为 `null`。

分页不会切开代理对。若起点落在低代理项上，从下一码元开始。若页首字符需要两个码元而 `limit:1`，本页仍返回完整字符。例如 `😀A` 第一页返回 `😀` 和 `nextOffset:2`，第二页返回 `A` 和 `nextOffset:null`。详见[共享分页实现](../../core/agent-supervisor/internal/history.ts)。

只有本机非 Bot 专属工作区的 `worker.read` 才尝试返回 `changedFiles`。[采集器](../../server/rpc-dispatcher/internal/handlers-worker.ts)在读取时执行 `git status --porcelain -uall --ignore-submodules=none`，最多列 100 个去重路径。达到上限时可能还有其他路径。空数组表示本次没有检测到路径，采集失败、超时（1.5 秒）、超出 256 KiB 缓冲或不适用时省略。它可能包含其他人的编辑，也可能漏掉已经提交的工作，不能用于判定派发归属或直接选取提交文件。

带明确来源的结构化子会话（同主机项目 Worker 或 1 跳被委派子 Bot 会话）在 `worker.start` / `agent.create` 有初始工作或原父 Bot 会话通过本地 CLI 指定 `fromBotSession` 追加工作时，服务端先持久化 `WorkerDispatch`，再调用适配器或远端节点。可传 `requestId`（同一父会话内唯一，重试必须复用），响应附带 `dispatchId`。每个子会话最多一个未结束的派发，`previousDispatchId` 关联上一轮。

- **同机项目自治与一跳 Bot 委派**：
  - `worker.bots` 返回当前会话是否允许发起 Bot 委派（`canDelegate`）以及本机与在线已授权配对主机上的可用 Bot 列表。
  - `worker.start` 指定 `workspaceId` 时仅限在当前主机启动项目 Worker（拒绝跨主机项目 ID），对项目 Worker 做到 100% 零提示词/零记忆注入；指定 `targetBotId`（及可选 `targetHost`）时向同机或在线配对主机上的目标 Bot 发起 1 跳委派，目标子 Bot 会话记录 `delegatedFrom` 来源（`hostId` / `hostName` / `botId` / `botName` / `sessionId`）。
  - **一跳防环护栏**：已处于被委派状态的子 Bot 会话（携带 `delegatedFrom` / `createdByBotId`）只能在其本机启动项目 Worker，服务端与 CLI 均拒绝其再向第三个 Bot 二次转包委派。
  - 跨主机 `worker.start` 先按父会话和 `requestId` 预留派发与会话编号，再发送 `delegate.start`。重复请求返回同一派发。等待输入与最终结果使用不同的通知序号。
  - 跨机续派复用已有子会话，先检查派发容量，再查询目标会话当前游标，持久化本轮独立派发，再发送 `delegate.send`。重试要沿用原父会话和同一 `requestId`，更换 RPC 编号不产生新派发。若回执丢失，核实本轮的执行进展，禁止把子会话上一轮的完成结果当作本轮回报。
  - 本轮以 `beforeSeq` 为起点。`delegate.send` 回执可将起点向前推进，不能使其回退。远端未返回 `endSeq` 时，不用本地通知序号推算结束位置。核实时保留待审批、待输入或失败状态，不能一律标为运行中。
  - **跨机断线重连核实**：跨主机 Bot 委派经 [Hub 节点通道](nodes.md)的 `op: 'delegate'`（`start` / `send` / `stop` / `status`）执行；远端断线期间父侧将未完结派发标为 `uncertain`（`远端离线待核实`），恢复连接后先查询 `status` 同步最新状态与摘要（`resultSummary`），绝不盲目重复重发。若续派仍为 `uncertain` 且远端只返回 `running`，按 `dispatchId` 独立延长核实间隔，从 1.5 秒起逐次翻倍，最长 30 秒。
- **人工直接介入边界**：
  - 当子会话仍有未结项的在途派发（如 `waiting_approval` / `waiting_input` / `running`）时，人工在工作台代批权限或发消息解卡，会继续绑定当前在途 `WorkerDispatch`，该轮结束后仍照常通过 outbox 向父 Bot 会话回报结果；
  - 当子会话无在途派发（空闲态）时，人工在界面直接向子会话发消息作为 1v1 原生对话处理，**不创建新 `WorkerDispatch`，也不入队通知或唤醒父 Bot 会话**。

`pending → running → completed / failed / interrupted`，执行中可处于 `waiting_input` 或 `waiting_approval`（若被委派子 Bot 自身仍有未完结的本机项目 Worker，父派发保持 `running` 直至子 Bot 汇总完结）。CLI 支持 `harbor worker bots|start|send|list|get|stop|dispatches|read|wait`。未结束派发占用并发名额（每会话 3，每 Bot 5，全局 10）；父会话和子会话存在未结束派发或未消费通知时拒绝归档。

`worker.setKeepAlive` 接收 `sessionId`、`keepAlive`；`worker.resolve` 允许授权工作台显式确认空闲会话的 `uncertain` 派发已终止。

### Agent 回调、配额与记忆演进

| 调用 | 输入与返回 | [访问策略](../../contracts/wire/internal/policies.ts) |
| --- | --- | --- |
| `agent.hook` | `{ sessionId, agentKind, hookName, payload? }` 交给监督器处理，缺少前三项任一项返回 `INVALID_ARGUMENT` | 仅本机 |
| `agent.usage` | 需协商 `agent-usage-v1`。只读请求 `{startDay, days, dayStartsMs?, agentKind?}`，纪元日为日期编号，含首日，最多 366 天。默认 UTC；指定时区时传入查看端逐日本地零点的毫秒时间戳，含末日次日零点，共 days + 1 个有序边界，左闭右开。返回 `{sessions, rows, backfilling, deferredSessions}`。每行按日及 Agent 聚合 `day, agentKind, turns, input, output, cache, unknown`，未报告的用量为 null。主机按创建日期计会话，指定 Agent 时按回合结束日期计活跃会话。 | 个人工作台 |
| `agent.quota` | `{ agentKind?, refresh? }` → `{ quotas }`，未提供查询能力时为空数组。增量更新见[事件说明](agent-event-schema.md) | 个人工作台 |
| `evolution.status` | `{ bot }` → Bot 演进状态快照 | 个人工作台 |
| `evolution.dismiss` | `{ bot, text, signature? }` → 忽略候选后的状态快照 | 个人工作台 |
| `evolution.run` | `{ bot, resume?, force? }` → 本次执行结果，两个布尔开关默认关闭 | 个人工作台 |

演进服务缺席时返回 `UNAVAILABLE`。参数与错误处理见[分发器](../../server/rpc-dispatcher/internal/dispatcher.ts)，候选与长期记忆的关系见[操作指南](../guides/usage/bot-memory.md)。

### 在线适配器确认

工作台调用 `agent.plugins` 的 `installOnline` 时携带 `expectedPackage: {version, sha256, downloadUrl}`。执行主机重新读取已验证的索引，版本、摘要或来源变化时返回 `CONFLICT` 并要求重新确认。旧调用方省略该可选字段时沿用既有安装流程。下载后校验大小、SHA-256 和包内 ID、版本，不验签。可信管理端的响应可含 `transfers`，每项包含插件 `id`（空字符串表示查找索引）、`phase`（checking、retrying、downloading、verifying、installing、done 或 failed）、可选字节数 `received` / `total` 和失败原因 `error`。目标守护进程保存运行中任务，终态保留 60 秒。仅在响应包含该字段且有任务运行时，工作台可用 `list` 加 `progressOnly: true` 获取缓存目录和实时进度。

### 工作台 CLI 安装

`agent.plugins` 新增可选动作 `installCli`，仅接受 `pluginId` 为 `codex` 或 `claude` 且 `confirmCli: true`。沿用个人工作台插件管理权限，拒绝受管 Agent、hook 和不可信连接。目标主机通过 npm 官方源安装固定包，禁止传入命令、目录或自定义源。返回重新探测的插件快照。旧节点不支持该动作时保留手动安装和重新检测入口。

### Bot 专题记忆管理（`memory.manage`）

当前文件的修复使用以下可选动作，沿用个人记忆权限，受管 Agent 不可调用。未支持这些动作的旧节点仍可正常读写文件。

- `review` 传入文件名和当前 `version`，返回 `suggestions`。每项包含标识、行号、类型、原文和可选的依据与建议文本。缺少建议文本的项目仅供核对。
- `repair` 传入同一版本和选中的 `fixes` 标识列表。服务端重新计算建议，发现变化则拒绝写入。只读取已注册项目根目录的常规 `AGENTS.md` 文件来核对规则。
- `restore` 传入当前版本，读取与文件名和该版本匹配的备份。修复和恢复均在写入前备份原文。响应中 `canRestore` 表示是否有对应备份。备份不在专题笔记列表或提示词中出现。

平台仅受管 **Bot 记忆**（项目规范与本地记忆完全归代码仓文件与原生 Agent 原厂机制管理，不提供项目级 `memory.manage` 或 `harbor memory` CLI）。桌面端与所有已配对授权的手机浏览器均可在设置中心「Bot 专题笔记」通过 `memory.manage` 传入必填 `bot` 标识及 `action`（`read`、`save`、`delete`、`search`）：`name` 默认 `MEMORY.md`，专题笔记限定为 `memory/` 目录下的单层 `.md` 文件名；`save` 与 `delete` 校验当前正文的 SHA-256 `version`，`MEMORY.md` 不可删除，更新后自动触发该 Bot 规则文件索引同步。

### 跨主机资源读取

- 浏览器通过 `resource.read` 从原主机读取会话关联资源。远程请求沿已配对的工作台通道发送。传入 `sessionId`、`turnId`、`path` 与字节 `offset`，报告内的引用另传 `parent`，可选传入 `metaOnly: true` 仅校验并返回元信息（`data` 为空串，零正文读取），Markdown 内联图片自动加载另传 `autoInline: true`。返回 `name`、`mime`（含 `application/pdf` 与 `audio/*`）、`kind`（`image | video | audio | pdf | text | binary`）、`size`、`revision` 和 Base64 `data`。文件按 192 KiB 分片，后续请求必须带首片 `revision`。总大小上限为 128 MiB。
- 旧 Markdown 图片地址 `/api/local-image?path=…` 在带有来源读取器时还原为本机图片路径，沿用引用、目录和敏感文件检查，不向代理请求 HTTP 图片。仅接受单一明确的绝对图片路径。图片和 Markdown 的首次读取可能生成新快照，首块版本与探测结果不同且文件信息一致时，客户端再次向主机核对快照版本。已接收正文后禁止切换版本。
- 服务端从该轮存档的助手回复、用户提问及文件类工具调用参数核实引用（自动剥离尾部行号定位后缀），按[资源访问边界](../security/permission-matrix.md)检查原文件：零点击自动快照与 `autoInline: true` 仅放行固有安全根（已登记工作区、常规活跃会话工作目录、当前引用会话自己的临时目录、Bot 主目录、工作树与聊天输入/附件/会话资产目录、Antigravity 会话输出目录及系统临时目录），工作区外路径返回 `OUTSIDE_WORKSPACE`；用户主动点击打开灯箱（不带 `autoInline`）时在通过引用锚点、类型白名单、敏感路径硬黑名单（含 `~/.harbor` / `HARBOR_HOME` 内部敏感文件与系统钥匙串目录）、禁软链接和单硬链接（`nlink === 1`）校验后直接读取，不拷贝会话快照。`resource.read` 要求 WebSocket 上的 `frontend` 或 `remote` 客户端。相对路径不得越出所属会话目录或父文档所在目录。
- 新回复结束时仅对固有安全根内最多 24 个图片和 Markdown 引用保存会话快照副本，每个副本上限 16 MiB。副本按会话和轮次隔离，随会话删除而清除。没有副本的源码、下载文件和工作区外文件按主动访问时的原件读取。
- 用户点击本地 HTTP 预览链接后，原主机读取指定页面和有限数量的同源静态依赖。禁止自动重定向和转发凭据，不增开监听端口。客户端在隔离的 iframe 中展示，禁用表单提交、外部接口和实时连接。该预览不保证依赖后端或开发服务器热更新的页面完整运行。

### 会话消息队列

工作台通过 WebSocket 调用 `agent.queue`，按 `sessionId` 路由到所属节点；服务端及跨主机工作台桥接在队列每次变更时实时推送 `ServerEvent`（`kind: 'queue'`，`payload: { type: 'queue.updated', sessionId, queue }`）。动作 `list` 返回 `version`、当前轮次起始序号 `turn`、`items`（每项含 `id`、`content`、`attachments` 及可选幂等键 `clientMessageId`，单条上限 512 KiB、单会话总计上限 2 MiB），以及可选的 `paused` 和 `sending`。修改既有条目或调整状态须携带读到的版本，冲突后重新读取；新消息追加（`add`）支持在队首唤醒/投递期间并发入队并按 `clientMessageId` 幂等去重。

- `add` 追加正文、本会话附件引用与可选 `clientMessageId`。`edit`、`delete`、`move` 用消息 `id` 定位，移动目标 `to` 从零开始。
- `insert` 携带 `turn`，将新消息或指定队列项移至队首并请求中断。确认当前轮次结束后再发送，入队成功只表示消息已保存。
- `pause` 暂停后续发送，`resume` 恢复队列发送（对崩溃遗留未闭合轮次记录 `acceptedUnknownSeq` 放行消费，不抑制后续新失败轮次的自动暂停）。投递失败时保留队首消息并置 `paused: 'failed'`，绝不静默丢弃。

## Agent 运行配置

结构化会话的 RPC 视图提供可选的 `runConfig`。读取历史记录时从 `launch` 解析，无需重写会话或原厂线程。旧客户端仍可读取原字段。新客户端调用 `agent.setConfig` 时可在原有 `configId`、`value` 之外发送 `selection`。服务端核对选项与当前会话引擎，一旦不匹配就拒绝更新。

| 字段 | 通用值 | 跨适配器的扩展值回退 |
| --- | --- | --- |
| permission | plan、default、accept-edits、auto、bypass | plan，目标不能保证时停止切换 |
| model | default | 目标模型默认值 |
| effort | low、medium、high、xhigh、max | low |
| speed | standard、fast | standard |

扩展值格式为 `{ "type": "custom", "adapter": "codex", "value": "ultra" }`。同一适配器可保留扩展值，模型切换后仍需检查目录。强度与速度的 null 表示跟随 CLI。适配器可在模型上声明 speeds 或在引擎级声明 speedLevels。未声明时隐藏速度控件。原有字符串字段保留为兼容表示。旧客户端省略速度不会强制开启加速。


## 项目子会话与按需通信

`harbor session child` 和 `harbor session dispatch` 复用现有 `worker.*` RPC、派发 ID 与结果通知。旧 CLI 和持久化记录继续可用。项目的 `workspaceId` 表示归属，项目会话的 `createdBySessionId` 记录创建它的 Bot 会话。目标 Bot 上的 `delegatedFrom` 和历史创建字段用于路由回报，不能据此控制对方会话。

- `relation=child` 在本机按当前父会话筛选项目会话，不触发远程查询。停止时指定单个子会话 ID。
- `relation=dispatch` 用于向既有 Bot 通信会话续发消息。接收方保留自己的配置。首次通信沿用 `worker.start` 的 `targetBotId` 和一跳限制。
- 不带 `relation` 保留旧行为。跨版本操作以服务端支持的范围为准。模板要求用户明确提出跨 Bot 通信，服务端独立校验来源和会话关系。

### 任务变更申请

`task.approval` 为可选的业务请求。旧服务拒绝时不得回退为直接写入。受管 Unix 会话以 `request` 提交 UUID 和完整 TaskCommand，使用 `get` 查询原申请。工作台用 `list` 按会话读取，`decide` 提交申请 ID 与 allow 或 deny。允许时可以通过 changes 调整原有的 title、description、acceptance、timeOfDay，禁止增加字段或替换目标。回执返回最终确认的命令。受管身份不可代批。重复决定返回已有回执。

服务端保存本机申请，在申请与生效时核对发起会话、最新负责范围、版本、有效期和动作策略。pending 状态在 15 分钟内可转为 applied、denied 或 failed，超时转为 expired。任务与 applied 回执在同一 SQLite 事务内提交，回执记录任务 ID、版本和适用时的下次时间。回执在有效期结束一天后清理，不参与跨主机任务账本复制。

### 结构化提问与回答

助手的 `message.delta` 可附带 `card`，包括 `requestId`、`delivery`（`sync` 或 `async`）与有序的 `questions`。原有 `delta` 保留文本。已流式发送正文时，空增量按消息 ID 补充卡片。异步回答确认后，同 ID 空增量以 `answered` 保存回答。同步回答沿用下一条 `turn.started` 的用户消息。

`agent.sendTurn` 可附带 `questionReply`，包括当前 `turnId`、`requestId`、`delivery` 和按题目顺序排列的二维字符串数组 `answers`。不与附件、排队或中断合用。同步回答交由等待中的原生请求处理。异步回答通过活动轮次的操作权限检查后使用 Codex `turn/steer`，携带 `expectedTurnId`，不启动新轮次。失效请求返回冲突。
