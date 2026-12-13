# ADR-0002: 自建类 tmux 后台守护服务器并内置 Headless VT 快照

- **状态**: Accepted
- **日期**: 2026-12-12
- **相关文档**: [system-overview.md](../architecture/system-overview.md), [wire-protocol.md](../protocol/wire-protocol.md), [runtime-layout.md](../architecture/runtime-layout.md)

## 1. 背景与问题 (Context)
我们需要一个类似 `tmux server` 的隐藏后台服务，既能保证终端与 Agent 进程在前端关闭/刷新后持续存活，又能通过统一协议驱动自定义多端前端渲染与 Agent 状态感知。核心技术抉择在于：底层直接包装外部 `tmux` 进程，还是模仿 `tmux` 的架构思想自建 PTY 守护进程。

## 2. 备选方案 (Options Considered)
- **方案 A：直接以 `tmux`（独立 socket `tmux -L harbors`）作为唯一后端**
  - 优点：会话持久化与多端挂载开箱即用，MVP 启动最快。
  - 缺点：不支持原生 Windows；GUI 前端集成 `tmux -CC` / `capture-pane` 易出现快捷键/剪贴板割裂、流控背压难以精细控制、嵌套 `tmux` 体验差，且难以在写入前执行前台进程组围栏校验。
- **方案 B：抽象 `IPtyBackend` 端口，自建后台守护服务（持有原生 PTY + 服务端 Headless VT 快照）**
  - 优点：完全掌控二进制字节流、背压流控、`fg_pgid` 围栏写入、跨平台兼容（macOS / Linux / Windows ConPTY）及结构化事件融合；同时因端口抽象，仍可按需提供可选的 `tmux` 适配实现。
  - 缺点：需要自行实现服务端 Headless VT 仿真与 Unix Socket 原子发布协议。

## 3. 决策结论 (Decision)
采用 **方案 B**：
1. 后台 `server` 以无界面守护进程模式运行，持有所有受管 PTY 会话、Worktree 状态与 SQLite 持久化记录。
2. 在 `pty/vt-emulator/` 中内置服务端无头终端仿真器（`@xterm/headless` + `SerializeAddon`），客户端 `attach` 时先返回序列化快照与 `seq`，再无缝衔接实时二进制流。
3. 在 `pty/process-spawn/` 后抽象底层孵化实现：MVP 阶段先采用 `node-pty` 快速落地，协议层提前预留二进制帧与 `PTY_FENCED_WRITE`，为后续平滑下沉至独立 Rust `pty-host`（支持 Daemon 无损热交接）留出零破坏升级通道。

## 4. 影响与代价 (Consequences)
- **正向收益**：同时获得 `tmux` 级别的会话持久性与现代桌面/Web 前端原生级渲染与控制能力。
- **已知代价**：需严格处理 Unix Socket 并发发布竞态与高吞吐输出背压。
- **缓解措施**：在 `server/socket-publisher/` 落地原子 `bind .p -> link -> probe -> rename` 发布协议，并在 `pty/flow-control/` 强制实施有界队列与 `pause/resume` 流控。
