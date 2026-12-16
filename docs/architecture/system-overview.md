# 系统总体逻辑架构 (System Overview)

本文描述 **Harbors** 的总体目标、四层逻辑架构以及核心运行时序流。层级间的物理目录隔离与静态依赖规则见 [module-boundaries.md](./module-boundaries.md)。

---

## 1. 核心目标与三层产品能力

1. **后台无界面命令行管理服务器（类 `tmux server`）**
   - 作为独立后台守护进程（`server`）常驻运行，持有所有受管 PTY 进程、Git Worktree 隔离工作区与会话持久化状态；客户端关闭、崩溃或刷新不影响后台 Agent 持续运行。
   - 可信组合入口注册 [Session 类型与 Runtime](../adr/ADR-0008-session-lifecycle.md)。会话服务在服务端协调生命周期并计算可执行操作。普通终端中切换 CLI 只改变探测结果。归档保留本地历史，恢复不启动进程，确认删除仅清除指定记录与事件。
2. **协议驱动的多终端前端**
   - 前端界面与命令行客户端均不直接操作底层终端或本地数据库，统一通过本地 Unix Socket / WebSocket 与后台服务器通信，结合服务端无头终端快照实现秒级 `attach` 与断线无损恢复。
   - 电脑显式启用[局域网访问](../adr/ADR-0009-lan-access.md)后，独立 HTTPS 入口只提供生产构建、同源配对和受控工作区图片。浏览器经本机批准，通过同源 WSS 进入同一个分发器。设备授权由服务端确定，管理通知保留在本机。每个浏览器独立维护工作台和草稿，终端控制权按连接分配。
   - 工作台按[内置插件契约](./module-boundaries.md#内置工作台插件)装配工作区工具。Chat、Terminal 和 Diff 在同一布局中按实例绑定项目或会话。移动和关闭面板不改变后台会话生命周期。
3. **自动识别 Agent 并提供原生 Agent App 体验**
   - 后台服务器采用双轨机制（结构化协议适配优先 + PTY 进程/Hook 探测兜底），将异构 CLI Agent（Claude Code、Codex、ACP 等）归一化为统一的 `AgentEvent` 流，驱动前端原生聊天、Tool Call 卡片、Diff 审阅与权限审批交互。

---

## 2. 四层逻辑架构图

```mermaid
flowchart TD
    subgraph L3["L3 客户端与展现层 (CLI & Frontend)"]
        CLI["harbor CLI (命令行管理 / attach / --json)"]
        WebUI["Frontend App (xterm.js 多终端 + Agent Native UI + Diff)"]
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

    alt Track A: 结构化原生会话 (Structured Mode)
        User->>Srv: RPC agent.create(workspaceId, agent: "claude")
        Srv->>Adapt: spawnStructured(cwd, env)
        Adapt->>CLI: 启动结构化子进程 (stream-json / JSONL / ACP)
        CLI-->>Adapt: 输出工具调用与权限审批事件
        Adapt-->>Srv: 归一化为标准 AgentEvent(approval.requested)
        Srv->>Srv: 事务保存事件与会话状态
        Srv-->>User: 更新有效待办数，订阅者收到审批内容
        User->>Srv: RPC agent.approve(requestId, "allow")
        Srv->>Adapt: resolveApproval(requestId, "allow")
        Adapt->>CLI: 回写审批决策
    else Track B: 自由终端感知兜底 (Observed PTY Mode)
        User->>Srv: 在 PTY 终端中手动运行 CLI Agent
        Srv->>Adapt: 传入纯进程快照 (ForegroundProcessSnapshot) 与 Hook 信号
        Adapt-->>Srv: 发出 agent.detected 与 session.status 事件
        Srv-->>User: 更新原生侧边栏状态灯、通知与快捷操作栏
    end
```

---

### 3.3 本地工作历史

工作台首连加载会话和待办摘要，按可见面板订阅正文。Bot 对话与普通 Chat 共用状态层。归档和会话详情可单独查询本地记录，无需挂接 PTY。切 Tab 或关闭最后一个使用者时释放实时订阅。重新可见时用连续游标补齐。详情见 [历史恢复协议](../protocol/wire-protocol.md#6-历史页与实时流)。

### 3.4 任务与 Bot

Bot 独立于进程和会话，允许零到多个会话。新建对话时保存引擎和启动配置，首次发消息时加载角色指令并启动引擎。首条消息和后续消息共用发送逻辑。旧会话迁移、归档保护与恢复规则见 [ADR-0012](../adr/ADR-0012-bot-conversations.md)。

任务管理目标、依赖、会话关联和操作历史。纯手工任务无需 Bot。人工跟进可转交本机 Bot，任务服务在同一次版本校验和写入中更新执行人、项目及排队状态。已取消的子任务不再隐式阻塞父任务，显式依赖仍需完成或解除。结构化会话独立支持待确认、待授权和待验收。关联后任务中心显示会话的待办和交付预览，通过原会话处理。手工交付仍在任务详情验收。留言只记入操作历史。

任务详情与原会话通过任务插件复用同一个交付组件，按主机、任务编号和交付版本读取材料。只有原提交会话展示关联任务的验收操作。原生会话请求通过 `session.respond` 处理。旧节点缺少请求时，按关联会话和提交记录核对归属，从当前任务恢复卡片并通过带任务版本的 `task.change` 处理。两条提交路径互斥，出现失败不自动切换接口重试。

- `SessionRecord.status` 表示运行时状态，`interaction` 表示当前确认或验收卡片。适配器的工具授权优先显示。会话整体执行状态 `execution` 同时考虑 Worker、未回报结果和待核实的异常。
- 会话闲置不代表完成。跟踪中的普通任务没有待处理请求且执行已停止时显示待推进。仅查看、留言、关联或切换不会唤起 Bot。
- `core/task` 保存四态任务文档，合并校验父子关系与前置依赖环路。`core/linked-work` 通过会话存储接口保存阶段、运行、决定和交付版本。同一会话只有一个当前目标，一个目标可由同一 Bot 的多个会话接续处理。
- Bot 插件驱动调度器，只消费已入队的工作。打回或确认后的续跑由关联工作服务核对依赖和会话状态后发送。重启时核对未结束的工作，不自动重放结果不明的指令。详见[任务协议](../protocol/wire-protocol.md#任务管理)。

## 4. 相关文档
- 层级物理隔离与模块单向 DAG 规则：[module-boundaries.md](./module-boundaries.md)
- 运行时磁盘布局与安全边界：[runtime-layout.md](./runtime-layout.md)
- 双平面协议规范：[wire-protocol.md](../protocol/wire-protocol.md)
- 统一 Agent 事件模型：[agent-event-schema.md](../protocol/agent-event-schema.md)

## 5. 请求、事实和观测

工作台使用清单限定本地请求和事实订阅。守护进程保留 JSON-RPC、Core EventBus、按会话的 Agent 事件流与独立 PTY 数据通道。请求只回复调用者。领域提交后，分发器逐个连接检查授权和订阅，隔离监听器、编码和发送错误。可选的 trace 贯穿调用边界，诊断通过本机权限检查后独立增量读取。详见 [ADR-0011](../adr/ADR-0011-messages-and-diagnostics.md) 和 [开发者指南](../guides/messages-and-diagnostics.md)。

### 交付与主分支保护

关联工作服务校验交付报告，通过 TaskExecutor 读取 Git 材料和执行用户确认的本地快进。只读查看材料不调度 Bot。待验收期间拒绝关联 Bot 会话创建或继续派发 Worker。macOS 上，内置结构化适配器和 Bot 创建的 PTY Worker 在进程启动时通过 sandbox-exec 限制已登记 Git 主目录的写入，保留外部 worktree 开发所需的对象、分支和工作树元数据权限。新增项目应重启已有 Agent 进程以刷新目录范围。其他系统、自定义插件、进程外服务及远端推送不在此文件保护范围内。客户端声明的身份沿用本地可信模型，不能用于对抗恶意同用户进程。

### 验收材料的存储

新提交在 SQLite 的 task_deliveries 表中以任务编号和提交时版本号保存清单。任务行与清单在同一事务更新，任务行仅保存当前版本号，动态追加摘要。旧版内嵌报告仍可读。附件由 CLI 上传，按内容摘要放在 data/task-artifacts 下的任务专属目录，删除任务时清理。Git 交付用 refs/harbors/deliveries 下的引用保留提交，以基线和提交号按需查询文件与差异，当前不自动回收该引用。多文件交付不生成全量补丁。网页记录地址，待验收期间关联会话受休眠保护，服务自行退出或机器重启后无法保证地址可用。

## Project Memory

`core/project-memory` 只依赖契约和 Node 标准库。守护进程在组合层解析实际任务或项目会话的 workspace，Worker 按自身工作区解析。没有项目绑定的 Bot 不从 Bot Home 推测项目。通过 AgentSupervisor 回调在新建和后续轮次注入相关 Markdown；事件桥剥离适配器专用后缀后才记录用户原文。切换任务不额外启动会话。项目经验只作参考，授权、实时核验和任务门禁保持不变。

身份使用 Git 公共目录真实路径，非 Git 目录使用登记根目录。缓存只复用 Git 发现结果，检查工作树指针和仓库配置。目录名末尾为 SHA-256 前 12 位，同路径不同 origin 另加摘要。项目配置只保存规范化远端的摘要。主体是 MEMORY.md 和 memory/*.md，.memory.json 记录自动条目的指纹、来源和开关。守护进程在单次同步操作中核对版本和原子替换，手工编辑与删除优先。注销 workspace 不触及这些文件。

### 会话队列与草稿

节点在 SQLite 的 `session_queues` 按会话保存待发送消息、版本和发送状态。发送前重新检查会话、轮次、任务关联、审批及交互，复用普通发送路径。重启时未获确认的发送标为未知，暂停等待用户核对。待发送附件保留至消息离开队列，删除会话同步删除队列。

任务只在用户停止标记与被中断的轮次匹配时结束本次执行并回到跟踪状态。保留原会话与未决事项。异常退出、结果未知和重启恢复沿用各自的处理路径。

浏览器按连接来源和会话 ID（含远端节点）将文字草稿保存在 localStorage。附件不写入草稿。发送或入队获确认后只清除对应的原文。
