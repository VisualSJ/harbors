<div align="center">

<img src="./frontend/public/favicon.svg" alt="Harbors Logo" width="72" height="72" />

# Harbors

**本地优先的多机、多 Agent 协作与持久终端工作台**

以多主机底座、隔离 Git Worktree 项目与持久记忆 Bot 为核心，提供零仪式负担的原厂级 Agent 会话体验（Claude Code、Codex、Antigravity、ACP），并附带可独立插拔的个人任务看板扩展。

![Node.js >= 22.5.0](https://img.shields.io/badge/Node.js-%3E%3D22.5.0-339933?logo=node.js&logoColor=white)
![pnpm 11](https://img.shields.io/badge/pnpm-11-F69220?logo=pnpm&logoColor=white)
![TypeScript 5.8](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)
![Local-First SQLite](https://img.shields.io/badge/Local--First-node%3Asqlite-003B57?logo=sqlite&logoColor=white)
![Agents](https://img.shields.io/badge/Agents-Claude%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%C2%B7%20ACP-6366F1)

[为什么选择 Harbors](#为什么选择-harbors) · [核心能力与工作流](#核心能力与工作流) · [快速开始](#快速开始) · [CLI 速查](#cli-速查) · [代码与架构](#代码与架构) · [文档导航](#文档导航)

</div>

---

## 为什么选择 Harbors

日常跨多个代码仓和不同 Coding Agent CLI 工作时，开发者常被困在十几个散乱终端里：重复粘贴角色规范与项目经验、手动切分支与 worktree、盯着命令行等工具审批、关掉页面担心会话中断，或者跨设备/离开电脑就无法查看进度。

Harbors 通过**后台无头守护进程 + 多机节点互联 + 项目/Worktree 与持久 Bot 核心 + 原厂优先双轨 Agent 会话**，把多 Agent 控制与调度收敛为一个干净、低侵入的本地优先工作台：

| 维度 | 传统多终端 Agent 方式 | Harbors 工作台 |
| :--- | :--- | :--- |
| **原生对话体验** | 被平台强加繁琐审批流或散落纯文本终端 | **原厂优先（Native-First）**：直接透传各引擎**原厂多档权限模式**（`Plan` / `Request Review` / `Accept Edits` / `Auto` / `Turbo · Bypass` 琥珀色警示免审档，全端任意会话底栏自由切换），内置 `/`·`$` 原厂命令技能补全、`@` 文件/对象引用、零 Token 幽灵续写建议（`Tab` 填入草稿）与 `Shift+Tab` / `↑↓` / `Esc` 原厂 CLI 快捷键 |
| **长期记忆与角色** | 每次新开会话重复贴个人偏好与跨仓约定 | **持久 Bot** 维护透明的 `SOUL.md` / `MEMORY.md` 与 `memory/*.md` 并同步 CLI 规则文件；**项目会话 100% 零注入**，项目规范归代码仓与原厂机制 |
| **多 Agent 编排协同** | 在同一目录混跑多个 CLI，或跨机脚本失联重跑 | **同主机项目 Worker + 同机/跨机一跳 Bot 委派**：异步 outbox 自动回报结果，一跳防环护栏，跨机断线自治与重连核实 |
| **多主机与跨端全对等** | 多台开发机各自孤立，移动端只能看不能操作 | TLS 双向证书配对将多台电脑汇聚到同一工作台（远端节点离线安静标灰点不刷屏告警）；**已授权手机浏览器与桌面端业务功能 100% 对等**（配软键盘底栏适配与终端快捷辅助按键条） |
| **可插拔任务看板扩展** | 待办系统与会话强绑定，不用也无法剥离 | **任务看板**完全解耦为可选扩展：既可做纯个人三栏看板与依赖规划，也可可选指派 Bot 按依赖自动开纯净普通对话并只读镜像状态，随时可独立停用而不影响核心工作台 |

---

## 核心能力与工作流

```mermaid
flowchart LR
    User["开发者 (桌面工作台 / CLI / 局域网手机)"] --> Chat["原生 Agent 会话 / 持久 Bot 对话"]
    Chat -->|"零注入直接编码或终端操作"| Proj["项目 / Git Worktree (纯粹代码空间 + 原生代码仓规则)"]
    Chat -->|"同机项目 Worker / 1 跳 Bot 委派"| Worker["子会话 (同机项目 Worker / 同机或远端目标 Bot)"]
    Worker --> Proj
    Worker -->|"持久化 Outbox 结果通知"| Chat
    User -. "可选独立扩展 (外部开启普通对话 & 只读镜像进度)" .-> Kanban["任务看板 (清单 / 三栏看板 / 可选指派 Bot)"]
```

### 1. 持久 Bot、同机项目 Worker 与一跳跨机协同

- **持久 Bot 与纯净记忆分工**：Harbors 仅管理 **Bot 记忆**（`SOUL.md`、`MEMORY.md`、`memory/*.md`），自动同步为 Bot 目录下的精简规则文件；项目会话与项目 Worker 做到 **100% 零提示词/零记忆注入**，读写安全完全回归原生 Agent 权限模式与工具授权卡。
- **同主机项目 Worker 与一跳 Bot 委派**：Bot 通过 `harbor worker start` 在**本机**目标项目或关联 Git Worktree 中派发项目 Worker（同引擎默认沿用父会话当前权限模式，跨引擎取主机全局默认，无 CLI 权限传参与天花板锁定，叶子 Worker 零套娃派发权），或向同主机/在线已授权配对主机上的目标 Bot 发起 **1 跳 Bot 委派**（`--bot <bot> [--host <host>]`，直接采用目标 Bot 自身默认配置与权限档位，严禁二次转包）；任何已授权设备均可随时在任意会话底栏自由切换权限模式；完成后经持久化 outbox 自动回报父会话，人工在子会话空闲时的 1v1 续聊不会误唤醒父 Bot。
- **纯粹原生会话交互与三层控制面护栏**：会话内唯一的特殊阻塞卡片是底层 Agent 原生触发的工具权限内联审批（`agent.approve`，仅限人工放行/拒绝，任何受管 Agent 进程严禁自批/代批或自改安全配置）；Agent 的一切提问与方案确认一律通过原生对话消息与底部输入框完成。

### 2. 双轨多 Agent 适配、无头终端与多机底座

- **免弹窗即开聊、无感休眠与按需接续本机 CLI**：内置 **Claude Code**、**Codex**、**Antigravity**、**ACP** 与第三方动态 Agent 插件（见 [动态 Agent 插件系统](./docs/guides/contributing/agent-plugin-system.md)）。点击「新建对话」免弹窗直达空白原生对话页（底栏记住并支持随手切换引擎与模型，首条消息懒启动）；后台子进程空闲回收与续聊唤醒对界面完全无感（极简四态：`待处理 / 运行中 / 空闲 / 已结束（只读）`）；点击「接续本机 CLI 会话」按需扫描并无缝续聊本机已有外部 CLI 历史对话。
- **纯粹单会话专注视图、无头持久化 PTY 与 Git Worktree**：主工作区永远 100% 全宽专注呈现当前选中的那 1 条 Agent 对话或持久终端（无多会话标签栏、无内置 Diff 面板、无左右分屏，桌面支持一键专注模式）；守护进程内置 `@xterm/headless` 快照与基于前台进程组（`fg_pgid`）的围栏写入，对话与终端秒级无损切换；内置 Git Worktree 生命周期与四重防误删保护。
- **多主机安静互联与手机/桌面 100% 业务全对等**：
  - 多台运行 Harbors 的电脑可通过一次性邀请链接与 TLS 1.3 双向证书指纹绑定，在同一侧栏按主机筛选操作远端项目、Bot、会话与终端；远端配对主机合盖离线时不弹全局警告条，仅在筛选项标安静灰点并在点入离线历史时就近提示只读（详见 [多机节点互联指南](./docs/guides/usage/multi-host-nodes.md)）。
  - 设置中心「设备与连接」单页三段式收口本机连接、多机互联与手机局域网访问；手机浏览器经 6 位验证码批准后拥有与桌面端 **100% 对等的业务能力**，含创建项目、配置 Bot 记忆、切换模型/权限模式聊天以及带 `Esc/Tab/Ctrl+C/方向键` 快捷辅助键条的终端操作（详见 [手机访问指南](./docs/guides/usage/lan-access.md)）。

### 3. 可插拔扩展：任务看板（Optional Task Kanban）

从侧栏打开「任务中心」或使用 `harbor task` CLI 管理事项（详见 [任务看板使用指南](./docs/guides/usage/tasks.md)）：

- **四态流转与多维规划**：收敛为 `todo`（待开始）、`in_progress`（进行中）、`done`（已完成）、`cancelled`（已取消）四态；提供「全部任务、收件箱、今天、可开始、进行中、循环任务、已结束、归档」清单以及**列表 / 三栏看板 / 层级树**三种视图。
- **可选指派 Bot 外部自动开聊（核心零感知）**：默认作为个人待办；启用 Bot 时可选指派同主机 Bot（`--bot <botId>`），前置依赖就绪后自动在该 Bot 下新建一段 100% 纯净普通对话发首条消息（单 Bot 支持多任务并行、不锁单个 Bot、零任务命令注入与零会话锁），卡片只读镜像 `运行中 / 待授权 / 最新回复摘要` 并可一键跳入对话，由人在看板勾选 `[✓ 完成]` 解锁下游任务。
- **彻底解耦可插拔**：管理员可通过 `pnpm run plugin disable task` 随时关闭该扩展，核心编排工作台保持 100% 干净运行。

---

## 快速开始

### 环境要求

| 依赖 | 要求与说明 |
| :--- | :--- |
| **Node.js** | `>= 22.5.0`（使用内置 `node:sqlite`，CI 覆盖 Node 22 与 24） |
| **pnpm** | 推荐 **pnpm 11**（与 `pnpm-lock.yaml` 保持一致） |
| **Git** | 用于项目与隔离 Git Worktree 生命周期管理 |
| **Python 3** | macOS / Linux 推荐：通过零原生编译依赖的 `python-pty-bridge` 分配 POSIX PTY，提供窗口缩放（`TIOCSWINSZ`）与 `fg_pgid` 探测；未安装时自动降级为 `pipe-fallback` 模式 |
| **可选工具** | 至少一个已安装的 Agent CLI（如 `claude`、`codex`、`agy`）；`openssl`（局域网访问自动签发证书）；`gh`（导入 GitHub Issue） |

### 安装与启动

```bash
# 1. 安装依赖
pnpm install

# 2. 一键全量构建（后端 + CLI + 前端生产产物）
pnpm build

# 也可完全独立编译后端或前端
pnpm build:backend      # 仅编译 contracts/pty/agent-adapters/core/server/cli，不依赖前端
pnpm build:frontend     # 仅类型检查并打包 frontend/dist（相对路径 base: './'，支持任意子路径与 Electron loadFile）

# 3. 启动后台守护进程和本机工作台（Ctrl+C 仅停前端，后台守护进程继续运行）
pnpm start
# 或直接通过 CLI 启动快捷工作台（默认 http://127.0.0.1:4310，后端默认 127.0.0.1:4311）：
node cli/dist/index.js start
```

如果 `harbor` 已在 `PATH` 中，直接运行 **`harbor start`**。命令自动打开的浏览器会直接完成本机鉴权连接；其他本机浏览器首次访问 `http://127.0.0.1:4310/` 时，点击「授权此浏览器」并核对系统弹窗中的 6 位数字即可完成绑定。

- `harbor daemon restart`：平滑升级/重启后端守护进程，保留工作台、终端与受管 Agent 进程。
- `harbor daemon stop --preserve`：停止守护进程但保留外置进程托管，稍后用 `harbor daemon start` 恢复。
- `harbor daemon stop`：优雅结束本地托管会话、终端与快捷工作台。

### 30 秒上手

1. **添加项目或创建隔离 Worktree**：在工作台侧栏添加本地仓库，或运行 `harbor ws create my-feature --repo /path/to/repo`。
2. **启动原生 Agent 会话或持久 Bot**：
   - 在项目下点击「新建对话」免弹窗直接开聊（或按需「接续本机 CLI 会话」），在第二栏点击持久终端即可全宽秒级无损切换；
   - 或在侧栏创建持久 **Bot**，编写 `SOUL.md` 角色设定，由 Bot 按需在同主机项目和 Worktree 中调度 Worker 或跨机一跳委派其他 Bot。
3. **（可选）记录个人待办看板**：

```bash
# 在项目下直接发起结构化 Agent 会话
harbor session start --project my-feature --kind codex --prompt "检查构建脚本并运行测试" --wait

# 可选：使用独立的个人任务看板规划日常事项
harbor task create --title "核对新版本发布清单" --planned 2026-12-18 --priority 1 --tags release
harbor task start 1
harbor task comment 1 --note "已完成构建与覆盖率核对"
harbor task complete 1
```

---

## CLI 速查

`harbor` CLI 包含 `session`（别名 `agent` / `sessions`）、`worker`、`ws`（别名 `project` / `projects` / `workspace`）、`term`（别名 `terminal`）、`memory`、`task` 与 `daemon` 命令组。所有命令均支持 `--json`、`--home <path>`、`-h` / `--help`、`-v` / `--version`。

### 高频命令一览

| 场景 | 常用命令 |
| :--- | :--- |
| **Agent 会话** | `harbor session start --project <nameOrId> --prompt "..." --wait` · `harbor session send --id <id> --prompt "..." --wait` · `harbor session hibernate --id <id>` · `harbor agent approve <sessionId> <requestId>` |
| **Worker 编排** | `harbor worker start --workspace <id> [--cwd <worktree>] --prompt "..."` · `harbor worker send --id <id> --prompt "..."` · `harbor worker wait --dispatch <id>` · `harbor worker read --dispatch <id>` |
| **项目 / Worktree** | `harbor ws list` · `harbor ws create <name> [--repo <path>] [--base <ref>]` · `harbor ws rm <id> [--destroy]` |
| **无头终端** | `harbor term new --ws <workspaceId>` · `harbor term ls` · `harbor term send <sessionId> "<cmd>" --enter` · `harbor term kill <sessionId>` |
| **任务看板扩展** | `harbor task create --title "..." [--bot <botId>] [--planned YYYY-MM-DD]` · `harbor task list` · `harbor task start <id>` · `harbor task comment <id> --note "..."` · `harbor task complete <id>` · `harbor task import <IssueURL>` |
| **守护进程** | `harbor start` · `harbor daemon start` · `harbor daemon status` · `harbor daemon restart` · `harbor daemon stop [--preserve \| --all]` |

<details>
<summary><strong>展开查看完整 CLI 子命令与参数参考</strong></summary>

```bash
# 1. Agent / 持久会话（session | sessions | agent）
harbor session start --project <nameOrId> [--kind <antigravity|codex|claude|acp|...>] \
  [--mode <structured|pty>] [--title <title>] [--prompt <text>] [--model <id>] \
  [--bot <botId>] [--wait] [--timeout-ms <ms>]
harbor session send --id <sessionId> --prompt <text> [--wait] [--interrupt] [--timeout-ms <ms>]
harbor session list [--project <nameOrId>] [--include-archived] [--all]
harbor session read --id <sessionId>      # 别名：status
harbor session hibernate --id <sessionId>
harbor session get <id> | capabilities <id> | stop <id>
harbor session rename <id> --title <name> | archive <id> | restore <id> | delete <id> --confirm
harbor agent approve <sessionId> <requestId> [--decision <allow|deny>|--deny] [--reason <text>]
harbor agent events [<sessionId|all>] [--after <seq>] [--limit <n>]

# 2. Bot 异步 Worker 派发（worker）
harbor worker start --workspace <id> [--cwd <path>] [--kind <agentKind>] \
  [--request-id <key>] --prompt <text>
harbor worker start --bot <botIdOrName> [--host <hostIdOrName>] \
  [--request-id <key>] --prompt <text>
harbor worker send --id <workerSessionId> [--request-id <key>] --prompt <text>
harbor worker list [--workspace <id>]
harbor worker get <workerSessionId> | stop <workerSessionId> | dispatches <workerSessionId>
harbor worker read --dispatch <dispatchId> | wait --dispatch <dispatchId> [--timeout-ms <ms>]

# 3. Git Worktree 与项目（ws | workspace | project | projects）
harbor ws list                            # 别名：ls
harbor ws create <name> [--repo <path>] [--base <ref>]
harbor ws rm <workspaceId> [--destroy [--delete-branch [--force]]]

# 4. 无头 PTY 终端（term | terminal）
harbor term new --ws <workspaceId> [--cols <n>] [--rows <n>] [--cmd <command>]
harbor term ls [--ws <workspaceId>]       # 别名：list
harbor term send <sessionId> <text> [--fg-pgid <n>] [--enter|--newline]
harbor term kill <sessionId> [--signal <sig>]

# 5. 任务看板（task，可选独立扩展）
harbor task list [--all] [--status <todo|in_progress|done|cancelled>]
harbor task get <id>
harbor task create --title <text> [--bot <botId>] [--description <text>] [--acceptance <text>] \
  [--priority 0..3] [--tags a,b] [--planned YYYY-MM-DD] \
  [--parent <id>] [--depends 1,2] [--due <ISO_DATE>] [--source <url>]
harbor task edit <id> [--title ...] [--bot <botId>] [--description ...] [--acceptance ...] [--priority 0..3] \
  [--tags ...] [--planned YYYY-MM-DD] [--parent <id>] [--depends 1,2] [--due <ISO_DATE>]
harbor task import <https://github.com/OWNER/REPO/issues/N>
harbor task start <id> | take <id> | backlog <id> | reopen <id> | complete <id> | cancel <id>
harbor task comment <id> --note <text>
harbor task schedule <id> --at <ISO_DATE> [--minutes <1..525600>]
harbor task pause <id> | resume <id> | unschedule <id>
harbor task archive <id> | restore <id> | delete <id> --confirm

# 6. 后台守护进程（daemon）
harbor start [--home <path>]
harbor daemon start [--host <addr>] [--port <port>] [--allowed-origins <origins>] [--server-entry <path>]
harbor daemon status
harbor daemon stop [--preserve | --all]
```

</details>

---

## 代码与架构

### 仓库目录与 7 层物理隔离 DAG 架构

Harbors 使用 `pnpm` Workspace、TypeScript Project References（`tsc -b`）与 `dependency-cruiser` 静态门禁强制执行单向 DAG 依赖边界，7 个包直接位于仓库根目录：

```text
harbors/
├── contracts/       L0   @harbor/contracts      零依赖契约层：primitives、events、ports、wire 协议编解码与 Zod Schema
├── pty/             L1-A @harbor/pty            无头 PTY 引擎：process-spawn、vt-emulator、flow-control、foreground-probe、session-runtime
├── agent-adapters/  L1-B @harbor/agent-adapters 多 Agent 适配：antigravity/codex/claude/acp/generic-pty、plugin-loader、hook-bridge、process-detector
├── core/            L2   @harbor/core           核心领域服务：storage (SQLite)、event-bus、workspace、session、agent-supervisor、worker、bot 及隔离的 task
├── server/          L3   @harbor/server         唯一组合根与后台守护进程：bootstrap、auth、nodes、plugin-runtime、socket-publisher、rpc-dispatcher、transport-unix/ws
├── cli/             L4-A @harbor/cli            harbor CLI 客户端（运行时经 Unix Socket 连接 server）
├── frontend/        L4-B @harbor/frontend       React + Vite + xterm.js 工作台前端（运行时经 WebSocket/WSS 连接 server）
├── tests/                单元测试、端到端与真实 CLI 集成测试套件
└── docs/                 系统架构、协议规范、产品与交互设计、ADR 与开发指南
```

> 除 `server/` 作为唯一组合根可汇聚 `contracts/`、`pty/`、`agent-adapters/`、`core/` 外，其余各层严禁互相静态引用，所有跨模块依赖必须经由模块根 `index.ts` 导入；`core/task` 与 `frontend/feature-task` 额外受跨业务边界门禁隔离，禁止与会话、Bot 或 Worker 互引。详见 [7 层模块边界规范](./docs/architecture/module-boundaries.md)。

### 技术栈

| 领域 | 核心技术与依赖 |
| :--- | :--- |
| **语言与工程化** | TypeScript `5.8`（ESM + `tsc -b` Project References）、pnpm `11` Workspace、`dependency-cruiser`、`Vitest` |
| **协议与校验** | 双平面协议（JSON-RPC 控制面 + Binary Frame 数据面）、TLS 1.3 多机节点互联、`zod` |
| **持久化与后端** | Node.js 内置 `node:sqlite`（WAL 模式）、`ws`、`@xterm/headless` + `@xterm/addon-serialize` |
| **前端工作台** | React `19`、Vite `6`、Zustand `5`、Radix UI、`@xterm/xterm` + `@xterm/addon-fit`、`lucide-react`、`qrcode.react` |

### 本地开发、测试与质量门禁

```bash
# 一键运行完整质量门禁（构建 -> 测试类型检查 -> depcruise 架构边界检查 -> Vitest 全量测试）
pnpm check

# 按需单独执行
pnpm build              # 全量构建后端与前端 (build:backend + build:frontend)
pnpm build:backend      # 仅构建后端与 CLI 工作区 (tsc -b server cli)
pnpm build:frontend     # 仅构建前端类型检查与 Vite 相对路径产物
pnpm start              # 启动后台 daemon 并打开本机工作台
pnpm start:backend      # 独立启动/复用后台 daemon
pnpm start:frontend     # 启动或复用本机工作台 (默认 127.0.0.1:4310)
pnpm check:tests        # 测试套件类型检查
pnpm check:arch         # dependency-cruiser 单向 DAG 边界检查
pnpm test:main          # 主流程逐文件行和分支覆盖率 100%，限时 60 秒
pnpm test               # 运行单元测试与 E2E 测试 (Vitest)
pnpm test:watch         # 监听模式运行 Vitest
pnpm test:real-cli      # 运行本机已安装真实 Agent CLI 集成测试
pnpm clean              # 清理 tsc -b 构建产物
```

### 参与贡献

在提交任何代码或配置改动前，请阅读 [AGENTS.md](./AGENTS.md) 与 [标准开发流程](./docs/guides/contributing/development-workflow.md)：

1. **先对齐方案**：调研代码与设计文档，明确改动边界与验证计划后再动手。
2. **独立 Worktree 开发**：从最新 `main` 切出独立 Git worktree 与功能分支，保持主工作区干净。
3. **通过质量门禁后提交**：在 worktree 内跑通 `pnpm check`（涉及前端时额外执行 `pnpm build:frontend`），遵守设计系统 Token 约束与文档同步规范。
4. **回主工作区合并并清理**：快进合入 `main` 后移除临时 worktree 与分支。

---

## 文档导航

完整知识库入口见 [`docs/README.md`](./docs/README.md)：

- **使用与运维指南**：[任务看板使用指南](./docs/guides/usage/tasks.md) · [Bot 长期记忆与专题笔记](./docs/guides/usage/bot-memory.md) · [手机局域网访问](./docs/guides/usage/lan-access.md) · [多机节点互联](./docs/guides/usage/multi-host-nodes.md) · [插件独立发布与回滚](./docs/guides/usage/plugin-releases.md)
- **架构与运行**：[系统总体架构](./docs/architecture/system-overview.md) · [7 层模块边界规范](./docs/architecture/module-boundaries.md) · [插件与模块边界规范](./docs/architecture/plugin-boundaries.md) · [运行时磁盘与安全边界](./docs/architecture/runtime-layout.md)
- **通信与控制协议**：[双平面通信协议 (Wire Protocol)](./docs/protocol/wire-protocol.md) · [统一 Agent 事件模型](./docs/protocol/agent-event-schema.md) · [节点互联协议](./docs/protocol/nodes.md) · [本机业务插件控制协议](./docs/protocol/business-plugin-control.md)
- **产品与界面设计**：[产品与界面设计总览](./docs/design/README.md) · [设计系统与双主题 Token](./docs/design/design-system.md) · [可复用 UI 组件库](./docs/design/component-library.md) · [工作台与多面板协作](./docs/design/workbench.md)
- **工程实践与规范**：[Agent 研发约束 (AGENTS.md)](./AGENTS.md) · [标准开发流程](./docs/guides/contributing/development-workflow.md) · [新增模块与适配器](./docs/guides/contributing/adding-a-module.md) · [动态 Agent 插件系统](./docs/guides/contributing/agent-plugin-system.md) · [消息与诊断接入](./docs/guides/contributing/messages-and-diagnostics.md) · [测试策略](./docs/guides/contributing/testing-strategy.md) · [文档与需求归档规范](./docs/guides/contributing/documentation-rules.md)
- **路线、需求与决策**：[ADR 决策索引 (ADR-0001..0017)](./docs/adr/README.md) · [路线图与方案归档](./docs/roadmap/README.md) · [演进里程碑](./docs/roadmap/milestones.md) · [产品与技术需求池](./docs/roadmap/backlog.md) · [Orca 与 tmux 技术对标](./docs/research/orca-and-tmux-benchmark.md)
