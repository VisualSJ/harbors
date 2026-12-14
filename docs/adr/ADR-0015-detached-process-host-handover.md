# ADR-0015：独立 process-host Sidecar、热交接与重启中断 UX

- **状态**: Accepted
- **日期**: 2026-12-14
- **关联文档**: [module-boundaries.md](../architecture/module-boundaries.md)、[runtime-layout.md](../architecture/runtime-layout.md)

---

## 1. 背景与问题

在单进程 Daemon 架构下，`harbor daemon stop` 或升级重启 `harbor` 会随控制面一起杀死所有在运行的 Agent CLI 子进程（Antigravity/Claude/ACP/Codex）与交互式 PTY。即使事后能通过 `markStaleSessionsExited()` 在数据库层面将孤立会话兜底为 `dormant`/`exited`，用户也会遭遇两类体验断层：

1. **热重启丢失现场**：升级 Daemon 时不得不打断所有活跃对话或待审批工具调用；
2. **真的发生硬重启（如机器重启）时前端状态不够明确**：活跃轮次被服务端标记为 `dormant`/`exited` 后，旧 Tool Spinner 可能持续旋转、徽章仅写模糊的 `已中断`，且没有一键让 Agent 续跑的入口。

## 2. 架构决策

我们同时落地 **两层互补方案**：

### 2.1 方案一：中断轮次 UX（硬重启 / Sidecar 失效兜底）
- `core/session` (`markStaleSessionsExited`) 区分重建前处于活跃态（非 `idle`/`dormant`/`exited`/`error`）与空闲态的会话，为前者写入明确事件理由 `'Daemon restarted; session hibernated'` / `'Daemon restarted; session ended'`。
- 前端 Reducer (`agent-reducer.ts`) 为 `AgentTurnModel` 增加 `interruptedByRestart` 标记，并在轮次转为 `interrupted`/`failed` 时收敛所有仍为 `running` 的工具调用为 `failed`，彻底停止 ToolActivityRun 旋转提示。
- 聊天界面（`TurnView` / `AgentChatPane`）在最后一条因重启中断且允许继续发送的轮次展示「因服务重启中断 / Interrupted by restart」提示徽章，并提供轻量次级按钮「继续生成 / Continue」。

### 2.2 方案二：轻量 Detached `process-host` Sidecar（热升级零中断交接）
- **L0 契约抽象（`contracts/ports/internal/process-host-port.ts`）**：定义零业务依赖的 `IProcessHostClient` 与 `IHostedProcess` 接口。所有适配器和 PTY 运行时在未注入 `processHost` 时保持本地直 spawn 回退，确保隔离单元测试轻量无副作用。
- **L3 极薄托管 Sidecar（`server/process-host/`，独立入口 `server/dist/process-host.js`）**：
  - 完全不含业务逻辑（不依赖 SQLite、core、agent-adapters、前端）。
  - 独立脱离守护进程会话运行，监听受限目录 `$HARBOR_HOME/run/process-host.sock`（复用 `daemon.token` 鉴权与原子发布的 Socket 发布器）及 `process-host.pid`。
  - 统一承载 `pipe` 与 `pty` 子进程；为每个进程维护 4 MiB 有界环形缓冲与单调递增 `seq`，并在换行边界切分 pipe 块以便适配器在每行解析后推进 `ackSeq` 断点。
  - 支持单一控制权认证（`hello { claimController: true }` 无痛顶替旧控制器）与协议检查点 `meta` 持久化（如 ACP `acpSessionId`、`turnId`、`rpcIdCounter`、`pendingApprovals`）。
- **优雅交接生命周期**：
  - 执行 `harbor daemon restart` 或 `harbor daemon stop --preserve` 调用 `prepareHandover` 并各自 `detach` 在运行实例，**保留 `process-host` 与全部子进程**；
  - 新 Daemon 启动时优先连接 `process-host`，在 `markStaleSessionsExited()` 执行前完成结构化会话（含未决审批与未确认增量输出）与 PTY（重放缓冲输出至 `@xterm/headless`）的原地重附，随后跳过活跃会话的兜底终止，也不误杀正在运行 Task；
  - 执行 `harbor daemon stop`（兼容 `--all`） 或测试显式清理时才终止全部受管子进程并关闭 `process-host`；`startHarborDaemon()` 编程调用默认采用 `'inline'` 进程内托管，保证测试无残留进程。

## 3. 取舍与边界
- **只交接本地控制面**：外部连接（WebSocket / Unix 客户端）按既有重连协议重连新 Daemon 并订阅 SQLite 事件流。
- **单向 DAG 门禁**：`server/process-host/` 仅允许依赖 `contracts`、`pty/process-spawn`（复用底层 Python PTY Bridge，不重复造轮子）及同层 `auth`/`socket-publisher`，严禁引入 `core/` 或 `agent-adapters/`，并通过 `.dependency-cruiser.cjs` 机器强制校验。
