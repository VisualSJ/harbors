# 系统总体逻辑架构 (System Overview)

本文描述 **Harbors** 的总体目标、四层逻辑架构以及核心运行时序流。业务对象与状态归属见[模块职责](module-responsibilities.md)。层级间的物理目录隔离与静态依赖规则见 [module-boundaries.md](./module-boundaries.md)。

---

## 1. 核心目标与三层产品能力

1. **后台无界面命令行管理服务器（类 `tmux server`）**
   - 作为独立后台守护进程（`server`）常驻运行，持有所有受管 PTY 进程、Git Worktree 隔离工作区与会话持久化状态；客户端关闭、崩溃或刷新不影响后台 Agent 持续运行。
   - 可信组合入口注册 [Session 类型与 Runtime](../adr/ADR-0008-session-lifecycle.md)。会话服务在服务端协调生命周期并计算可执行操作。普通终端中切换 CLI 只改变探测结果。归档保留本地历史，恢复不启动进程，确认删除仅清除指定记录与事件。
2. **协议驱动的多终端前端与零信任多 Hub 统一接入**
   - 前端界面与命令行客户端均不直接操作底层终端或本地数据库，统一通过本地 Unix Socket 或经由 **`hub/` 前端网页与盲交换网关（[ADR-0019](../adr/ADR-0019-unified-multi-hub-e2ee-gateway.md)）** 的 WebSocket 与后台服务器通信，结合服务端无头终端快照实现秒级 `attach` 与断线无损恢复。
   - 全系统收敛为唯一的 `Frontend ──► Hub ◄── Backends` 拓扑：电脑默认在 `127.0.0.1` 运行内嵌 `Hub`（离线保底），可一键开启局域网共享（可选 fail-closed 本地 TLS），并可同时并发连接多台外部局域网/公网云服务器 `Hub`（按 `nodeId` 全局唯一身份去重并自动择优最低 RTT 路径通信）；全链路采用同构应用层端到端加密（E2EE v2，`#pair` 锚点零知识一次性配对 + 双向 6 位 SAS 公钥短码核验 + transcript 绑定逐帧 AEAD 防重放；**注：原 `/integrity-manifest.json` 方案已按 [ADR-0019](../adr/ADR-0019-unified-multi-hub-e2ee-gateway.md) 演进移除，现由生产构建期 SHA-384 SRI、独立可信前端与 Ed25519 签名 `release-manifest.json` 替代**），无需手动签发或安装自签 `Harbors.crt` 根证书。已配对手机和电脑均代表本人，可以管理目标主机及其连接、插件和自启。
   - 工作台按[内置插件契约](./module-boundaries.md#内置工作台插件)装配纯粹单会话专注视图：主工作区永远全宽呈现当前选中的那 1 条 Agent 对话或持久终端（无内置 Diff 面板、无多会话标签栏、无左右分屏）；远端配对主机离线时不弹全局告警横幅，仅在主机徽标和设备状态区以灰点标示并在点入离线会话时就近提示只读。
3. **自动识别 Agent 并提供原生 Agent App 体验**
   - 后台服务器采用双轨机制（结构化协议适配优先 + PTY 进程/Hook 被动探测），将异构 CLI Agent（Claude Code、Codex、Antigravity、ACP 等）归一化为统一的 `AgentEvent` 流，驱动前端原生聊天、Tool Call 卡片与权限审批交互。

---

## 2. 四层逻辑架构图

```mermaid
flowchart TD
    subgraph L3["L3 客户端与展现层 (CLI & Frontend)"]
        CLI["harbor CLI (命令行管理 / attach / --json)"]
        WebUI["Frontend App (纯粹单会话专注视图: Agent Native Chat + xterm.js 终端)"]
    end

    subgraph L2["L2 统一通信协议层 (Protocol & Transport)"]
        Transport["传输层: Unix Socket / Named Pipe + WebSocket"]
        ControlPlane["控制面: JSON-RPC 2.0 (Session / Worktree / AgentEvent / Approval)"]
        DataPlane["数据面: Binary Frame (PTY_DATA / PTY_WRITE / FENCED_WRITE / RESIZE)"]
    end

    subgraph L1["L1 后台守护服务与业务编排 (harbor-daemon)"]
        Gateway["RPC Router & Connection Hub (鉴权 / 订阅分发 / 背压)"]
        CoreDomain["Core Services (Session 状态机 / Worktree / EventBus / SQLite)"]
        TermEngine["PTY Engine (Native PTY + Headless VT 快照 + fg_pgid 探测)"]
        AgentEngine["Agent Adapters (Structured 适配器 + 进程/Hook 探测 + 事件归一化)"]
    end

    subgraph L0["L0 宿主操作系统与外部进程"]
        OS["OS PTY / ConPTY + Git Worktrees + 文件系统"]
        CLIs["异构 Agent CLI (claude / codex / gemini / 任意 shell)"]
    end

    CLI --> Transport
    WebUI --> Transport
    Transport --> ControlPlane
    Transport --> DataPlane
    ControlPlane --> Gateway
    DataPlane --> Gateway

    Gateway --> CoreDomain
    Gateway --> TermEngine
    Gateway --> AgentEngine

    TermEngine --> OS
    AgentEngine --> CLIs
    TermEngine --> CLIs
    CoreDomain --> OS
```

---

## 3. 核心运行时序

### 3.1 终端 Attach 与断线无损恢复

```mermaid
sequenceDiagram
    participant UI as Frontend (xterm.js)
    participant Srv as server (harbor-daemon)
    participant VT as Headless VT Emulator
    participant PTY as OS PTY Process

    UI->>Srv: RPC terminal.attach(sessionId, cols, rows)
    Srv->>VT: snapshot() 获取当前完整屏幕序列化与 seq
    VT-->>Srv: { snapshotAnsi, seq: 1042 }
    Srv-->>UI: RPC Result { snapshotAnsi, seq: 1042 }
    Note over UI: 写入快照立即恢复当前画面，无需重放全量历史
    PTY->>Srv: 原始终端输出字节
    Srv->>VT: write(bytes) -> seq: 1043
    Srv-->>UI: Binary Frame PTY_DATA(sessionId, seq: 1043, bytes)
    UI->>Srv: Binary Frame PTY_WRITE(sessionId, keystrokes)
    Srv->>PTY: write(keystrokes)
```

### 3.2 Agent 识别与“终端 / 原生 App”双轨驱动

```mermaid
sequenceDiagram
    participant User as 用户 / Frontend UI
    participant Srv as server (harbor-daemon)
    participant Adapt as agent-adapters
    participant CLI as Agent CLI

    alt Track A: 结构化原生会话 (免弹窗懒启动 Structured Mode)
        User->>Srv: RPC agent.create(workspaceId, agent: "claude", lazy: true)
        Srv-->>User: 立即返回空白可输入会话 (底栏可前置改引擎/模型，零进程开销)
        User->>Srv: RPC agent.sendTurn(sessionId, 首条提问)
        Srv->>Adapt: spawnStructured(cwd, launch.model) 按需拉起子进程
        Adapt->>CLI: 启动结构化子进程 (stream-json / JSONL / ACP)
        CLI-->>Adapt: 输出工具调用与权限审批事件
        Adapt-->>Srv: 归一化为标准 AgentEvent(approval.requested)
        Srv->>Srv: 事务保存事件与会话状态
        Srv-->>User: 更新有效待办数，订阅者收到审批内容
        User->>Srv: RPC agent.approve(requestId, "allow")
        Srv->>Adapt: resolveApproval(requestId, "allow")
        Adapt->>CLI: 回写审批决策
    else Track B: 自由终端被动探测 (Passive Terminal Hint)
        User->>Srv: 在 PTY 终端中手动运行 CLI Agent
        Srv->>Adapt: 传入纯进程快照 (ForegroundProcessSnapshot) 与 Hook 信号
        Adapt-->>Srv: 发出 agent.detected 与 session.status 事件
        Srv-->>User: 仅在第二栏终端行更新只读 CLI 提示（不切视图、不拦按键）
    end
```

---

### 3.3 本地工作历史

工作台首连加载会话和待办摘要，按可见面板订阅正文。Bot 对话与普通 Chat 共用状态层。归档和会话详情可单独查询本地记录，无需挂接 PTY。切 Tab 或关闭最后一个使用者时释放实时订阅。重新可见时用连续游标补齐。详情见 [历史恢复协议](../protocol/wire-protocol.md#6-历史页与实时流)。

### 3.4 Bot、Worker 与个人任务看板

Bot 与项目会话均独立于后台子进程生命周期：点击「新建对话」免弹窗立即创建空白结构化会话（记住上次选择的引擎与模型，支持在输入底栏前置切换），首次发消息时才懒启动引擎并自动生成标题；空闲超时的可续聊进程由后台自动回收内存并在下次发消息时无感唤醒（界面隐藏 `structured / pty` 协议模式开关及手动「休眠 / 保活」按钮，统一呈现为 `待处理 / 运行中 / 空闲 / 已结束（只读）` 极简四态）。需要接续本机终端聊过的历史对话时，仅在点击「接续本机 CLI 会话」弹窗时按需执行一次 `agent.listExternal` 扫描。首条消息和后续消息共用原生发送逻辑，平台不强插任务交付或验收仪式提示词。旧会话迁移、归档保护与恢复规则见 [ADR-0004](../adr/ADR-0004-session-process-decoupling.md) 与 [ADR-0012](../adr/ADR-0012-bot-conversations.md)。

结构化会话保持 100% 原厂优先体验：会话内唯一的特殊阻塞卡片是适配器原生工具权限审批（`agent.approve`），一切提问与方案确认均通过原生对话消息完成，不设立平台自造确认卡片。Bot 可在已登记项目或关联 Git Worktree 中按需派发结构化或 PTY Worker：

- `SessionRecord.status` 表示本会话进程状态。Bot 会话的 `execution` 汇总所属 Worker 运行状态、待审批数、在途回报和待核实的未知派发。
- Worker 结果通过持久化 `outbox` 回报给原发起 Bot 会话；父会话空闲或休眠时自动唤醒送达，忙碌或等待工具授权时暂缓，父会话显式中断后丢弃旧轮次迟到通知。

任务看板（`core/task` + `frontend/feature-task`）是架在核心之上的可选扩展插件（核心层对它 100% 零感知）：

- 管理四态事项（`todo | in_progress | done | cancelled`）、Things 3 风格 7 个规划清单（`收件箱 / 今天 / 即将到来 / 随时 / 进行中 / 日志 / 循环任务`）、父子拆解与前置依赖无环 DAG，以及分离规则模板与确定性周期实例键的循环任务；支持在显式开启「共享个人任务账本」的本人多主力机间通过 SQLite HLC 增量日志实现离线全功能读写与在线自动合并，并各自维护本机私有的操作合并记录（`Local Merge Reflog`）以支持误混库一键断连物理剥离（[ADR-0018](../adr/ADR-0018-roaming-task-ledger-and-local-merge-reflog.md)）。
- 支持跨主机单向关联 `0..N` 条已有会话（`sessionIds[]`）以及可选指派给本机或远端已授权主机的 Bot（`assigneeBotId`）：仅当任务已显式启动或按规则触发、依赖满足且尚未绑定会话时，待同步事务提交后，严格由目标 Bot 所属主机（或经确定性 `reservedSessionId` 幂等保护）在该 Bot 下**新建至多 1 段 100% 纯净的普通原生对话**（目标远端主机离线时挂起提示 `等待 <主机> 在线后启动`）；看板卡片只读镜像跨机关联会话的原生状态（`运行中 / 待授权 / 空闲 + 最新回复摘要预览`）并提供一键跳转链接，由人在看板勾选完成以解除下游阻塞。未启动的下游任务仍保留为草稿。停用 `task` 或停用 `bot` 后，另一方均零报错独立运行。

## 4. 相关文档
- 层级物理隔离与模块单向 DAG 规则：[module-boundaries.md](./module-boundaries.md)
- 运行时磁盘布局与安全边界：[runtime-layout.md](./runtime-layout.md)
- 双平面协议规范：[wire-protocol.md](../protocol/wire-protocol.md)
- 统一 Agent 事件模型：[agent-event-schema.md](../protocol/agent-event-schema.md)

## 5. 请求、事实和观测

工作台使用清单限定本地请求和事实订阅。守护进程保留 JSON-RPC、Core EventBus、按会话的 Agent 事件流与独立 PTY 数据通道。请求只回复调用者。领域提交后，分发器逐个连接检查授权和订阅，隔离监听器、编码和发送错误。可选的 trace 贯穿调用边界，诊断通过本机权限检查后独立增量读取。详见 [ADR-0011](../adr/ADR-0011-messages-and-diagnostics.md) 和 [开发者指南](../guides/contributing/messages-and-diagnostics.md)。

### 原生权限边界与零注入项目会话

项目会话与项目 Worker 除了将工作目录（`cwd`）指向目标项目或 Git Worktree 外，做到 **100% 零提示词/零记忆拼接与零后缀剥离**，也不包裹平台侧 `sandbox-exec` 只读命令沙箱；项目规范与本地记忆完全交由代码仓自身文件（`AGENTS.md` / `CLAUDE.md` 等）与底层原生 Agent 原厂机制管理，文件读写与命令执行安全统一回归各引擎原厂多档权限模式直通（`plan` / `default` / `accept-edits` / `auto` / `bypass (Turbo)`）与原生工具授权卡。新建会话按极简直觉规则带出初始档位（同机同引擎项目 Worker 沿用父会话当前档位、跨引擎取主机全局默认，跨 Bot 委派直接采用目标 Bot 自身默认配置与权限档位，无跨引擎比大小或天花板封顶锁），人在桌面、已配对手机与跨机工作台均可随时在任意会话底栏或全局/Bot 设置中自由修改权限；服务端控制面仅拦截后台受管 Agent 子进程自身（禁止项目 Worker 套娃派发孙子 Worker，禁止任何受管 Agent 进程自批/代批 `agent.approve` 或调用配置/管理接口）。

### Bot 长期记忆与一跳协同边界

Harbors 仅维护 **Bot 记忆**：每个 Bot 在独立 `homePath` 下持有透明的 `SOUL.md`（角色人格）与 `MEMORY.md` / `memory/*.md`（长期记忆与专题笔记），由 `core/bot` 按变更频率拼装同步为该目录的 `AGENTS.md` / `CLAUDE.md` / `GEMINI.md`（仅含身份头、一页式 `harbor` 编排速查表、一句未预期目录改动冲突先提醒确认的自然提示，以及人格/记忆索引，绝不含任何任务系统指令）。

- **同主机项目自治**：Bot 只能在**自己所在的主机**上发现并派发项目 Worker。
- **一跳 Bot 指挥 Bot（同机与跨机）**：父 Bot 会话可通过 `worker.start`（或已配对在线主机的 `op: 'delegate'`）向同主机或远端主机上的目标 Bot 发起 **1 跳** 委派，创建或续派目标 Bot 下的子会话（携带 `delegatedFrom` 来源标识）。已被委派的子 Bot 会话可在其本机派发项目 Worker，**严禁二次向第三个 Bot 转包委派**；跨机断线期间远端子 Bot 继续自治运行，父侧标为“远端离线待核实”，重连后先核实状态再同步结果，绝不重复重发。
- **人工直接介入边界**：子会话存在在途未结项派发（如 `waiting_approval` / `waiting_input` / `running`）时，人工代批权限或代发消息协助解卡，该轮结束后仍照常向父会话回传结果；子会话无在途派发（空闲）时，人工直接发消息属于 1v1 原生续聊，不新建派发记录，也不触发唤醒父 Bot 会话。

### 会话队列与草稿

节点在 SQLite 的 `session_queues` 按会话保存待发送消息、版本和发送状态。发送前重新检查会话状态、轮次及待决工具审批，复用普通发送路径。重启时未获确认的发送标为未知，暂停等待用户核对。待发送附件保留至消息离开队列，删除会话同步删除队列。

浏览器按连接来源和会话 ID（含远端节点）将文字草稿保存在 localStorage。附件不写入草稿。发送或入队获确认后只清除对应的原文。
