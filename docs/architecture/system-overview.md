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

**设计原则**：会话是任务系统的执行单元。任务系统管理目标、依赖、决策、调度与验收。会话负责协调主 Agent 和本次工作所属的 Worker，统一对外报告执行状态、等待原因和需要用户处理的入口。

- 主 Agent 结束一轮后，只要还有 Worker 在执行、结果待回报，或主 Agent 尚未处理完回报，会话就不能对外报告闲置。多个 Worker 并行时，按全部相关派发判断。
- 需要审批、补充输入或核对异常时，会话应说明阻塞原因。休眠或重启不能清除未处理的工作，结果不明时不得推断已完成。
- 闲置只表示会话内部工作已结束。任务是否交付、验收或继续推进，由任务系统根据任务记录判断。仅跟踪的会话不会因闲置而自动启动。

**状态读取**：`SessionRecord.status` 供运行时判断进程能否接收回报、休眠或唤醒。会话列表、CLI 和任务调度使用整体执行状态 `execution`。主进程可以休眠，同时会话仍有工作。任务通过 `TaskExecutor.execution` 核对关联会话，未处理的回报也会阻止交付。

任务与执行会话分别持久化。`tracking` 表示持续跟踪，调度器只消费 `queued`。同一会话只有一个当前目标，一个目标允许同一 Bot 的多个会话接续工作。切换时旧目标解除关联与新目标关联原子提交。归档会话后保留历史引用，RPC 拒绝来自归档会话的写入。阶段、待决事项和 Worker 引用记录在任务中，不构成任务依赖图的边。跟踪目标通过提交进入验收。打回及聊天最终确认保存原会话续跑意图，调度器核对依赖与会话整体状态后发送。已认领但未确认的指令不自动重发。Worker 回传启动的负责人轮次也计入任务运行记录。会话不自动同步全文。

Core 的 task 模块在本地 SQLite 的 tasks 表中保存目标、依赖、计划、状态、历史及每次执行记录。父任务等待子任务，前置依赖等待验收，两种关系合并校验环路。拆分方案和任务组启动各自在一个事务中提交。守护进程装配 TaskExecutor，将每次工作交给负责人 Bot 的独立对话。Bot 负责 Worker 与 Worktree 决策。调度器限制并发并在重启后核对遗留状态。详见[任务协议](../protocol/wire-protocol.md#任务管理)。

## 4. 相关文档
- 层级物理隔离与模块单向 DAG 规则：[module-boundaries.md](./module-boundaries.md)
- 运行时磁盘布局与安全边界：[runtime-layout.md](./runtime-layout.md)
- 双平面协议规范：[wire-protocol.md](../protocol/wire-protocol.md)
- 统一 Agent 事件模型：[agent-event-schema.md](../protocol/agent-event-schema.md)

## 5. 请求、事实和观测

工作台使用清单限定本地请求和事实订阅。守护进程保留 JSON-RPC、Core EventBus、按会话的 Agent 事件流与独立 PTY 数据通道。请求只回复调用者。领域提交后，分发器逐个连接检查授权和订阅，隔离监听器、编码和发送错误。可选的 trace 贯穿调用边界，诊断通过本机权限检查后独立增量读取。详见 [ADR-0011](../adr/ADR-0011-messages-and-diagnostics.md) 和 [开发者指南](../guides/messages-and-diagnostics.md)。

### 交付与主分支保护

任务服务校验交付报告，通过 TaskExecutor 读取 Git 材料和执行用户确认的本地快进。只读查看材料不调度 Bot。待验收期间拒绝关联 Bot 会话创建或继续派发 Worker。macOS 上，内置结构化适配器和 Bot 创建的 PTY Worker 在进程启动时通过 sandbox-exec 限制已登记 Git 主目录的写入，保留外部 worktree 开发所需的对象、分支和工作树元数据权限。新增项目应重启已有 Agent 进程以刷新目录范围。其他系统、自定义插件、进程外服务及远端推送不在此文件保护范围内。客户端声明的身份沿用本地可信模型，不能用于对抗恶意同用户进程。

### 验收材料的存储

新提交在 SQLite 的 task_deliveries 表中以任务编号和提交时版本号保存清单。任务行与清单在同一事务更新，任务行仅保存当前版本号，动态追加摘要。旧版内嵌报告仍可读。附件由 CLI 上传，按内容摘要放在 data/task-artifacts 下的任务专属目录，删除任务时清理。Git 交付用 refs/harbors/deliveries 下的引用保留提交，以基线和提交号按需查询文件与差异，当前不自动回收该引用。多文件交付不生成全量补丁。网页记录地址，待验收期间关联会话受休眠保护，服务自行退出或机器重启后无法保证地址可用。

## Project Memory

`core/project-memory` 只依赖契约和 Node 标准库。守护进程在组合层解析实际任务或项目会话的 workspace，Worker 按自身工作区解析。没有项目绑定的 Bot 不从 Bot Home 推测项目。通过 AgentSupervisor 回调在新建和后续轮次注入相关 Markdown；事件桥剥离适配器专用后缀后才记录用户原文。切换任务不额外启动会话。项目经验只作参考，授权、实时核验和任务门禁保持不变。

身份使用 Git 公共目录真实路径，非 Git 目录使用登记根目录。缓存只复用 Git 发现结果，检查工作树指针和仓库配置。目录名末尾为 SHA-256 前 12 位，同路径不同 origin 另加摘要。项目配置只保存规范化远端的摘要。主体是 MEMORY.md 和 memory/*.md，.memory.json 记录自动条目的指纹、来源和开关。守护进程在单次同步操作中核对版本和原子替换，手工编辑与删除优先。注销 workspace 不触及这些文件。
