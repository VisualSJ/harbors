# 双平面通信协议规范 (Wire Protocol v1)

本文定义 `cli` / `frontend` 客户端与后台守护服务 `server` 之间的统一通信协议，对应源码契约目录 `contracts/wire/`。

---

## 1. 传输通道与鉴权

| 通道 | 适用客户端 | 端点与权限 | 鉴权方式 |
| :--- | :--- | :--- | :--- |
| **Local Unix Socket / Named Pipe** | `harbor` CLI、本地脚本 | `~/.harbor/run/daemon.sock` (`0o600`, 父目录 `0o700`) / Windows Owner-SID Named Pipe | 连接建立后首帧发送 `hello` + 常量时间校验 `daemon.token` |
| **主 WebSocket 通道** | 独立前端 / Electron / 远程工作台 | `ws://<host>:<port>/ws` 或经 TLS 终止后的 `wss://.../ws`（默认绑定 `127.0.0.1`） | 校验 `Host` 与 `Origin` 白名单（无 `Origin` 与回环默认允许；远程/桌面 Origin 需配置在 `allowedOrigins` 中），`hello` 握手帧携带 `token` |
| **局域网 WSS** | 已授权浏览器 | `wss://<所选私有 IPv4>:4310/ws`（显式启用） | 同源升级验证设备 Cookie，随后使用下文的局域网 `hello` |

### 1.1 能力协商 (`hello` 握手)
客户端在连接建立后必须先完成 `hello` 握手，协商协议版本与可选能力集合，确保前后端平滑升级：
```json
{
  "op": "hello",
  "protocolVersion": 1,
  "token": "<64-hex-bearer-token>",
  "clientKind": "frontend",
  "capabilities": ["binary-frames", "agent-events-v1", "staged-reply"]
}
```

---

## 2. 双平面帧格式设计

为避免终端高吞吐原始输出（如构建刷屏）阻塞 JSON-RPC 控制指令，协议采用**统一封装头 + 双平面负载**：

```text
[u32 BE payload_len][u8 kind][payload]
```
- 单帧最大负载上限：**16 MiB**。WebSocket 与 Unix 通道对超长响应返回带原请求 ID 的 `BACKPRESSURE` 错误。

| `kind` | 名称 | 方向 | 负载说明 |
| :--- | :--- | :--- | :--- |
| `0x01` | `CTRL_RPC_REQ` | Client → Server | UTF-8 JSON-RPC 2.0 请求帧 `{ id, method, params }` |
| `0x02` | `CTRL_RPC_RES` | Server → Client | UTF-8 JSON-RPC 2.0 响应帧 `{ id, result | error }` |
| `0x03` | `CTRL_EVENT` | Server → Client | UTF-8 JSON 服务端主动推送事件（`AgentEvent`, `WorkspaceEvent`, `SessionEvent`, `BotEvent`、本机 `lan.changed`、定向 `terminal.control`） |
| `0x11` | `PTY_WRITE` | Client → Server | `[u16 BE sid_len][sid_utf8][raw_bytes]`（终端按键输入） |
| `0x12` | `PTY_FENCED_WRITE` | Client → Server | `[u16 BE sid_len][sid_utf8][i32 BE expected_fg_pgid][raw_bytes]`（**前台进程组围栏写入**） |
| `0x13` | `PTY_FLOW` | Client → Server | `[u16 BE sid_len][sid_utf8][u8 action: 0=pause, 1=resume]`（背压流控，服务端自带 5s 超时防死锁） |
| `0x81` | `PTY_DATA` | Server → Client | `[u16 BE sid_len][sid_utf8][u64 BE seq][i32 BE fg_pgid][raw_bytes]`（带递增序号与前台 pgid 的终端字节流） |

---

## 3. 核心控制面 RPC 方法清单（v1）

### 3.1 守护进程与健康检查
- `daemon.status`：返回 `pid`, `bootId`, `protocolVersion`, `uptimeMs`, `activeSessions`。
- `daemon.shutdown`：触发优雅停机（落盘状态并按策略清理/保留会话）。

### 3.2 Workspace / Worktree 管理
- `workspace.list`：列出已纳管仓库与所有 Worktree。
- `workspace.create`：`{ repoPath, name, baseRef?, runSetupHook? }` → 创建隔离 Worktree 并返回元数据。
- `workspace.remove`：`{ workspaceId, destroy?, deleteBranch?, force? }` → 默认关闭会话并取消注册，保留磁盘文件。仅 destroy=true 时销毁无活动会话的干净受管 Git 工作树。deleteBranch 仅可用于销毁，force 仅允许强制删除对应分支。
- `workspace.diff` 接受 `{ workspaceId }`，返回 `WorkspaceDiffFile[]`。服务端只查询已注册目录，按文件返回路径、状态、增删行数及可选的统一补丁 `patch`。默认对比 HEAD，尚无提交时分别读取暂存和工作区改动。未跟踪文件、二进制、符号链接或无法安全匹配时省略正文。单文件正文上限为 128 KiB 和 2500 行，总正文预算 1 MiB，按 JSON 编码计量。单次 Git 补丁输出超过 4 MiB 时仅保留该轮统计。文件列表序列化超过 4 MiB 返回 `BACKPRESSURE`。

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
| session.rename | title，返回更新后的记录 |
| session.stop | 显式结束进程，返回记录。中断当前轮仍用 agent.sendTurn 的 interrupt |
| session.archive / session.restore | 返回记录。归档按需先安全休眠，恢复不启动进程 |
| session.delete | 仅允许已归档记录且 confirm 必须为 true，返回 { sessionId } |

session.archived 和 session.restored 广播携带 session，session.removed 携带 sessionId。请求响应只回原连接。重复归档或恢复当前状态不重复通知。本地历史由 agent.history 独立读取。详见 [ADR-0008](../adr/ADR-0008-session-lifecycle.md)。


- `terminal.create`：`{ workspaceId, cols, rows, command?, env? }` → 启动受管 PTY + Headless VT 仿真器。
- `terminal.attach`：`{ sessionId, cols, rows }` → 返回 `{ snapshotAnsi, seq, fgPgid }` 并订阅后续 `PTY_DATA`。
- `terminal.detach`：`{ sessionId }` → 取消当前客户端订阅，后台进程保持运行。
- `terminal.resize`：`{ sessionId, cols, rows }` → 同步调整 PTY 与 Headless VT 尺寸。
- `terminal.kill`：`{ sessionId, signal? }` → 显式结束进程。旧 remove=true 请求被拒绝，须改用归档和确认删除。

### 3.4 Agent 原生会话、配置与唤醒导入
- `agent.catalog`：列出已注册内置/插件 Agent 适配器及本机 CLI 安装探测结果。
- `agent.create`：`{ workspaceId, agentKind, mode: 'structured' | 'pty', initialPrompt?, model?, commandOverride?, argsOverride? }`
- `agent.sendTurn`：`{ sessionId, content, interrupt?, attachments?: readonly { id: string }[] }`（若目标会话处于 `dormant` 休眠态，服务端自动以 Single-Flight 锁按 `externalSessionId` 无感唤醒并回放配置后发送）。
- `agent.approve`：`{ sessionId, requestId, decision: 'allow' | 'deny', reason? }`
- `agent.setConfig`：`{ sessionId, configId, value }` → 实时调整模型、思考强度/快速模式、安全审核策略。
- `agent.hibernate`：`{ sessionId }` → 主动释放空闲结构化会话的后台子进程并转入 `dormant` 休眠可续聊态。
- `agent.readSummary`：`{ sessionId }` → 读取会话最新一轮回复摘要、工具调用计数与状态（供 Bot 与 `harbor session read` 使用）。
- `agent.waitTurn`：`{ sessionId, afterSeq?, timeoutMs? }` → 等待目标会话当前轮次收束（`turn.finished` / `waiting_approval` / `error`）并返回结构化摘要（供 `harbor session start|send --wait` 使用）。
- `agent.listExternal`：`{ workspaceId, agentKind? }` → 扫描当前工作区下外部 CLI（如 `agy acp session/list`、`~/.codex/sessions`）尚未导入的已有历史会话。
- `agent.importExternal`：`{ workspaceId, agentKind, externalSessionId, title? }` → 导入外部历史会话并拉取完整对话记录无缝续聊。
- `agent.subscribe {sessionId, paged:true, afterSeq?, limit?, maxBytes?}` 先注册本连接的单会话订阅，返回固定上界的历史页、当前有效 pendingApprovals 和 configOptions。首次不传 afterSeq，恢复传已确认的连续序号。
- `agent.history {sessionId, beforeSeq? | afterSeq?, throughSeq?, limit?, maxBytes?}` 只回请求方，不订阅、不恢复进程。默认读取末页。beforeSeq 和 afterSeq 互斥且不含端点，throughSeq 是本批补齐的含端点上界。
- `agent.unsubscribe {sessionId}` 幂等退订，返回 sessionId 和 unsubscribed。面板关闭或隐藏只改变本机订阅，后台会话继续运行。
- **HTTP 本地图片安全预览**：守护进程同端口提供 `GET /api/local-image?path=<absPath>`（支持 `Authorization: Bearer <token>` 鉴权，并向后兼容 `?token=<bearerToken>`；仅限图片白名单后缀、`<= 25 MiB`、`nosniff`）。同时处理 `OPTIONS` CORS 预检并为通过 `allowedOrigins` / 回环校验的 `Origin` 返回 `Access-Control-Allow-Origin`、`Access-Control-Allow-Headers: Authorization`、`Access-Control-Allow-Methods: GET, HEAD, OPTIONS` 与 `Vary: Origin`；独立前端跨域请求应使用 `Authorization: Bearer` 转换为 `Blob URL`，不在远程 URL 中拼接明文 token。

### 3.5 多 Bot 与长期记忆管理（ADR-0005）
- `bot.list`：列出所有已创建的 Bot 实体（`botId`, `name`, `purpose`, `agentKind`, `homePath`）。Bot 可以没有会话，通过 SessionRecord.botId 查询所属会话。
- `bot.create`：`{ name, purpose?, agentKind, model? }` → 初始化 `~/.harbor/bots/<botId>/`（`SOUL.md`、`MEMORY.md`、`memory/` 及同步指令文件），保存 bot 范围的默认执行配置，不创建会话或启动引擎。
- `bot.update` 接受 `{ botId, name, purpose, safetyMode?, workerSafetyMode? }`，返回更新后的 BotRecord 并广播 `bot.updated`。名称非空，简介可清空。通过 settings.save 修改新会话的默认引擎和模型，用户编写的角色和记忆文件保持原样。
- 执行权限由工作台设置，省略字段保留原值。safetyMode 取 compat（默认，Antigravity 使用 auto，其余沿用引擎配置）、default（按引擎权限询问）、auto（自动执行安全操作）。workerSafetyMode 取 inherit（默认跟随）、default、auto。结构化 Worker 可通过 `harbor worker start --safety default` 收紧权限，launch.restrictWorker 保留该限制。旧调用传入 auto 不能覆盖用户策略。更改从下一轮生效，不追认待审批操作。指定模式无法确认时拒绝发送，Codex exec 应保留兼容模式。工具权限不等于业务决策或验收。
- `bot.createSession`：`{ botId, title? }` → 新建独立结构化对话并返回 SessionRecord。通过 `session.created` 同步，初始状态为 dormant，agentKind 和 launch 保存创建时选择的引擎和可选 model、effort。首次发送和恢复时应用最新的执行权限。各次会话的 CLI 环境含 HARBOR_BOT_ID 和 HARBOR_BOT_SESSION_ID。
- Bot 会话在 `session.list`、`session.get` 和会话更新事件中提供可选的 `execution`。其中 `status` 表示整体状态，`sessionId` 定位当前需要处理的会话，`pendingApprovalCount` 汇总审批，`reason` 区分 Worker、回报、结果未知和失败。旧端缺少该字段时沿用原状态。顶层 `status`、能力和审批计数仍描述本会话进程，用于接收回报、休眠与唤醒。全局审批统计只累加本地计数。`pendingWork` 表示仍有派发或回报在途，`needsVerification` 表示结果不明，`failedWork` 表示存在未结清的失败。三者独立于展示优先级，任一为真时禁止交付。
- `agent.create` 可带 createdBySessionId 创建项目 Worker。服务器核对活跃的 Bot 对话、所属 Bot 与项目目录，派生 createdByBotId。两者仅为历史来源标识。原有仅带 Bot ID 的调用不推测会话来源。
- `bot.remove` 要求先归档全部 Bot 对话，移除 Bot 并归档其主目录，项目 Worker 保留。
- `bot.getMemory`：`{ botId }` → 读取磁盘最新 `SOUL.md`、`MEMORY.md`（附带 `soulHash`、`memoryHash`）、`memory/*.md` 列表与 `overriddenInstructionFiles`（被用户手改跳过覆写的规则文件名），并同步 CLI 指令文件（详见 [ADR-0013](../adr/ADR-0013-bot-instruction-assembly-and-memory-sync.md)）。
- `bot.setMemory`：`{ botId, soulMarkdown?, memoryMarkdown?, expectedSoulHash?, expectedMemoryHash? }` → 按可选哈希执行 CAS 乐观锁校验（不匹配时返回 `BOT_MEMORY_CONFLICT`），仅更新显式提交的源文件并原子刷新由 Harbors 管理的 CLI 指令副本；无法确认由系统生成或已经手动修改的指令副本保留原文。

---

## 4. 关键协议不变量
1. **快照与实时流严格衔接**：`terminal.attach` 返回的 `snapshotAnsi` 必然对应确定的 `seq`，客户端丢弃 `<= seq` 的历史帧并从 `seq + 1` 起按序应用。
2. **自动化写入必须使用围栏**：编排器或 CLI 自动注入命令时必须优先使用 `PTY_FENCED_WRITE`，当 `fg_pgid` 不匹配时服务端拒绝写入并返回冲突错误。
3. **背压防雪崩**：服务端对每个客户端连接维护有界发送队列；慢客户端未及时消费时触发丢弃/降级或保护性断连，绝不拖慢后台 PTY 进程与其他正常客户端。

## 5. 局域网接入与重连（v1 增量）

- 本机经认证执行 `lan.status`、`lan.enable {host}`、`lan.disable`、`lan.decide {requestId,allow,multiHost?}`、`lan.multiHost {deviceId,enabled}`、`lan.revoke {deviceId}`，均返回 LanStatus。仅本机收到 `kind=lan` 的 `lan.changed`，重新查询取得设备和待核对列表。管理身份取自服务端连接，客户端自报的 clientKind 不授予权限。
- 手机同源 JSON POST `/api/access`，action 为 request（可带 name）或 status。返回 state（unpaired、pending、denied、expired、authorized），等待时附 code 与 expiresAtMs。120 秒内在电脑核对并批准，原浏览器一次领取 30 天授权。凭据仅经 Secure、HttpOnly、SameSite=Strict Cookie 传输。二维码和网页地址都不携带凭据。
- 同源 `/ws` 升级校验有效授权。沿用 hello，token 字段固定为无权限的协议标志 `paired-browser`。本机和设备入口不互认凭据。远程不能使用 daemon.*、lan.* 或 agent.hook。撤销按设备使全部连接失效。
- 工作台按可见会话恢复，先取 session.list 和有效的 pendingApprovalCount，再补齐各自连续序号后的记录。只重发读取和订阅，写操作不自动重发。手机禁止订阅 all。电脑批准配对时明确传入 multiHost，省略或非 true 时仅授权入口所在电脑。只有对应申请成功领用时才写入该范围，旧授权不变。电脑按设备开启多机操作后，手机可访问授权节点工作台、浏览项目目录和编辑记忆。切换范围及后台重启时以 1012 通知手机重新连接，手动关闭入口用 4004，撤销设备用 4003。
- 兼容旧版非分页 agent.subscribe 数组响应。最多 500 条且总计不超过 2 MiB，内容不全或过大明确返回 BACKPRESSURE。本机 all 支持 afterSeqBySession 映射和 liveOnly。新版 CLI 的 `session events` 全局模式先开 liveOnly，再按 ID 逐页合并，按时间和序号输出，缺口写入标准错误。
- `terminal.attach` 的快照附本连接的 control。已附着的连接可请求 `terminal.control {sessionId,action}`，action 为 take 或 release。状态包含 sessionId、writable、remoteControlled 和 revision。仅相关连接收到 `kind=terminal`、`type=terminal.control` 的控制状态。服务端按连接复核输入、流控和尺寸调整。

本机 `hello` 的结果增加 `canManageLan: true`。远端返回 `multiHost`、`clientKind: "remote"`、`bootId` 和公开的 `deviceId`，不返回本机 Socket 路径。既有客户端可以忽略新增字段。局域网监听不支持使用本机凭据的旧客户端。

| 管理结果 | 字段与含义 |
| --- | --- |
| `LanStatus` | `enabled`、候选地址 `hosts`、`pending` 和 `devices`。自动恢复失败时附 `restoreError`。开启时附 `url` 与 `fingerprint`。自动模式另附 `certificatePath`，指纹为公开根证书的 SHA-256。自备模式显示服务器证书的 SHA-256。 |
| `pending[]` | `requestId`、`name`、`ip`、`userAgent`、`code`、`expiresAtMs`。名称和浏览器信息由申请方提供。短码仅用于人眼比对。 |
| `devices[]` | `deviceId`、`name`、配对时的 `ip`、`approvedAtMs`、`expiresAtMs`、`multiHost`。设备 ID 无鉴权能力。 |

`lan.decide` 仅记录一次决定。原申请端持短期 Cookie 轮询状态并领取授权，其他浏览器无法凭申请 ID 或核对码领取。过期或已处理的决定返回 `CONFLICT`。静态网页不含业务数据，图片请求 `GET /api/local-image?path=…` 需要有效设备 Cookie，路径必须位于已注册工作区内。

应用关闭码 `4003` 表示设备授权结束，`4004` 表示电脑主动停用入口。收到任一关闭码后清理前端业务状态并停止重连。普通断线保留视图，先查授权再重连。网关定期发送 WebSocket Ping 并清理未响应的连接，以释放悬挂的终端控制权。


## 6. 历史页与实时流

| 字段 | 解释 |
| --- | --- |
| sessionId、throughSeq | 会话和快照末序号。翻页和补齐沿用该上界 |
| fromSeq、toSeq | 本页覆盖的闭区间，包含确认的缺口。空页两端均为 0 |
| events、gaps | 升序事件和区间缺口。原因是 missing、invalid 或 oversized |
| hasOlder、hasNewer | 同一快照中是否还有前页或后页 |
| partialStart、partialEnd | 边界切进同一轮次，跨页按 ID 和序号拼接 |

事件预算默认 160 条和 512 KiB，最高 500 条和 2 MiB，按序列化 UTF-8 字节计量。页头和订阅附带的运行时快照单独计量，待办和配置合计上限 2 MiB，超限时返回 BACKPRESSURE，仍可通过 agent.history 查阅。优先在轮次间分页。单条超过本页预算时给出缺口并保留数据库原文。实时单条过大时用 `kind=agent.historyGap` 通知 sessionId 和 seq，客户端按区间补读并显示缺失。当前轮有缺口时摘要标注 historyIncomplete=true。单轮摘要过大返回 BACKPRESSURE，可改读分页历史。

订阅者先暂存早于响应到达的实时事件，按序去重。只有已收到的连续事件和服务端明确确认的缺口能推进连续水位。遇到跳号定向读取缺段，向前翻旧页使用独立游标。跨连接、切换主机、撤销授权或会话删除后丢弃旧请求。查看历史不会触发消息、工具或审批动作。参见 [ADR-0010](../adr/ADR-0010-agent-history.md)。

## 7. 消息语义和只读诊断（v1 增量）

RPC 由守护进程按方法路由，响应只发给原连接和原 id。方法表以 `contracts/wire/internal/policies.ts` 为准。workspace.directories、workspace.diff、agent.approve、diagnostics.read 共用请求类型和运行时参数校验，其余方法保留 v1 分发器校验。授权以连接实际来源为准，客户端传入的 trace、设备声明或插件 ID 均不能授予权限。

| 请求 | 参数与结果 | 范围与限制 |
| --- | --- | --- |
| workspace.directories | { path?, offset? } → { path, parent, directories, nextOffset } | 仅可信本机。默认用户主目录，接受绝对路径或 ~/。每页最多 200 个直接子目录名，忽略隐藏项、符号链接与文件，不读取内容。 |
| workspace.diff | workspaceId → WorkspaceDiffFile[] | 已认证，限定已登记工作区。只读 |
| agent.approve | sessionId、requestId、decision、可选 reason → sessionId、requestId、decision | 已认证，后台复核会话能力、有效待办和提交占用。写入 |
| diagnostics.read | 可选 after、limit → records、cursor、hasMore、dropped、runtime | 本机 Web 或 Unix CLI，只读。拒绝手机和 hook，不转发、不追踪本方法 |

所有 RPC 默认等待 15 秒。agent.create、agent.sendTurn、workspace.create 和 bot.create 默认 60 秒，agent.waitTurn 默认 185 秒，调用者可以显式覆盖。查询可以主动取消等待，显式开启重试时仅可在原连接就 TIMEOUT 或 UNAVAILABLE 再尝试一次。浏览器与 CLI 不自动重发写入。CANCELLED 仅表示停止本次等待。已发送写入超时、等待响应期间断线或无法确认提交时报告 OUTCOME_UNKNOWN，先核对状态，不能据此判断执行失败。中断任务仍须调用现有业务命令。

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

详见 [ADR-0011](../adr/ADR-0011-messages-and-diagnostics.md) 和 [接入指南](../guides/messages-and-diagnostics.md)。

## 任务管理

v1 增量 RPC 使用原有鉴权、Unix Socket 和 WebSocket 通道。完整字段及约束见 [TaskCommandSchema 和 TaskRecord](../../contracts/wire/internal/tasks.ts)。旧客户端可忽略新方法。旧守护进程需要升级才能接受任务请求。

- `task.context` 接收 session 和 action。read 读取当前 task 与 suggestion，suggest 接收 Bot 的 author、title 和可选 note、acceptance，proposal 只取该会话的待确认建议。用户在已认证的工作台以 confirm 和 proposalId 确认当前建议，返回 createdId，创建在会话所属机器，负责人固定为原 Bot。拒绝重复、过期、跨会话和 Bot 自行确认。dismiss 拒绝建议。建议和同名拒绝记录只在守护进程内存中保留，均不触发调度。
- `task.change` 的 track 从用户确认的 fields 和 session 创建 `in_progress(tracking)` 目标，同一 Bot 下同名未结束目标拒绝重复创建。link 和 unlink 按 id 与 session 幂等关联或解除，切换保留来源历史。关联待开始或失败任务转为 `in_progress(tracking)`（若含未决问题则保持 `needs_me(decision)`），既有执行不会重启。update 按 event 追加 stage、progress、decision、execution、question、revised、resolved 或 deliverable，需 note，可带同一 Bot 的 worker 会话编号。Bot 通过环境提供 author 与 session，只能在当前关联下更新、评论或提交。linked、stage、pending 以及 history 的 session 和 worker 均可选；旧 SQLite 记录在启动加载时幂等迁移为 5 状态 + `phase`/`attention` 模型，写入时持久化新结构。pending 显示当前未解决问题的摘要，完整记录保留在 history。
- `task.list` 返回包含归档任务在内的 TaskRecord 数组。任务中心打开时每四秒重新读取。当前为全量读取，受单帧大小限制。
- `task.change` 的 `action=update, event=criteria` 供已关联的负责 Bot 在 running 或 tracking 时使用，沿用会话、待决、只读与可选 version 校验。note 为完整的 Bot 补充内容。仅替换同一 Bot 上次写入且仍精确匹配的尾段，用户修改 acceptance 后重置该归属。合并后的 acceptance 最多 16000 字，重复提交相同补充不增加版本。操作历史记录来源，提交时沿用 delivery.criteria 快照。此操作不改变阶段、审批或验收状态。
- `task.change` 接收 action、任务编号 id、可选乐观锁 version、fields、note、at、minutes、author，返回操作后的任务（删除时返回被删记录）。时间戳为 Unix 毫秒。author 为客户端声明的来源，沿用原有可信客户端模型，不是独立身份凭证。写入结果未知时先查询，禁止自动重发。
- 任务状态统一收敛为 5 个主状态（`todo | in_progress | needs_me | done | cancelled`）与显式子状态：`in_progress` 必带 `phase`（`queued | running | tracking | processing | discussing`）且无 `attention`；`needs_me` 必带 `attention`（`approval | decision | review | failed`）且无 `phase`；`todo / done / cancelled` 同时清空 `phase` 与 `attention`。
- `fields.planned` 为可选的个人计划日期，格式为有效日历日期 `YYYY-MM-DD`，允许 null，创建时默认 null。编辑省略则保留，传 null 清除。按原样存入任务 JSON，完整与精简列表都返回，无时区换算。它不改变 `due`、`schedule`、任务生命周期、依赖或执行权限。个人规划与层级视图由客户端基于主机和任务编号计算，不写入任务或会话。
- create 和 edit 管理内容。plan、start、workflow 进入 `in_progress(queued)`，前置条件满足后转 `in_progress(running)`。plan 成功后写入待开始子任务并回到 `todo`。workflow 一次提交父任务和未完成子任务的启动意图。等待工具审批或补充输入进入 `needs_me(approval)`（仍计入并发活跃运行）。执行异常进入 `needs_me(failed)`，普通工作轮次结束进入 `in_progress(tracking)`，不解析聊天正文。工作会话空闲且未交付时，面板优先显示「待推进」，Task 不再自动发送跟进消息。只有明确 submit 才进入 `needs_me(review)`，运行中仅允许当前工作会话的负责人提交，禁止计划会话和 Worker 代交。成果通过 accept 转 `done`，reject 记录反馈，有明确提交会话或唯一手动关联时进入 queued 并请求修改，已人工领取的任务返回 tracking，无法确定负责人时保留 tracking 或 todo。RPC 的 accept、reject 必填 version，CLI 使用 --task-version。
- `task.material` 按 id 和可选交付 version 获取交付详情。task.list 按 Worker 归属返回只读 workerProjects。compact 为 true 时仅 selected 任务返回正文、执行与历史，其余待验收或失败任务按需返回 attentionSummary。
- submit 的 note 接收 TaskPackageSchema JSON，必填 summary，可附 artifacts、reviewGuide 和 limitations。手动纯文本提交映射为 summary。旧报告中的说明、证据和提交引用以摘要文本显示，风险映射到 limitations。上传文件由 CLI 编为 uploads（SHA-256 到 Base64），清单使用 artifact:// 加摘要。task.asset 按 id、可选交付 version 和 ref 校验归属，返回 data 与 mime。
- 无定时、无关联会话且前置条件满足的待处理任务可通过 take 清除预设 Bot 并进入人工跟进。个人任务可通过 complete 从待处理或跟进中直接完成。两项操作都不创建执行会话。
- `task.change` 的 delegate 要求 id、当前 version 和 fields.bot，可附补充要求 note。只允许未关联会话、无定时且满足依赖的待处理或跟进中任务。服务端校验本机 Bot，一次写入执行人和排队状态。执行需要编排权限。reopen 可将已取消任务或已完成任务恢复为待处理，不启动执行。
- 无当前任务时，`task.context` 的 read 可返回最近已完成任务的 `previous`（id、title、version、closedAt、firstReply）。仅从历史关联推导，不能据此派发 Worker。
- 已完成任务的 `reopen` 需要当前 version。附原 session 时重新关联该会话并进入 tracking，不重放旧消息。已有下游依赖时保留已完成状态，可用 `followup` 携带原 id、version、session 和 fields.title 创建独立任务。新任务通过 followUpOf 指向原任务，不建立前置依赖。两种操作都拒绝占用其他任务的执行会话。
- `backlog` 带 id、version，将无未决事项的空闲跟进任务退回待处理，解除执行关联。历史交付仍通过 task.material 的 version 读取。
- 已取消子任务不参与父任务进度和隐式依赖。显式前置依赖仍须完成或手动解除。归档前须处理待决事项、验收、关联会话待办和未核对的执行结果。
- update/stage 可附 steps，包含 1 至 20 个不同标题的阶段，各项含 title 和可选 review。note 指向当前标题。首次从第一项开始，此后只允许保持当前或前进一项。调整计划时保留已开始的前缀和所有必审项。服务端维护 approved。未提供计划的旧任务沿用自由文本 stage。
- update/checkpoint 为当前必审阶段提交 Markdown 方案，复用待决事件和原会话续跑，任务标记 checkpoint。前端 answer 必须携带当前 version 和 verdict，approve 确认当前阶段，revise 必须附修改意见并留在本阶段。普通聊天决定、discuss 及 Bot 自身不能代替阶段审核。submit 要求到达末阶段且所有必审项已通过。其余决策协议见下文。
- 创建循环规则时 create 同时提供 fields.bot、at、minutes，原子保存。编辑时 edit 附当前 version、fields.bot、at、minutes。pause 和 resume 携带 id 和 version，暂停时 schedule.paused 为 true，恢复时移除并跳过错过的周期。客户端按 schedule.minutes 与历史作者 `schedule #<规则编号>` 分离规则及运行记录，旧记录无需改写。
- schedule 和 unschedule 管理一次或周期触发。comment 追加历史，cancel 撤销未运行任务，archive 和 restore 控制可见性，delete 仅允许无引用的归档记录。用法见[任务中心](../guides/tasks.md)。

### 任务列表与交付核对

- `task.list` 在完整和精简行中投影可选 `signal`。原会话或 Worker 的 `approval`、`input` 优先，`actionSession` 指向需要操作的会话。其次区分 `decision`、`working`、`worker`、`blocked` 和 `checkWorker`。这些展示字段不写入历史，也不触发重试。仅跟踪会话和正常结束的例行检查不因空闲被标为受阻。
- 仅在普通讨论的原会话中，已授权的前端可逐项处理真实的工具请求。处理请求保留待决事项。Worker 的 `failureInfo` 标注派发编号、启动情况和失败原因。核实后用 `update/execution` 提交当前版本、关联会话、Worker、派发编号和结论。结果不明时另用 `worker.resolve` 确认闲置派发已中断。
- 验收只更新任务状态。旧版合入动作与 Git 专属交付字段不再接受。
- `answer` 可显式携带 `replaceChoices=true` 和非空 `note` 一次替换所有剩余选项，不能同时选择旧答案或替代阶段审核。仍须用户确认当前版本。

### 任务决策续跑

负责人通过 task.change 的 update/question 写入 note，可附 choices 数组（1–6 个问题，每项有 question、2–6 个互异的 options 和可选 reason，第一项推荐）。提问正文与选项保存在任务动态中。SQLite 新记录的 pendingEvent 指向追加式历史里的提问下标，读取时投影为 pending 摘要并兼容旧版纯文本 pending。等待决策时不另存本轮回复，完整讨论保留在会话中。

前端通过 WebSocket 提交 action=answer、id、version、selections（按未决选择题顺序，每项为从零开始的下标，或“其他”的非空自定义答案，单题最多 4000 字，合计含题目与补充说明最多 8000 字）及可选 note。纯文本问题必须填写 note。只允许已关联的原提问会话和原负责人，拒绝指定其他目标、过期版本和重复请求。服务先保存决定并进入 `in_progress(queued)`，由调度器在会话和并发容量允许时发送。未收到新轮次时不能用上一轮结果结算。明确发送失败保留决定并进入 `needs_me(failed)`，可重试原会话；结果不明须先核对。仅确认方案，不授予权限，不验收或合入。

旧客户端仍可用 `task.change` 的 `action=ask`、`id`、`version` 和 `note` 发起追问。仅限用户通过已获授权的前端发送，服务端定位原会话并检查当前版本和可用性。只发送追问文字，决策授权范围为空，即使引用确认语句也不能确认或跳过。成功发送后沿用 processing 流程。历史事件可选的 `replyMessage` 仅记录原消息引用，`task.list` 对选中任务按该引用匹配当前轮次，临时返回 `processingReply`。不持久化聊天副本，旧记录缺少引用时只显示状态和查看原对话入口。

### 会话决策同步

每批 question 分配任务内递增的 D 编号，任务进入 `needs_me(decision)`。openDecisions 仅保留编号、revision、历史下标和选项组下标。旧版无引用的 pending 从最后一次 question 投影。update/revised 按编号与版本替换单项引用，保留旧提案并切回 `needs_me(decision)`。update/resolved 只关闭指定版本的一项；全部解决后回到 `in_progress(tracking)`（若原会话仍在运行则保持 `in_progress(running)`）。answer 按剩余问题顺序提交，保留失败恢复语义。已关联的原会话前端也可以用当前任务 version 显式同步单项，均不新增运行。

原提问会话通过前端 WebSocket 成功发送普通回复后，服务把 pending 转为 discussion 并进入 in_progress(processing)。轮次结束、停止或显式 discuss 进入 discussing。两个阶段都保留同一组 openDecisions，任务中心在讨论阶段可提交 answer。update/discussed 记录讨论，update/requested 再次征询，二者校验题号与版本且不关闭问题。只有 revised 会生成新版本。阶段审核不允许使用这些操作。

turn.started 保留用户原文、decisionMessage 和 decisionScope。每项作用域包含任务编号、连续关联起点、问题事件、题号与版本。Bot 的 update/resolved 与 update/skipped 必须使用当前未结束轮次的消息编号、原会话、负责人和匹配的作用域。每行必须完整匹配「D1 确认 答案」或「D1 授权跳过 原因」，重复编号、截取原话、混入追问或过期消息都不能作为授权。引用及原因随历史记录持久化，sourceSeq 指向原消息。旧消息无作用域时需重新作答。最后一项关闭后记录 continuation，当前讨论轮仍只读。正常结束后向原会话发起一次工作轮，中断撤销自动继续。

存在未决项时允许读取、聊天和记录 progress。服务拒绝任务启动、阶段推进、执行记录、提交交付、关联 Worker 创建与派发，以及相关会话的工具放行和配置变更，错误列出编号、版本和处理方式。已关联的 PTY Worker 在阻塞期间丢弃普通及带前台进程组校验的输入帧，这类帧没有 RPC 响应。拒绝工具仍可用。强制阶段审核只能由用户在卡片处理。

标准 Codex exec 和 resume 在未决轮次使用 read-only 沙箱及 never 审批策略，自定义参数无法保证只读时拒绝发送。限制只作用于新发起的轮次。已经启动的进程、已有 Worker、常驻 Claude、ACP、Antigravity、自定义适配器及外部 MCP 或独立终端可能直接写文件或运行 shell。Harbors 不能撤销进程已有的权限，也不能拦截不经过其 RPC 的调用。macOS 既有主检出保护不覆盖所有 worktree。任务阻塞不构成操作系统级的全面写保护。

### 任务发送与恢复

任务的可选 continuation 保存原会话、原因和决策来源序号。waitReason 解释队列中的会话或 Worker 等待。任务认领发送前持久化 runs[].sending，匹配到新 turn.started 后保存 turnSeq。task.list 同时投影 sending 和 uncertain，方便紧凑列表展示。发送期间的 sendCursor 保存发送前序号和提示词 SHA-256 摘要，重启后必须匹配新轮次。优先接回进程，再核对 Worker 和已持久化的通知回执。与原任务、负责人和最新轮次匹配的休眠会话在确认由重启中断且无未决工具或审批时可排队 continuation.reason=recovery，fromSeq 在发送前再次校验。runs[].recovery 防止重复自动唤醒。无法核实的中断、发送超时或轮次不匹配进入 failed 并标记 uncertain。用户核对后使用当前 version 和 checked=true 调用 reconcile 结束等待，或使用 start 重试。fresh=true 明确要求新会话。任务中心、节点聊天和本地聊天均对讨论及待验收执行只读限制。跨节点发送成功后也记录 processing。

`continuation.reason=answer` 表示卡片决定已保存，等待原会话继续。明确发送失败时 `runs[].answerEvent` 引用决定历史。调度前及实际发送前均核对会话是否还有工作或未知结果，已排队的请求允许关联会话先处理回报。仅当前端用户回复同一绑定下正在等待输入的派发时，可在排队期间补充输入。待决、验收和结果不明时的限制仍然生效。


### Worker 结果通知

负责人中断时 worker_silenced 保存仍在执行的派发编号（dispatch_id 为非空文本主键，无默认值，随原派发级联删除），迟到的完成事件仍可读取，不能自动发送。按派发去重的通知启动负责人时，任务记录新的 work 轮次并跟踪审批、失败与结束。

结构化 agent.create 带 createdBySessionId 和初始指令，或 agent.sendTurn 带原会话 fromBotSession 时，后台登记本轮结果。agent.waitTurn 和 agent.readSummary 可带 fromBotSession，成功后按返回的 lastSeq 确认原会话已读到的位置。超时和其他会话读取不消费结果。

通知触发的 turn.started 带可选 workerNotice，包含 worker、title、seq 和 outcome（completed、failed、waiting_input）。前端将其呈现为系统消息。内部提示不写入 userPrompt，不产生 decisionMessage，不具备用户决定、审批、验收或合入效力。

worker_notifications 表按 Worker 保存当前派发的游标、来源、关联和重试状态。事件触发后由调度器核对历史与会话状态，重启时重新检查未发送项。用户待决、讨论中、忙碌或等待授权时暂缓。原任务进入验收或关闭、关联变化及显式中断时丢弃旧通知。发送前再次检查并先认领，明确被拒时退避重试。发送结果不明时不自动重放，以免重复执行。未登记的旧轮次不回放。

### 运行默认值的兼容扩展

`settings.read` 保留 `rows` 和 `codex`，增加可选的 `modelOptions` 数组。每项包含 `kind`、`input`（text 或 catalog）、`models`（每项含 name 和 levels）。空数组表示没有支持模型设置的适配器。只有字段缺失时客户端才回退到旧版内置选项。目录模式必须匹配模型及对应的推理强度，文本模式不允许指定推理强度。`settings.save`、版本检查及存储格式不变。`agent.catalog` 可返回 `modelInput` 和 `descriptionZh`。详见[插件与模块边界规范](../guides/plugin-boundaries.md)。

## daemon.plugins

仅允许已认证的本机 Unix CLI。WebSocket 不开放此方法。本地工作台经 CLI 代理查询状态、读取当前资源和按 revision 重启或回滚。安装仅通过 CLI。前端脚本使用随机 revision 地址及 SHA-256 SRI 校验。

- `status` 仅在显式传入 `businessVersion: 1` 时，为 task、bot 增加可选 business。旧宿主缺字段表示未知，离线不视作停用。仅本机 CLI 可写 `setEnabled`，要求版本 1、id、enabled 和当前 revision、generation。冲突不自动重试。详见[兼容性评审](business-control-proposal.md)。
- `status` 返回各槽位 id、revision、rollback 和已安装端的 version、hash。frontend 另含 integrity 与 generation。后端单独更新保持前端 generation 不变。
- `install` 接收 archive 字符串。外层为 payload 字符串和 Base64 编码的 Ed25519 signature，签名对象为原始 payload 的 UTF-8 字节。清单定义在 `contracts/wire/internal/plugins.ts`，要求 id、version、sdk=1、protocol（task 为 2，其他插件为 1） 及至少一端 frontend（js、css）或 backend（ESM）。不允许额外字段。
- `restart`、`rollback`、`uninstall` 接收 id，提供 revision 时校验当前版本。`restart` 可指定 side 为 frontend、backend 或 both。上述操作及 install 成功返回状态列表。并发变更被拒绝。
- `assets` 要求 id 和当前 revision，返回 js、css。公钥位于实例的 `config/publisher.pem`，签名包与当前、上一组版本指针位于 `config/plugins-v1/`。详见[插件发布指南](../guides/plugin-releases.md)。

## 聊天附件

客户端先检查握手结果 `chatAttachments === true`，再按 `session.get`、`session.list` 或会话更新中的
`attachmentCapabilities.images` 和 `.files` 分别启用选择器。缺字段时关闭对应入口。
结构化 Codex、Claude 默认支持两类附件。Codex 自定义启动参数时关闭图片入口。Antigravity 和通用 ACP 通过 `agent.detected.attachmentCapabilities` 上报握手结果，文件始终可用，图片仅在 `agentCapabilities.promptCapabilities.image === true` 时可用。PTY 均关闭。

- 本机 HTTP 使用 `Authorization: Bearer <token>`。LAN HTTPS 使用已配对设备 Cookie，POST 须带匹配的 Origin，GET 沿用同源规则。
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

`harbor start` 和 `pnpm start:frontend` 代管本机认证。工作台在 HELLO 校验本次启动授权，失效时用 WebSocket 关闭码 4001 触发浏览器自动续期，网络故障自动重连。CLI 在端口已占用时通过 `POST /api/open` 发送随机数并验证响应，只接受已验证的同一实例。此入口拒绝携带 Origin 的浏览器请求，响应不包含可直接使用的凭据。详见[本机工作台启动与认证](../architecture/runtime-layout.md#本机工作台启动与认证)。

工作台仅转发经过临时凭据校验的会话附件 GET 和 POST。转发目标由本机控制连接决定，客户端只提供文件名、内容类型及请求体。LAN 设备仍使用独立的配对授权。

`/api/local-browser` 仅由回环工作台提供。请求须携带工作台页面的 `X-Harbor-Scope`，POST 还须匹配 Origin。首次申请由用户点击发起，POST 携带六位数字 `X-Harbor-Confirm`，系统批准后返回临时会话及该浏览器的独立密钥。数字仅用于人眼核对，不能代替系统批准。并发确认返回 409，拒绝或超时返回 403。

再次访问时，浏览器 GET 读取本次工作台进程的随机挑战，使用浏览器密钥计算 HMAC-SHA256。POST 的 `X-Harbor-Proof` 包含浏览器 ID 和签名，用点分隔。成功仅返回临时会话，校验失败返回 401，不自动弹窗。浏览器长期密钥不进入 WebSocket、图片链接或插件请求。

### Worker 派发记录

带明确来源的结构化 Worker 在 agent.create 有初始工作或 agent.sendTurn 追加工作时，服务端先持久化 Dispatch，再调用适配器。可传 requestId（同一个父会话内唯一，重试必须复用），响应附带 dispatchId。每个 Worker 最多一个未结束的派发，previousDispatchId 关联上一轮。仅原 Bot 会话可通过本地 CLI 指定 fromBotSession 续派。历史无父会话的记录不推测来源。

pending → running → completed / failed / interrupted。执行中可 waiting_input 或 waiting_approval。启动时核对原会话已提交的 turnId 和事件序号，有已提交的结束记录时按原结果结算。确认因重启中断的任务 Worker 向负责人报告未完成，保留记录供核对。无法确认时保留 uncertain，禁止自动重派。旧 Turn 留在 Agent 历史中。

worker.start 与 agent.create 接受可选的 cwd。workspaceId 始终指向已登记项目，cwd 默认使用该项目目录。服务端按真实路径校验子目录和 Git worktree 归属，拒绝无关仓库及越界符号链接。会话保存实际 cwd，休眠恢复沿用它，不对该目录执行 workspace.register。

worker.start / worker.send 复用 agent.create / agent.sendTurn 参数，start 要求 parentSessionId 和 initialPrompt。worker.stop 中断当前轮，worker.list 按 parentSessionId、workspaceId、botId、taskId 筛选，worker.get / worker.dispatches 按 sessionId 查询。worker.read / worker.wait 按 dispatchId 读取事件边界内的原始结果，原会话成功读取才消费，等待超时不取消。CLI 支持 harbor worker start、send、list、get、stop、dispatches、read、wait，派发重试指定相同 --request-id。

新派发按 (dispatch_id,event_seq) 在 worker_dispatch_notifications 保存结果通知。旧 worker_notifications 表继续处理升级前的监视记录。派发结果和通知同事务写入。发送前认领，结果未知保留 unknown，不自动重放。Bot 新消息附带本会话可用的 Worker 摘要，系统上下文不写入用户原始消息。

worker.setKeepAlive 接收 sessionId、keepAlive。仅可续聊的空闲结构化 Worker 默认 120 秒后休眠，保持运行只取消自动休眠，不改变历史和手动操作。worker.resolve 允许本机工作台、已授权的远程工作台及完整工作台手机显式确认空闲会话的 uncertain 派发已终止，参数 sessionId、dispatchId、confirm: true。未结束派发占用并发名额（每会话 3，每 Bot 5，全局 10）。父会话和 Worker 存在未结束派发或未处理的待发送通知时拒绝归档。

工作台按会话与项目分组展示 Worker。SessionRecord 可携带 keepAlive 和最近派发的 dispatchStatus，仅用于展示。worker.dispatches 返回按创建顺序倒序排列的记录；详情按需读取结果，不唤醒 Worker。

### 任务关联与交付

默认派发关联父会话的当前 Task，taskId 为正整数时必须与当前任务一致，null 表示独立工作（CLI --no-task）。跨任务续派必须明确选择，旧派发保留原任务和链接版本。worker.list 可按任务过滤，task.list 的详情中 workerRuns 按会话统计次数、最新状态与阻塞标志。普通列表不加载完整派发历史。新会话重试后，原负责人可以为同一任务旧会话的失败派发补记 execution 处理结论。两条会话必须仍关联该任务，且派发编号、Worker 和 Bot 必须匹配。不会自动消除失败记录。

提交和验收前检查未结束、待核实和未处理失败。失败核实后在原会话用 harbor task update <id> --event execution --worker <sessionId> --dispatch <dispatchId> --note "处理结论" 记录。只核销指定的失败。workerRuns.failures 返回未处理的派发编号。Task 结束不关闭父会话，不自动归档或删除工作区。

本机前端查看具体结果时可在 worker.read 传 acknowledge: true，确认已读到返回的事件位置。普通浏览、其他 Bot 会话和远程客户端不能代为消费通知。新 Worker 的执行约束仅发送给适配器，不写进用户消息，不改写旧历史。

### 每轮任务快照

守护进程在实际发送前按会话绑定读取任务版本、验收摘要、待决策项和最近反馈，与 Worker 上下文一起发送。切换绑定不启动新一轮。摘要只作参考，省略的详情和可能过期的状态可用 `harbor task current --json` 核实。事件桥在保存用户原文及识别决策之前剥离系统后缀。写操作仍以服务端状态为准。

### 本地记忆管理

本机用户使用 `memory.manage` 时，workspace 或 bot 二选一，传已登记标识。支持 read、save、delete、enable、disable、associate。name 默认 MEMORY.md，主题限定为单层 Markdown 文件名。save 携带 text，save 和 delete 均要求最近读取的 version（正文 SHA-256），索引不能删除。associate 只允许选择同一远端摘要的候选目录。项目主题还支持 lock、unlock、restore，均需 version，restore 需指定 history 中的 revision。响应含 path、files、matches、name、text、version、enabled、status，项目主题另提供 locked、history、removed 和来源 source。状态包括 manual、agent、verified 和 stale。

会话调用 `memory.manage` 传 sessionId，禁止同时指定 workspace 或 bot。服务端从 Worker 或项目会话的 workspaceId、Bot 当前绑定任务的项目确定存储范围。search 用 text 查询并返回 results，save 新建主题，update 写入新正文，feedback 接受 success 或 failure，forget 淘汰主题。后三项需要当前 version。修改不接受索引、已锁定主题和关闭学习的项目。

### 跨主机资源读取

- 浏览器通过 `resource.read` 从原主机读取内容。远程请求沿已授权的工作台通道发送，手机跨主机仍需完整工作台授权。传入 `sessionId` 与 `turnId` 或 `taskId` 与可选交付 `version`，并指定 `path`、字节 `offset`。报告内的引用另传 `parent`。返回 `name`、`mime`、`size`、`revision` 和 Base64 `data`。文件按 192 KiB 分片，后续请求必须带首片版本。总大小上限为 128 MiB。旧版 `task.asset` 保留整包读取，跨节点新客户端按 Base64 字符偏移分片读取。
- 服务端从存档的助手回复或对应任务材料核实引用，只读取已登记工作区和 Antigravity 会话输出目录内允许的格式。禁止目录越界、隐藏路径、敏感配置、软链接跳转和多重硬链接。相对路径以会话目录、项目目录或所属文档为基准。CLI 提交 Markdown 附件时记录可选的 `origin`，旧附件缺少位置时按项目目录解析。
- 新回复结束时尝试在原主机保存最多 24 个图片和 Markdown 引用，每个副本上限 16 MiB。历史会话首次查看时按需保存。副本按会话和轮次隔离，随会话删除而清除。没有副本的源码和下载文件按访问时的版本读取。正式交付附件继续使用按内容摘要保存的原副本。
- 用户点击本地 HTTP 预览链接后，原主机读取指定页面和有限数量的同源静态依赖。禁止自动重定向和转发凭据，不增开监听端口。客户端在隔离的 iframe 中展示，禁用表单提交、外部接口和实时连接。该预览不保证依赖后端或开发服务器热更新的页面完整运行。

### 会话人工请求

结构化会话从环境变量 `HARBOR_SESSION_ID` 获取身份。Agent 可用以下命令提交请求，提交后结束本轮，等待用户操作。

```sh
harbor session request --question '部署到哪里？' --choices '[{"question":"环境","options":["测试","预发"]}]'
harbor session request --replace '<requestId>' --question '需要核对哪个环境？'
harbor session request --review '已完成修改。请核对预览与测试结果。'
```

- `session.request` 仅接受本机 Unix CLI，参数为 `sessionId`、`kind`（`confirm` 或 `review`）、`text` 和可选的 `choices`、`replace`，返回 `requestId`。一次只显示一张待处理卡片。独立会话修订整张确认卡片。关联工作修订单题，多题逐项修订沿用 `task decision.revise`。
- 会话列表、详情及更新事件中的 `interaction` 为当前卡片。原生工具授权优先，继续走 `agent.approve`。确认、讨论和验收都不能代替工具授权。
- `session.respond` 仅接受已授权工作台的 WebSocket 请求，含 `sessionId`、`requestId`、`action`、可选 `note` 和 `selections`。选项按题目顺序提交零起始下标或自定义文本。`discuss` 只读追问并保留问题，`confirm` 确认后继续，`reject` 必须附修改意见，`accept` 通过验收，不执行 Git 操作。阶段检查点只接受确认或提出修改意见。旧版本及重复提交会被拒绝。
- 独立会话请求保存在 `session_interactions`，重启可以恢复未处理请求。删除会话时清理记录。关联工作从同一份会话工作记录生成卡片，兼容旧的提问与交付命令。验收通过只在任务文档留下完成操作，不将卡片、答案或交付材料复制到任务。

### 会话消息队列

工作台通过 WebSocket 调用 `agent.queue`，按 `sessionId` 路由到所属节点。动作 `list` 返回 `version`、当前轮次起始序号 `turn`、`items`，以及可选的 `paused` 和 `sending`。写操作必须携带读到的版本，冲突后重新读取。

- `add` 追加正文和本会话附件引用。`edit`、`delete`、`move` 用消息 `id` 定位，移动目标 `to` 从零开始。
- `insert` 携带 `turn`，将新消息或指定队列项移至队首并请求中断。确认当前轮次结束后再发送，入队成功只表示消息已保存。
- `pause` 暂停后续发送，`resume` 在核对任务关联后继续。送达未知时先核对历史，避免重复操作。
