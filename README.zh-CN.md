<div align="center">

<img src="./frontend/public/favicon.svg" alt="Harbors Logo" width="72" height="72" />

# Harbors

**本地优先的多机、多 Agent 协作与持久终端工作台**

在同一工作台中统一调度隔离 Git Worktree、持久无头终端以及 **Claude Code**、**Codex**、**Antigravity**、**ACP** 等 Coding Agent，支持多机加密互联、手机浏览器访问与可独立启停的 Bot 和任务看板。

[![CI](https://github.com/itharbors/harbors/actions/workflows/ci.yml/badge.svg)](https://github.com/itharbors/harbors/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](./LICENSE)
![Node.js >= 22.5.0](https://img.shields.io/badge/Node.js-%3E%3D22.5.0-339933?logo=node.js&logoColor=white)
![pnpm 11](https://img.shields.io/badge/pnpm-11-F69220?logo=pnpm&logoColor=white)
![TypeScript 5.8](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)

[快速开始](#快速开始) · [为什么选择 Harbors](#为什么选择-harbors) · [核心能力与工作流](#核心能力与工作流) · [CLI 速查](#cli-速查) · [代码与架构](#代码与架构) · [文档导航](#文档导航) · [English](./README.md)

</div>

---

## 快速开始

### 环境要求

| 依赖 | 要求与说明 |
| :--- | :--- |
| **Node.js** | `>= 22.5.0`（使用内置 `node:sqlite`，CI 覆盖 Node 22 与 24） |
| **pnpm** | 推荐 **pnpm 11**（可执行 `corepack enable && corepack prepare pnpm@11 --activate`） |
| **Git** | 用于项目与隔离 Git Worktree 生命周期管理 |
| **Python 3** | macOS / Linux 推荐：零原生编译依赖分配 POSIX PTY；未安装时自动降级为 `pipe-fallback` |
| **可选工具** | 任意已安装的 Agent CLI（`claude`、`codex`、`agy` 等）；`openssl`（局域网自动签发证书）；`gh`（导入 GitHub Issue） |

### 安装与启动

```bash
# 1. 克隆仓库并进入目录
git clone https://github.com/itharbors/harbors.git
cd harbors

# 2. 安装依赖并全量构建（后端 + CLI + 前端生产产物）
pnpm install
pnpm build

# 3. 启动后台守护进程和本机工作台（默认 http://127.0.0.1:4310，Ctrl+C 仅停前端，后台守护进程继续运行）
pnpm start
```

> **可选：将 `harbor` 命令挂载到全局 `PATH`**
> ```bash
> pnpm --filter @harbor/cli link --global
> harbor start
> ```
> 启动命令打开的浏览器会自动连接。其他本机浏览器可打开 `http://127.0.0.1:4310/` 申请授权。手机请使用目标电脑「设置 → 设备与连接」提供的[配对入口](./docs/guides/usage/lan-access.md)，核对主机和配对短码。

- `harbor daemon restart`：平滑重启后端守护进程，保留工作台、终端与受管 Agent 进程。
- `harbor daemon stop --preserve`：停止守护进程但保留外置进程托管，稍后用 `harbor daemon start` 恢复。
- `harbor daemon stop`：优雅结束本地托管会话、终端与工作台。

### 30 秒上手

1. **添加项目或创建隔离 Worktree**：在工作台侧栏添加本地仓库，或运行 `harbor ws create my-feature --repo /path/to/repo`。
2. 宿主不预装 Agent 插件。首次聊天前，在「Agents → ＋」为目标主机[安装插件并检查 CLI](./docs/guides/usage/agents.md)。升级前请先安装现有 Bot 和会话依赖的插件。

   **启动原生 Agent 会话或持久终端**：
   - 在项目下点击「新建对话」免弹窗直接开聊（首条消息懒启动，或点击「接续本机 CLI 会话」无缝续聊已有外部历史对话）；
   - 从项目行菜单打开终端，或切回已有终端。启用 Bots 后，可在角色主页编辑 `SOUL.md` 中的职责与工作方式，用 `MEMORY.md` 和专题笔记管理[长期记忆](./docs/guides/usage/bot-memory.md)。
3. **（可选）通过命令行或个人看板驱动**：

```bash
# 在项目下直接发起结构化 Agent 会话
harbor session start --project my-feature --kind codex --prompt "检查构建脚本并运行测试" --wait

# 可选：使用独立的个人任务看板规划日常事项
harbor task create --title "核对新版本发布清单" --priority 1 --tags release
harbor task list  # 查看刚创建的任务 ID
# 将 <id> 替换为实际任务 ID
# harbor task start <id>
# harbor task complete <id>
```

---

## 为什么选择 Harbors

日常跨多个代码仓和不同 Coding Agent CLI 工作时，开发者常被困在十几个散乱终端里：重复粘贴角色规范与项目经验、手动切分支与 worktree、盯着命令行等工具审批、关掉页面担心会话中断，或者离开电脑就无法查看进度。

Harbors 将多 Agent 会话、持久终端与多台开发机收敛为一个干净、低侵入的本地优先工作台：

| 维度 | 传统多终端 Agent 方式 | Harbors 工作台 |
| :--- | :--- | :--- |
| **原生对话体验** | 被包装层强加审批流或散落纯文本终端 | 普通项目对话沿用仓库规则，不附加 Bot 记忆。旁路问答会携带选区与近期对话摘要；底栏直接切换各引擎原厂权限档位（`Plan` / `Request Review` / `Accept Edits` / `Auto` / `Turbo`），支持 `/`·`$` 技能补全、`@` 文件引用与原厂快捷键 |
| **长期记忆与角色** | 每次新开会话重复贴个人偏好与跨仓约定 | **持久 Bot** 维护透明的 `SOUL.md` / `MEMORY.md` 与 `memory/*.md` 并同步 CLI 规则文件；项目规范完全归代码仓与原厂机制 |
| **多 Agent 编排协同** | 在同一目录混跑多个 CLI，或跨机脚本失联 | **同主机项目子会话 + 同机/跨机一跳 Bot 委派**：异步持久化 Outbox 自动回报结果，内置一跳防环护栏 |
| **多主机与跨端使用** | 多台开发机各自孤立 | 同一入口下手机和电脑提供等效操作。官方隔离工作台的管理范围见[入口能力表](./docs/security/permission-matrix.md#入口能力表) |
| **可选业务插件** | 按主机选择需要的功能 | Bot 和 Task 独立启停。Bot 管理项目子会话，Task 可独立用作个人看板。项目、Agent 对话和终端始终保留。停用保留数据，未结派发或待核实回报可能阻止停用 Bot。重新启用后自动刷新目录并恢复回报核对 |

---

## 核心能力与工作流

从[产品设计索引](./docs/design/README.md)查看任务中心、Bots、项目、Agents 和设置。详见[功能地图](./docs/design/information-architecture.md)与[产品验收清单](./docs/design/checklist.md)。

```mermaid
flowchart LR
  U["用户"] --> P["项目"]
  P --> C["项目对话"]
  P --> T["持久终端"]
  U --> B["Bot 主会话"]
  U --> K["任务中心"]
  K -.->|"明确启动或定时触发"| B
  B -->|"同机委派"| W["项目子会话"]
  W -->|"回报结果"| B
  B -.->|"用户明确要求"| R["另一 Bot"]
```

- **会话内交互**。在[提问卡片](./docs/design/features/agent-chat.md#对话中的提问卡片)回答问题，按原厂提示处理工具权限。受管会话发起的[任务变更申请](./docs/design/features/task.md#会话内申请与可见范围)单独确认并显示回执。
- **专注视图与无头 PTY**：守护进程内置 `@xterm/headless` 快照与基于前台进程组（`fg_pgid`）的围栏写入，对话与终端秒级无损切换；内置 Git Worktree 生命周期与防误删保护。
- **多机互联**。通过[节点互联](./docs/guides/usage/multi-host-nodes.md)接入已授权主机，从[手机](./docs/guides/usage/lan-access.md)继续工作。资源旁标明所属主机，离线时保留可读历史。

---

## CLI 速查

`harbor` CLI 包含 `session`（别名 `agent` / `sessions`）、`worker`（兼容旧脚本）、`ws`（别名 `project` / `projects` / `workspace`）、`term`（别名 `terminal`）、`memory`、`task` 与 `daemon` 命令组。所有命令均支持 `--json`、`--home <path>`、`-h` / `--help`、`-v` / `--version`。

| 场景 | 常用命令 |
| :--- | :--- |
| **Agent 会话** | `harbor session start --project <nameOrId> --prompt "..." --wait` · `harbor session send --id <id> --prompt "..." --wait` · `harbor session hibernate --id <id>` · `harbor agent approve <sessionId> <requestId>` |
| **项目子会话** | `harbor session child start --workspace <id> [--cwd <worktree>] --prompt "..."` · `harbor session child send --id <id> --prompt "..."` · `harbor session child wait --dispatch <id>` · `harbor session child read --dispatch <id>` |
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

# 2. Bot 创建项目子会话与按需联系其他 Bot
harbor session child start --workspace <id> [--cwd <path>] [--kind <agentKind>] \
  [--request-id <key>] --prompt <text>
harbor session dispatch start --bot <botIdOrName> [--host <hostIdOrName>] \
  [--request-id <key>] --prompt <text>
harbor session child send --id <sessionId> [--request-id <key>] --prompt <text>
harbor session child list [--workspace <id>]
harbor session child get <sessionId> | stop <sessionId> | dispatches <sessionId>
harbor session child read --dispatch <dispatchId> | wait --dispatch <dispatchId> [--timeout-ms <ms>]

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
harbor task list [--all] [--scheduled] [--recurring] [--status <todo|in_progress|paused|pending_review|done|cancelled>]
harbor task get <id>
harbor task create --title <text> [--bot <botId>] [--description <text>] [--acceptance <text>] \
  [--priority 0..3] [--tags a,b] [--planned YYYY-MM-DD] \
  [--parent <id>] [--depends 1,2] [--due <ISO_DATE>] [--source <url>]
harbor task edit <id> [--title ...] [--bot <botId>] [--description ...] [--acceptance ...] [--priority 0..3] \
  [--tags ...] [--planned YYYY-MM-DD] [--parent <id>] [--depends 1,2] [--due <ISO_DATE>]
harbor task import <https://github.com/OWNER/REPO/issues/N>
harbor task pause-task <id> | resume-task <id> | submit-review <id> | return-review <id>
harbor task start <id> | take <id> | backlog <id> | reopen <id> | complete <id> [--end-recurrence] | cancel <id>
harbor task comment <id> --note <text>
harbor task schedule <id> --at <ISO_DATE> | --every <daily|weekdays|weekly|monthly|after:Nd> [--time HH:mm --timezone <IANA>]
harbor task run-now <id> | confirm-missed <id> | pause <id> | resume <id> | unschedule <id>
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

Harbors 使用 `pnpm` Workspace、TypeScript Project References（`tsc -b`）与 `dependency-cruiser` 静态门禁强制执行 **8 个包、五层单向 DAG 依赖边界**：

```text
harbors/
├── contracts/       L0   @harbor/contracts      零依赖契约层：primitives、events、ports、身份与授权契约与 wire 编解码
├── pty/             L1-A @harbor/pty            无头 PTY 引擎：process-spawn、vt-emulator、flow-control、foreground-probe、session-runtime
├── agent-adapters/  L1-B @harbor/agent-adapters 多 Agent 适配：antigravity/codex/claude/acp/generic-pty、显式信任门禁 plugin-loader
├── hub/             L1-C @harbor/hub            E2EE 中继网关，按部署方式提供网页服务
├── core/            L2   @harbor/core           核心领域服务：storage (SQLite)、event-bus、workspace、session、agent-supervisor、worker、bot 及隔离的 task
├── server/          L3   @harbor/server         唯一组合根与后台守护进程：E2EE v2、身份与授权校验、安全审计日志、可选 LAN TLS 与 RPC
├── cli/             L4-A @harbor/cli            harbor CLI 客户端（运行时经 Unix Socket 连接 server）
├── frontend/        L4-B @harbor/frontend       React + Vite + xterm.js 工作台前端（独立可信前端或本机工作台）
├── tests/                单元测试、端到端、安全门禁（SEC-01~SEC-12）与真实 CLI 集成测试套件
└── docs/                 系统架构、协议规范、威胁模型、产品与交互设计、ADR 与开发指南
```

> 除 `server/` 作为唯一组合根可汇聚下层模块外，其余各层严禁跨层越权或静态互引；详见 [8 个包、五层模块边界规范](./docs/architecture/module-boundaries.md)。
> 只配对自己掌控的设备。完整工作台可执行命令并管理主机。受管 Agent 单独受限，任务账本共享独立开启。局域网与官方中继默认关闭。普通自建 Hub 可托管网页。官方网关转发密文，可信引导页认证并校验主机提供的隔离工作台。详见[系统概览](./docs/architecture/system-overview.md)和[设备信任](./docs/security/permission-matrix.md)。

### 本地开发与质量门禁

```bash
pnpm check                 # 运行本地统一门禁，浏览器产品旅程单独执行
pnpm test:product          # 在已构建的工作台运行 Playwright 产品旅程
pnpm build                 # 全量构建后端、CLI 与前端（自动注入 SHA-384 SRI）
pnpm check:docs            # 检查文档链接、索引与记录状态
pnpm check:arch            # dependency-cruiser 8 个包、五层单向 DAG 边界检查
pnpm check:compat          # 版本号对齐、兼容链连续性与 V1 冻结样本检查
pnpm check:frontend-async  # 前端异步闭包与会话导航约束静态检查
pnpm test:zero-egress      # 静态产物扫描 + 三层零外连自动化门禁 (SEC-01)
pnpm test:security         # 安全测试防漏跑门禁 (SEC-12，0 skipped)
pnpm test                  # 运行单元测试与 E2E 测试 (Vitest)
pnpm test:main             # 主流程覆盖率与 60 秒耗时门禁
```

提交代码前请阅读 [AGENTS.md](./AGENTS.md) 与[标准开发流程](./docs/guides/contributing/development-workflow.md)。浏览器准备与测试范围见[测试策略](./docs/guides/contributing/testing-strategy.md#三层自动化测试)。

---

## 文档导航

从[项目知识库](./docs/README.md)按任务查找使用指南、设计、架构、协议与决策记录。发布宿主或独立更新 Agent 插件见[发版规范](./RELEASING.md)。

## 开源协议

本项目基于 [Apache License 2.0](./LICENSE) 开源，归属声明见 [NOTICE](./NOTICE)。
