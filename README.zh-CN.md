<div align="center">

<img src="./frontend/public/favicon.svg" alt="Harbors Logo" width="72" height="72" />

# Harbors

**本地优先的多机、多 Agent 协作与持久终端工作台**

在同一工作台中统一调度隔离 Git Worktree、持久无头终端以及 **Claude Code**、**Codex**、**Antigravity**、**ACP** 等 Coding Agent，支持多机加密互联、手机浏览器全功能对等操作与可插拔任务看板。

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
> 命令自动打开的浏览器会直接完成本机鉴权连接；其他本机浏览器或手机首次访问 `http://127.0.0.1:4310/` 时，点击「授权此浏览器」并核对 6 位验证码即可完成绑定。

- `harbor daemon restart`：平滑重启后端守护进程，保留工作台、终端与受管 Agent 进程。
- `harbor daemon stop --preserve`：停止守护进程但保留外置进程托管，稍后用 `harbor daemon start` 恢复。
- `harbor daemon stop`：优雅结束本地托管会话、终端与工作台。

### 30 秒上手

1. **添加项目或创建隔离 Worktree**：在工作台侧栏添加本地仓库，或运行 `harbor ws create my-feature --repo /path/to/repo`。
2. **启动原生 Agent 会话或持久终端**：
   - 在项目下点击「新建对话」免弹窗直接开聊（首条消息懒启动，或点击「接续本机 CLI 会话」无缝续聊已有外部历史对话）；
   - 点击同项目下的持久终端即可秒级切换；也可在侧栏创建持久 **Bot**，通过 `SOUL.md` 维护长期记忆并按需调度项目 Worker。
3. **（可选）通过命令行或个人看板驱动**：

```bash
# 在项目下直接发起结构化 Agent 会话
harbor session start --project my-feature --kind codex --prompt "检查构建脚本并运行测试" --wait

# 可选：使用独立的个人任务看板规划日常事项
harbor task create --title "核对新版本发布清单" --planned 2026-12-19 --priority 1 --tags release
harbor task start 1
harbor task complete 1
```

---

## 为什么选择 Harbors

日常跨多个代码仓和不同 Coding Agent CLI 工作时，开发者常被困在十几个散乱终端里：重复粘贴角色规范与项目经验、手动切分支与 worktree、盯着命令行等工具审批、关掉页面担心会话中断，或者离开电脑就无法查看进度。

Harbors 将多 Agent 会话、持久终端与多台开发机收敛为一个干净、低侵入的本地优先工作台：

| 维度 | 传统多终端 Agent 方式 | Harbors 工作台 |
| :--- | :--- | :--- |
| **原生对话体验** | 被包装层强加审批流或散落纯文本终端 | **项目会话 100% 零提示词注入**；底栏直接切换各引擎原厂权限档位（`Plan` / `Request Review` / `Accept Edits` / `Auto` / `Turbo`），支持 `/`·`$` 技能补全、`@` 文件引用与原厂快捷键 |
| **长期记忆与角色** | 每次新开会话重复贴个人偏好与跨仓约定 | **持久 Bot** 维护透明的 `SOUL.md` / `MEMORY.md` 与 `memory/*.md` 并同步 CLI 规则文件；项目规范完全归代码仓与原厂机制 |
| **多 Agent 编排协同** | 在同一目录混跑多个 CLI，或跨机脚本失联 | **同主机项目 Worker + 同机/跨机一跳 Bot 委派**：异步持久化 Outbox 自动回报结果，内置一跳防环护栏 |
| **多主机与跨端全对等** | 多台开发机各自孤立，移动端只能看不能操作 | TLS 1.3 双向证书将多台电脑汇聚到同一工作台；**已授权手机浏览器与桌面端业务功能 100% 对等**（配软键盘适配与终端快捷辅助键条） |
| **可插拔任务看板扩展** | 待办系统与会话强绑定，不用也无法剥离 | **任务看板**完全解耦为可选扩展：既可做纯个人三栏看板，也可可选指派 Bot 自动开纯净对话并只读镜像进度，随时可通过 `pnpm run plugin disable task` 停用 |

---

## 核心能力与工作流

```mermaid
flowchart LR
    User["开发者 (桌面工作台 / CLI / 局域网手机)"] --> Chat["原生 Agent 会话 / 持久 Bot 对话"]
    Chat -->|"零注入直接编码或终端操作"| Proj["项目 / Git Worktree (纯粹代码空间 + 原生代码仓规则)"]
    Chat -->|"同机项目 Worker / 1 跳 Bot 委派"| Worker["子会话 (同机项目 Worker / 同机或远端目标 Bot)"]
    Worker --> Proj
    Worker -->|"持久化 Outbox 结果通知"| Chat
    User -. "可选独立扩展 (外部开启普通对话 & 只读镜像进度)" .-> Kanban["任务看板 (清单 / 三栏看板 / 层级树)"]
```

- **纯粹原生会话交互**：会话内唯一的特殊阻塞卡片是底层 Agent 原生触发的工具权限内联审批（`agent.approve`，仅限人工放行/拒绝）；Agent 的提问与方案确认全部通过原生对话完成。
- **专注视图与无头 PTY**：守护进程内置 `@xterm/headless` 快照与基于前台进程组（`fg_pgid`）的围栏写入，对话与终端秒级无损切换；内置 Git Worktree 生命周期与防误删保护。
- **多主机互联与手机局域网访问**：多台电脑通过一次性邀请链接与 TLS 1.3 双向证书绑定，离线节点安静标灰点不刷屏告警（详见 [多机节点互联指南](./docs/guides/usage/multi-host-nodes.md) 与 [手机访问指南](./docs/guides/usage/lan-access.md)）。

---

## CLI 速查

`harbor` CLI 包含 `session`（别名 `agent` / `sessions`）、`worker`、`ws`（别名 `project` / `projects` / `workspace`）、`term`（别名 `terminal`）、`memory`、`task` 与 `daemon` 命令组。所有命令均支持 `--json`、`--home <path>`、`-h` / `--help`、`-v` / `--version`。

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
harbor task list [--all] [--scheduled] [--recurring] [--status <todo|in_progress|done|cancelled>]
harbor task get <id>
harbor task create --title <text> [--bot <botId>] [--description <text>] [--acceptance <text>] \
  [--priority 0..3] [--tags a,b] [--planned YYYY-MM-DD] \
  [--parent <id>] [--depends 1,2] [--due <ISO_DATE>] [--source <url>]
harbor task edit <id> [--title ...] [--bot <botId>] [--description ...] [--acceptance ...] [--priority 0..3] \
  [--tags ...] [--planned YYYY-MM-DD] [--parent <id>] [--depends 1,2] [--due <ISO_DATE>]
harbor task import <https://github.com/OWNER/REPO/issues/N>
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

Harbors 使用 `pnpm` Workspace、TypeScript Project References（`tsc -b`）与 `dependency-cruiser` 静态门禁强制执行 **8 层单向 DAG 依赖边界**：

```text
harbors/
├── contracts/       L0   @harbor/contracts      零依赖契约层：primitives、events、ports、11 项最小权限授权契约与 wire 编解码
├── pty/             L1-A @harbor/pty            无头 PTY 引擎：process-spawn、vt-emulator、flow-control、foreground-probe、session-runtime
├── agent-adapters/  L1-B @harbor/agent-adapters 多 Agent 适配：antigravity/codex/claude/acp/generic-pty、显式信任门禁 plugin-loader
├── hub/             L1-C @harbor/hub            无状态 E2EE 中继网关（默认托管内置前端单服务运行，支持 --no-web 纯转发拆分模式）
├── core/            L2   @harbor/core           核心领域服务：storage (SQLite)、event-bus、workspace、session、agent-supervisor、worker、bot 及隔离的 task
├── server/          L3   @harbor/server         唯一组合根与后台守护进程：E2EE v2、11 项授权裁决、安全审计日志、可选 LAN TLS 与 RPC
├── cli/             L4-A @harbor/cli            harbor CLI 客户端（运行时经 Unix Socket 连接 server）
├── frontend/        L4-B @harbor/frontend       React + Vite + xterm.js 工作台前端（独立可信前端或本机工作台）
├── tests/                单元测试、端到端、安全门禁（SEC-01~SEC-12）与真实 CLI 集成测试套件
└── docs/                 系统架构、协议规范、威胁模型、产品与交互设计、ADR 与开发指南
```

> 除 `server/` 作为唯一组合根可汇聚下层模块外，其余各层严禁跨层越权或静态互引；详见 [8 层模块边界规范](./docs/architecture/module-boundaries.md)。
> 安全设计默认采用 **零外连、单服务 Hub（默认托管内置网页且业务数据全程 E2EE；浏览器访问 Hub 网页即信任该 Hub 首次静态分发，本机/局域网直连零第三方；保留 `--no-web` / `HARBOR_HUB_NO_WEB=1` 纯转发 + 独立签名客户端作为未来演进路径）、应用层 E2EE v2、可选 fail-closed LAN TLS、11 项最小权限模型、结构化安全审计日志（`security-audit.jsonl`）、构建期 SRI + Ed25519 签名清单、插件防降级/吊销与适配器 `trusted-plugins.json` 显式信任门禁**。

### 本地开发与质量门禁

```bash
pnpm check                 # 一键运行完整质量门禁（build:full -> check:tests -> check:arch -> check:compat -> check:frontend-async -> test -> test:zero-egress -> test:security）
pnpm build                 # 全量构建后端、CLI 与前端（自动注入 SHA-384 SRI）
pnpm check:arch            # dependency-cruiser 8 层单向 DAG 边界检查
pnpm check:compat          # 版本号对齐、兼容链连续性与 V1 冻结样本检查
pnpm check:frontend-async  # 前端异步闭包与会话导航约束静态检查
pnpm test:zero-egress      # 静态产物扫描 + 三层零外连自动化门禁 (SEC-01)
pnpm test:security         # 安全测试防漏跑门禁 (SEC-12，0 skipped)
pnpm test                  # 运行单元测试与 E2E 测试 (Vitest)
pnpm test:main             # 主流程覆盖率与 60 秒耗时门禁
```

提交代码前请阅读 [AGENTS.md](./AGENTS.md) 与 [标准开发流程](./docs/guides/contributing/development-workflow.md)。

---

## 文档导航

完整知识库入口见 [`docs/README.md`](./docs/README.md)：

- **使用与运维指南**：[任务看板使用指南](./docs/guides/usage/tasks.md) · [Bot 长期记忆与专题笔记](./docs/guides/usage/bot-memory.md) · [手机局域网访问](./docs/guides/usage/lan-access.md) · [多机节点互联](./docs/guides/usage/multi-host-nodes.md) · [插件独立发布与回滚](./docs/guides/usage/plugin-releases.md)
- **架构与安全**：[系统总体架构](./docs/architecture/system-overview.md) · [8 层模块边界规范](./docs/architecture/module-boundaries.md) · [插件与模块边界规范](./docs/architecture/plugin-boundaries.md) · [运行时磁盘与安全边界](./docs/architecture/runtime-layout.md) · [威胁模型](./docs/security/threat-model.md) · [验证与可追溯矩阵](./docs/security/verification-matrix.md)
- **通信与控制协议**：[双平面通信协议 (Wire Protocol)](./docs/protocol/wire-protocol.md) · [统一 Agent 事件模型](./docs/protocol/agent-event-schema.md) · [节点互联协议](./docs/protocol/nodes.md) · [本机业务插件控制协议](./docs/protocol/business-plugin-control.md)
- **产品与界面设计**：[产品与界面设计总览](./docs/design/README.md) · [设计系统与双主题 Token](./docs/design/design-system.md) · [可复用 UI 组件库](./docs/design/component-library.md) · [工作台与多面板协作](./docs/design/workbench.md)
- **工程实践与决策**：[AGENTS.md](./AGENTS.md) · [标准开发流程](./docs/guides/contributing/development-workflow.md) · [ADR 决策索引](./docs/adr/README.md) · [路线图与里程碑](./docs/roadmap/README.md)

## 开源协议

本项目基于 [Apache License 2.0](./LICENSE) 开源，归属声明见 [NOTICE](./NOTICE)。
