# Harbors 演进路线与里程碑 (Milestones)

本文定义项目从架构骨架到多 Agent 原生工作台的分阶段交付目标与完成验收标准（Definition of Done）。

---

## Phase 0：仓库骨架与架构门禁落地
**目标**：将单向模块依赖和物理隔离纳入架构验收。初始七包，后续由 [ADR-0019](../adr/ADR-0019-unified-multi-hub-e2ee-gateway.md) 增设独立 Hub。

- **交付物**：
  - 初始化 `pnpm-workspace.yaml` 与 7 个顶层隔离包（`contracts/`, `pty/`, `agent-adapters/`, `core/`, `server/`, `cli/`, `frontend/`）；
  - 配置 TypeScript Project References（`tsc -b`）与 `.dependency-cruiser.cjs` 静态边界检查；
  - 落地 `contracts/` v1 基础契约（`primitives`, `events`, `ports`, `wire`）。
- **验收标准 (DoD)**：
  - 任意人为制造的跨层引用（如 `pty` 引用 `agent-adapters`）或深层穿透 `internal/` 在 `pnpm check:arch` 中直接报错失败。

---

## Phase 1：类 `tmux` 后台命令行服务器 + 协议驱动多终端前端 (MVP)
**目标**：打通第 1 层与第 2 层完整闭环，替代日常多终端窗口切换。

- **交付物**：
  - `pty/`：基于 `python-pty-bridge`（macOS/Linux 依赖本机 Python 3 分配原生 PTY，支持窗口尺寸调整与 `fg_pgid` 探测）+ `pipe-fallback`（Windows 或缺失 `python3` 时自动降级为 Pipe 模式）结合 `@xterm/headless` + `SerializeAddon`，实现多 PTY 会话、快照序列化、背压流控与 `fg_pgid` 围栏写入；
  - `server/`：后台无界面守护进程、原子 Unix Socket 发布、`0o600` Token 鉴权、Unix Socket + WebSocket 双传输；
  - `cli/`：`harbor daemon start|stop|status` 与 `harbor term new|ls|attach|send`；
  - `frontend/` 使用 `xterm.js` 展示当前终端。多条终端在后台并行，第二栏切换。刷新后 1 秒内恢复当前画面。
- **验收标准 (DoD)**：
  - 关闭浏览器标签页后后台长耗时命令继续执行；重新打开页面自动恢复完整屏幕内容并无缝承接实时输出。

---

## Phase 2：Worktree 隔离 + 双轨 Agent 原生 App 体验
**目标**：打通第 3 层核心价值，实现“多 Worktree 并行 + 自动识别 Agent + 原生交互体验”。

- **交付物**：
  - `core/workspace/` & `core/storage/`：Git Worktree 创建、生命周期 Hooks、四重防误删后台清理、SQLite WAL 会话持久化与实时 Diff 查询；
  - `agent-adapters/`：落地 `process-detector`、`hook-bridge`、`generic-pty-adapter` 以及首批 1~2 个主力结构化适配器（如 `claude-adapter` / `codex-adapter` / `acp-adapter`）；
  - `frontend/` 展示原生对话、工具调用和行内审批。对话和终端从第二栏切换，主区聚焦一条会话。
- **验收标准 (DoD)**：
  - 可在 2 个以上隔离 Worktree 中同时运行受管 Agent，互不冲突；
  - 用户可在任一可信工作台处理原厂审批和查看工具返回的变更详情。终端内启动 CLI 后，侧栏能显示探测到的运行状态。

---

## Phase 3：高阶编排、原生桌面壳与工业级加固
**目标**：向生产级多 Agent 编排工作台演进。

- **交付物**：
  - **多 Agent 编排**。Bot 独立调度同机 Worker，通过一跳委派跨机协作。任务依赖图和调度由可选任务扩展管理。
  - **底层原生加固**：将 `pty/process-spawn/` 升级为独立 Rust `native/pty-host` 二进制，支持 Daemon 无损热升级交接与原生 Windows ConPTY 强化；
  - **桌面与远程形态**：按需以 Tauri/Electron 封装 `frontend/`，并通过独立零信任 `hub/` 前端网关层与应用层端到端加密（E2EE）统一局域网及跨公网多机/移动端接入（[ADR-0019](../adr/ADR-0019-unified-multi-hub-e2ee-gateway.md)）。
