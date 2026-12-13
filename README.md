# Harbors

Harbors 是一个面向本地多 Agent 开发与终端编排的工作台平台：底层以类 `tmux` 的无界面后台守护服务统一托管 PTY 会话与 Git Worktree 隔离工作区，中间通过双平面协议（JSON-RPC + Binary Frame）解耦前后端，上层通过双轨 Agent 适配层将主流 Coding Agent CLI 归一化为原生工作台体验。

## 核心能力

- **后台持久化 PTY 守护进程（`server/` + `pty/`）**：客户端关闭或刷新不影响后台任务运行；内置 `@xterm/headless` + `SerializeAddon` 服务端无头终端快照，支持秒级重连恢复、有界背压流控与 `fg_pgid` 围栏写入。
- **Git Worktree 隔离与本地持久化（`core/`）**：基于 Node 内置 `node:sqlite`（WAL 模式）持久化工作区、会话与工作历史；提供四重防误删安全校验、实时 Diff 查询以及多 Bot 长程会话与文件级记忆编排。
- **双轨多 Agent 适配（`agent-adapters/`）**：优先通过结构化协议接入 Claude Code、Codex、Antigravity、ACP 及动态发现的第三方插件适配器，同时保留自由终端下的进程探测与 Hook 桥接兜底，统一输出标准 `AgentEvent` 流。
- **协议驱动的 CLI 与 Web 工作台（`cli/` + `frontend/`）**：支持本地 Unix Socket（`0o600` Token 鉴权）与 WebSocket 双传输，并提供本机批准的局域网 HTTPS/WSS 访问；工作台内置 Chat、Terminal、Diff 与开发者诊断面板。

## 7 层物理隔离架构

Harbors 通过 `pnpm` workspace、TypeScript Project References（`tsc -b`）与 `dependency-cruiser` 静态门禁强制执行单向 DAG 依赖边界：

```text
contracts/        L0   零依赖契约层：primitives、events、ports、wire 协议编解码
pty/              L1-A 无头 PTY 引擎：process-spawn、vt-emulator、flow-control、foreground-probe
agent-adapters/   L1-B 多 Agent 适配：claude/codex/antigravity/acp、plugin-loader、hook-bridge、process-detector
core/             L2   核心领域服务：storage (SQLite)、event-bus、workspace (Git Worktree)、session、agent-supervisor、bot
server/           L3   唯一组合根与后台守护进程：bootstrap、auth、socket-publisher、rpc-dispatcher、transport-unix/ws
cli/              L4-A harbor 命令行客户端（运行时仅通过 Unix Socket 连接 server）
frontend/         L4-B React + Vite + xterm.js 工作台前端（运行时仅通过 WebSocket 连接 server）
```

> 除 `server/` 作为唯一组合根可汇聚 `contracts/`、`pty/`、`agent-adapters/`、`core/` 外，其余各层之间严禁互相静态引用，所有跨模块依赖必须经由模块根 `index.ts` 导入。详见 [docs/architecture/module-boundaries.md](./docs/architecture/module-boundaries.md)。

## 环境要求

- **Node.js**：`>= 22.5.0`（使用内置 `node:sqlite`，CI 覆盖 Node 22 / 24）
- **pnpm**：推荐 pnpm 11（与 `pnpm-lock.yaml` 保持一致）
- **Python 3**（macOS / Linux）：当前 `pty/process-spawn` 通过零原生编译依赖的 `python-pty-bridge` 调用本机 `python3` 分配 POSIX PTY，以支持终端尺寸调整（`TIOCSWINSZ`）与前台进程组探测（`tcgetpgrp` / `fg_pgid`）。
  - 若系统未安装 `python3`（或在 Windows 平台），将自动降级为 `pipe-fallback` 模式（无 TTY 窗口缩放与 `fg_pgid` 跟踪），并在 stderr 输出明确的告警提示。
  - Phase 3 计划将底层进程孵化替换为独立的 Rust `pty-host` 二进制，提供原生 Windows ConPTY 支持与无损热升级交接。
- **Git**：用于 Worktree 隔离管理与实时 Diff 审阅。

## 快速开始

```bash
# 1. 安装依赖
pnpm install

# 2. 全量构建 TypeScript 包与前端生产产物
pnpm build
pnpm build:frontend

# 3. 启动后台守护进程（查看状态）
pnpm --filter @harbor/cli exec harbor daemon start
pnpm --filter @harbor/cli exec harbor daemon status

# 4. 启动前端本地开发服务器（默认 http://127.0.0.1:5173）
pnpm --filter @harbor/frontend dev
```

### 验证与架构门禁

```bash
# 一键执行构建、测试类型检查、depcruise 架构边界检查与 Vitest 全量测试
pnpm check

# 单独运行各检查项
pnpm build
pnpm build:frontend
pnpm check:tests
pnpm check:arch
pnpm test
```

## 任务中心

从侧栏管理任务、分配 Bot、审核拆分方案、跟踪依赖与验收结果。支持一次性和周期计划、CLI 与 GitHub Issue 导入。参见[任务使用指南](docs/guides/tasks.md)。

## 常用 CLI 命令

所有命令均支持 `--json`（机器可读输出）与 `--home <path>`（覆盖 `HARBOR_HOME`）：

```bash
# 守护进程管理
harbor daemon start | stop | status

# Git Worktree 项目管理（别名：project）
harbor ws list | create | rm <id> [--destroy [--delete-branch [--force]]] | diff

# 无头 PTY 终端会话
harbor term new | ls | send | kill

# Agent / 持久会话编排（别名：agent）
harbor session start | send | read | hibernate | stop
harbor session list [--include-archived] | get | capabilities
harbor session rename <id> --title <name> | archive <id> | restore <id> | delete <id> --confirm
harbor agent approve | events
```

## 文档导航

完整技术文档位于 [`docs/`](./docs/README.md)：

- **总览与架构**：[系统总体架构](./docs/architecture/system-overview.md) · [7 层模块边界规范](./docs/architecture/module-boundaries.md) · [运行时磁盘与安全边界](./docs/architecture/runtime-layout.md)
- **通信与事件协议**：[双平面通信协议 (Wire Protocol)](./docs/protocol/wire-protocol.md) · [统一 Agent 事件模型](./docs/protocol/agent-event-schema.md)
- **决策记录与路线图**：[ADR 决策索引 (ADR-0001..0012)](./docs/adr/README.md) · [演进路线与里程碑](./docs/roadmap/milestones.md)
- **开发与运维指南**：[新增模块与适配器指南](./docs/guides/adding-a-module.md) · [动态 Agent 插件系统](./docs/guides/agent-plugin-system.md) · [局域网访问与配对](./docs/guides/lan-access.md) · [测试策略](./docs/guides/testing-strategy.md)
