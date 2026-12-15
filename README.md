<div align="center">

<img src="./frontend/public/favicon.svg" alt="Harbors Logo" width="72" height="72" />

# Harbors

**本地优先的多 Agent 任务编排与持久终端工作台**

以任务为中心驱动持久 Bot 自主编排 Claude Code、Codex、Antigravity 与 Git Worktree，把碎片化的多终端盯盘转化为可拆分、可审批、可验收、可跨设备跟进的异步工程工作流。

![Node.js >= 22.5.0](https://img.shields.io/badge/Node.js-%3E%3D22.5.0-339933?logo=node.js&logoColor=white)
![pnpm 11](https://img.shields.io/badge/pnpm-11-F69220?logo=pnpm&logoColor=white)
![TypeScript 5.8](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)
![Local-First SQLite](https://img.shields.io/badge/Local--First-node%3Asqlite-003B57?logo=sqlite&logoColor=white)
![Agents](https://img.shields.io/badge/Agents-Claude%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%C2%B7%20ACP-6366F1)

[为什么选择 Harbors](#为什么选择-harbors) · [任务管理与核心工作流](#任务管理与核心工作流) · [快速开始](#快速开始) · [CLI 速查](#cli-速查) · [代码与架构](#代码与架构) · [文档导航](#文档导航)

</div>

---

## 为什么选择 Harbors

日常使用多个 Coding Agent CLI 时，开发者常被困在十几个终端标签页里：重复交代项目规范、手动切分支与 worktree、盯着命令行等审批、关掉页面担心任务中断，或者离开电脑就无法确认进度。

Harbors 通过**后台无头守护进程 + 任务中心 + 持久 Bot + 双轨多 Agent 适配**，将上述过程收敛为一个本地优先的工作台：

| 维度 | 传统多终端 Agent 方式 | Harbors 工作流 |
| :--- | :--- | :--- |
| **工作入口** | 手动开多个终端，靠记忆追踪进度 | 在**任务中心**写清目标与验收标准（或导入 GitHub Issue），统一看板/列表追踪 |
| **复杂需求拆解** | 人工分段复制上下文给不同窗口 | 一键「仅拆分（Plan）」由 Bot 生成最多 20 条子任务与 DAG 依赖，审阅后一键启动任务组 |
| **长期上下文** | 每次新会话重复贴项目约定和偏好 | 持久 **Bot** 维护 `SOUL.md` / `MEMORY.md` / `memory/*.md`，自动同步至各 Agent 规则文件 |
| **多 Agent 协作** | 在 Claude / Codex / Antigravity 间手动切换 | Bot 通过 `harbor` CLI 按需拉起不同项目 Worker 与 Git Worktree 隔离，完工自动休眠释放内存 |
| **质量与审批闭环** | 输出散落终端滚动条，难复盘也难返工 | 集中「待我处理（`needs_me`）」收件箱统一处理审批、决策、验收看 Diff 与失败重试；**禁止 Bot 自验收**，打回自动带入反馈 |
| **断线与移动跟进** | 关终端即中断，离开电脑无法操作 | 无头守护进程持久化会话与终端快照；本机批准后支持**局域网手机浏览器**安全审批与接管 |

---

## 任务管理与核心工作流

```mermaid
flowchart LR
    A["创建任务 / 导入 GitHub Issue"] --> B{"复杂任务?"}
    B -->|"先拆解 (plan)"| C["Bot 生成子任务与 DAG 依赖"]
    C --> D["用户审阅调整后启动任务组 (workflow)"]
    B -->|"直接执行 (start)"| E["后台调度队列 (每 Bot 串行 / 全局最多 3 Bot 并行)"]
    D --> E
    E --> F["持久 Bot 结合长期记忆自主编排多 Agent 与 Worktree"]
    F --> G{"需要人工介入?"}
    G -->|"审批 / 决策 (needs_me)"| H["桌面或局域网手机处理后继续"]
    H --> F
    G -->|"提交交付 (needs_me/review)"| I["用户查 Diff 与交付材料"]
    I -->|"验收通过 (accept)"| J["标记 done · 自动放行下游 · 空闲会话自动休眠"]
    I -->|"带反馈打回 (reject)"| K["退回 todo/tracking · 下次运行自动注入反馈"]
    K --> E
```

### 1. 任务中心（Task Center）与依赖工作流

从侧栏打开「任务中心」，或使用 `harbor task` 命令管理全部研发任务（详见 [任务使用指南](./docs/guides/tasks.md)）：

- **统一 5 状态与「待我处理」收件箱**：任务收敛为 **待开始（`todo`） / 待我处理（`needs_me`: `approval`·`decision`·`review`·`failed`） / 进行中（`in_progress`: `queued`·`running`·`tracking`·`discussing`） / 已结束（`done`·`cancelled`）** 四泳道看板与共享列表视图；「待我处理」收件箱带角标计数，详情页顶部置顶对应操作卡片，支持按项目、负责人、状态、原因与关键词快速检索，并展示父任务的子任务完成进度。
- **先拆分再执行（Plan → Workflow）**：对复杂任务可先点「仅拆分」，Bot 仅规划不改代码，产出最多 20 条包含描述、验收标准与步骤依赖的子任务。系统执行无环 DAG 拓扑校验（父任务默认依赖所有子任务完成）；调整负责人或前置依赖后点击「启动任务组」，前置与子任务全部验收通过后，下游任务自动接收上游结果摘要并开始执行。
- **有序并发与资源回收**：后台守护进程每 1.5 秒轮询调度，按优先级（`P0`–`P3`，默认 `P2`）与任务编号派发。**同一 Bot 同时只处理 1 个任务，全局最多 3 个不同 Bot 并行工作**；任务结束后，空闲会话自动休眠（`hibernate`）释放后台进程内存，同时完整保留对话记录。
- **防自验收与反馈闭环**：服务端强制拒绝携带 Bot 身份的 `accept` 请求，确保验收只能由用户完成；点击「打回修改」需填写原因，再次启动时自动将最近 10 条评论/打回意见与上次执行摘要注入上下文。也支持不分配 Bot 的手动任务，填好交付说明后 `submit` 提交验收。
- **定时、周期与 GitHub Issue 导入**：
  - 无父子关系且指定了 Bot 的任务可设置一次性定时或固定分钟间隔周期调度（上限 `525600` 分钟）。周期任务每次触发生成独立实例，守护进程停机期间错过多个周期只补触发 1 次；取消定时保留已生成实例。
  - 通过 `harbor task import <Issue URL>` 复用本机 `gh` 权限读取标题与正文并保留来源链接，仅生成待处理任务，不自动执行、不向 GitHub 回写。
- **完整审计与安全生命周期**：所有变更使用 SQLite 事务与乐观锁版本号（`version`）防并发覆盖；每次运行记录耗时、关联会话与输出摘要，并保留完整「任务动态」日志。支持复制为新任务模板、独立归档与恢复；永久删除需先归档并解除所有父子/依赖引用。

```mermaid
stateDiagram-v2
    [*] --> todo: create / import
    todo --> in_progress: start / plan / workflow / schedule (queued -> running)
    in_progress --> needs_me: approval / decision / review (submit) / failed
    needs_me --> in_progress: 审批通过 / answer / discuss / 重试 / reject(已关联)
    in_progress --> todo: plan 拆分完成生成子任务
    todo --> needs_me: 手动任务 submit 提交验收 (review)
    needs_me --> done: 用户 accept / acceptMerge 验收通过（禁止 Bot 自验收）
    needs_me --> todo: 用户 reject 打回（未关联会话）
    todo --> cancelled: cancel
    in_progress --> cancelled: cancel（非活跃运行）
    needs_me --> cancelled: cancel（非审批运行）
    cancelled --> in_progress: 重新启动 (queued)
    done --> [*]
```

### 2. 持久 Bot 与分层长期记忆

Harbors 中的 **Bot** 不是一次性聊天窗口，而是拥有独立工作目录与跨会话记忆的长期协作者（通过 Web 工作台创建与管理）：

- **文件级人格与记忆**：每个 Bot 拥有专属目录，包含 `SOUL.md`（角色定位与工作风格）、`MEMORY.md`（长期记忆索引）以及 `memory/*.md`（专题笔记）。
- **差异化规则文件自动同步**：系统按变更频率分层拼装「平台协作协议 → 全局 `~/.harbor/GLOBAL.md` → `SOUL.md` → 专题笔记索引 → `MEMORY.md` 快照」，自动同步为各 Agent 原生识别的 `AGENTS.md`、`CLAUDE.md` 与 `GEMINI.md`；生成文件带内容签名，不会静默覆盖用户手动改写的文件，Web 编辑支持基于哈希的 CAS 冲突保护。
- **自主跨项目编排**：Bot 运行环境预置 `harbor` CLI 与身份环境变量，可直接列出已注册项目、创建/编辑/评论任务、在目标项目中启动多 Agent Worker 会话并在验证产出后将其休眠。

### 3. 双轨多 Agent 适配、无头终端与 Git Worktree

- **结构化优先 + 终端兜底**：内置 **Claude Code**、**Codex**、**Antigravity**、**ACP** 与通用 PTY 适配器，并支持自动发现第三方动态 Agent 插件（见 [动态 Agent 插件系统](./docs/guides/agent-plugin-system.md)）；优先通过结构化协议输出统一 `AgentEvent` 流，同时保留经典终端下的进程探测与 Hook 桥接兜底，支持导入本机已有的外部 CLI 会话继续对话。
- **无头持久化 PTY**：后台守护进程内置 `@xterm/headless` + `SerializeAddon`，关闭或刷新客户端不影响后台命令运行，重连即恢复终端屏幕；具备有界背压流控与基于前台进程组（`fg_pgid`）的围栏写入，防止脚本命令误发到交互子进程。
- **Git Worktree 隔离与实时 Diff**：支持注册已有项目目录或创建隔离 Git Worktree，在工作台随时查看实时 Diff；`harbor ws rm` 默认仅取消注册并保留本地文件，物理销毁需显式传入 `--destroy` 并通过防误删路径安全校验。

### 4. 插件化 Web 工作台与局域网手机访问

- **桌面工作台体验**：按需装配 Chat（推理过程折叠、工具调用流、内联审批 Dock、实时切换模型/推理强度/权限模式）、Terminal、Git Diff 与开发者诊断面板（RPC/事件链路追踪，仅本机可用）；提供**统一设置中心**（按全局 / 项目 / Bot / Worker 分层解析新会话默认值），支持 **Graphite（暗色）** 与 **Pearl（暖白亮色）** 双主题及中英双语即时切换。
- **局域网手机浏览器安全访问**（响应式 HTTPS/WSS Web 访问，非 PWA；详见 [手机访问指南](./docs/guides/lan-access.md)）：
  - 默认关闭，仅在可信局域网由本机手动开启，绑定所选私有 IPv4 的 HTTPS 4310 端口。开启后重启会恢复原地址，手动关闭后不再恢复。支持通过 `HARBOR_LAN_CERT` / `HARBOR_LAN_KEY` 提供已有证书，或使用 OpenSSL 自动签发 365 天专用证书（签发后即销毁 CA 私钥）。
  - 手机扫码访问并申请配对，两端核对 **6 位数字验证码**（2 分钟有效），本机批准后授予 **30 天免密设备授权**（无需账号密码，不向手机暴露 Daemon Token），默认只操作当前电脑，可另行允许该手机操作多机工作台，也可随时撤销授权或关闭入口。
  - 针对移动浏览器适配软键盘视口与窄屏抽屉；手机端打开终端默认**只读防误触**，需要输入时可点击「接管终端 / 交还控制」，电脑端也可随时「取回控制」。

---

## 快速开始

### 环境要求

| 依赖 | 要求与说明 |
| :--- | :--- |
| **Node.js** | `>= 22.5.0`（使用内置 `node:sqlite`，CI 覆盖 Node 22 与 24） |
| **pnpm** | 推荐 **pnpm 11**（与 `pnpm-lock.yaml` 保持一致） |
| **Git** | 用于项目 Worktree 隔离管理与实时 Diff 审阅 |
| **Python 3** | macOS / Linux 推荐：当前通过零原生编译依赖的 `python-pty-bridge` 分配 POSIX PTY，提供窗口缩放（`TIOCSWINSZ`）与 `fg_pgid` 探测。<br>若未安装 `python3`（或在 Windows 平台），将自动降级为 `pipe-fallback` 模式（无 TTY 缩放与 `fg_pgid` 跟踪，stderr 输出告警）；Phase 3 计划替换为独立的 Rust `pty-host`。 |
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

# 3. 方式 A：启动后台守护进程和本机工作台（Ctrl+C 仅停前端，后台守护进程继续运行）
pnpm start
# 或分别启动：
pnpm start:backend      # 启动或复用后台守护进程（默认端口 4311，可用 HARBOR_WS_PORT 或 --port 覆盖）
pnpm start:frontend     # 自动打开本机工作台（默认 http://127.0.0.1:4310）

# 方式 B：使用 harbor start 本机快捷工作台（默认使用 4310 端口并打开浏览器）
node cli/dist/index.js start
```

如果 `harbor` 已在 PATH 中，直接运行 **`harbor start`**。启动时会从 daemon 查询实际 WebSocket 地址，无需填写端口和 token。建议使用 Node 24。macOS 使用 `open`，Linux 桌面使用 `xdg-open`。

本机工作台默认使用 `http://127.0.0.1:4310`，后端默认监听 `127.0.0.1:4311`。可用 `HARBOR_WEB_PORT` 和 `HARBOR_WS_PORT` 分别覆盖。重复执行 `harbor start` 会验证并重新打开同一实例的工作台。其他服务占用端口时仍然报错，显式指定 0 才随机分配。

命令自动打开的浏览器会直接连接。其他本机浏览器首次访问 `http://127.0.0.1:4310/` 时，点击「授权此浏览器」，核对页面与系统弹窗中的六位数字，确认一致后点「允许」。只有你刚发起申请时才应批准。授权后，该浏览器可读写文件并执行命令。macOS 使用系统弹窗，Linux 桌面需要 Zenity。

同一浏览器配置访问同一实例和地址时，刷新、新标签页及工作台重启后均自动连接。清除该地址的站点数据会移除本机浏览器保存的授权，隐私窗口关闭后可能需要重新确认。连接设置集中显示本机服务、局域网访问和已授权设备。

- 升级后端时，在另一个终端运行 `harbor daemon restart`。保留工作台、终端和 Agent 进程，原标签页会自动重连。使用自定义后端参数时，请在 restart 时也传入这些参数。
- `harbor daemon stop --preserve` 保留进程托管和工作台，稍后用 `harbor daemon start` 恢复。
- `harbor daemon stop` 和 `harbor daemon stop --all` 都会结束本地托管的任务和终端，并关闭快捷工作台。再次使用请运行 `harbor start` 获取新授权。独立运行的 Vite 预览需单独退出。

**前后端彻底解耦与远程/桌面接入**：
- **纯无头后端**：`pnpm build:backend` 与 `server/` 运行完全不依赖 `frontend/dist`。支持通过 `HARBOR_WS_HOST` / `HARBOR_WS_PORT` / `HARBOR_ALLOWED_ORIGINS`（或 `harbor daemon start --host <addr> --port <port> --allowed-origins <origins>`）绑定自定义地址与允许跨域的浏览器 Origin（如远程控制台域名或 Electron `file://` / `app://`）；也可在 `server/` 目录执行 `pnpm --filter @harbor/server start` 前台直跑（适合 Docker / systemd / 调试）。
- **独立前端与 Electron-Ready**：`frontend/` 打包产物使用 `base: './'`，可直接托管在任意静态子路径或被 Electron `BrowserWindow.loadFile('dist/index.html')` 加载，并通过 `window.__HARBOR_HOST__`（`HarborHostBridge`）支持宿主注入本机连接配置；独立前端连接支持本机回环、私网及共享地址段（`10.x`、`172.16-31.x`、`192.168.x`、`100.64-127.x`）的 `ws://` 以及远程公网 `wss://`，本地图片预览通过 `Authorization: Bearer` 跨域拉取并转换为内存 `Blob URL`，避免在远程链接中暴露明文凭证。

开发时用 `pnpm start` 测试自动连接。`pnpm --filter @harbor/frontend dev` 和 `pnpm --filter @harbor/frontend start` 仍可独立运行 Vite 开发页和预览页，独立页面需要宿主提供连接配置。请勿把凭据放进 URL。局域网移动设备仍可通过「连接设置」中的「局域网访问」配对。

### 30 秒上手：跑通你的第一个任务

1. 在自动打开的工作台侧栏点击添加本地项目（或执行 `harbor ws create my-feature --repo /path/to/repo` 创建隔离 Worktree）。
2. 在侧栏创建一个 **Bot**（选择本机已安装的 Claude Code / Codex / Antigravity 作为底层 Agent），记下其 Bot ID（或在任务中心下拉框直接选择）。
3. 创建任务并交给 Bot 拆分或直接执行（Web 任务中心与 CLI 完全互通）：

```bash
# 创建高优先级任务并分配给指定 Bot
harbor task create \
  --title "补充构建失败排查脚本" \
  --description "检查当前仓库测试脚本并输出复现与定位步骤" \
  --acceptance "列出失败原因与可复现命令；补充对应单元测试" \
  --bot bot_example \
  --priority 1 \
  --tags ci,dx

# 方式 A：简单任务直接交给 Bot 执行
harbor task start 1

# 方式 B：复杂任务先让 Bot 拆分方案，审阅子任务后再一键启动任务组
harbor task plan 1
harbor task list
harbor task workflow 1

# 查看执行摘要；在 Web 查看 Diff 与对话后验收或带反馈打回
harbor task get 1
harbor task accept 1
# 或：harbor task reject 1 --note "请补充边界条件测试"
```

---

## CLI 速查

`harbor` CLI 共包含 **5 个命令组**：`task`、`session`（别名 `agent` / `sessions`）、`ws`（别名 `project` / `projects` / `workspace`）、`term`（别名 `terminal`）与 `daemon`。  
所有命令均支持全局选项 `--json`（机器可读输出）、`--home <path>`（覆盖 `HARBOR_HOME`）、`-h` / `--help`、`-v` / `--version`。  
*注：Bot 的创建、资料与长期记忆编辑通过 Web 工作台或 RPC 完成，CLI 不设 `harbor bot` 命令组。*

### 高频命令一览

| 场景 | 常用命令 |
| :--- | :--- |
| **任务管理** | `harbor task create --title "..." --bot <botId> --priority 1` · `harbor task list` · `harbor task plan <id>` · `harbor task workflow <id>` · `harbor task start <id>` · `harbor task accept <id>` · `harbor task reject <id> --note "..."` |
| **定时与导入** | `harbor task schedule <id> --at 2027-01-01T09:00:00+08:00 --minutes 1440` · `harbor task import https://github.com/OWNER/REPO/issues/42` |
| **Agent 会话** | `harbor session start --project <nameOrId> --prompt "..." --wait` · `harbor session send --id <id> --prompt "..." --wait` · `harbor session hibernate --id <id>` · `harbor agent approve <sessionId> <requestId>` |
| **项目 / Worktree** | `harbor ws list` · `harbor ws create <name> [--repo <path>] [--base <ref>]` · `harbor ws diff <id>` · `harbor ws rm <id>` |
| **无头终端** | `harbor term new --ws <workspaceId>` · `harbor term ls` · `harbor term send <sessionId> "<cmd>" --enter` · `harbor term kill <sessionId>` |
| **守护进程** | `harbor daemon start` · `harbor daemon status` · `harbor daemon restart` · `harbor daemon stop [--preserve \| --all]` |

<details>
<summary><strong>展开查看完整 CLI 子命令与参数参考</strong></summary>

```bash
# 1. 任务管理（task）
harbor task list [--all] [--bot <id>] [--project <id>] [--status <todo|in_progress|needs_me|done|cancelled>] [--attention <approval|decision|review|failed>]
harbor task get <id>
harbor task create --title <text> [--description <text>] [--acceptance <text>] \
  [--bot <id>] [--project <id>] [--priority 0..3] [--tags a,b] \
  [--parent <id>] [--depends 1,2] [--due <ISO_DATE>] [--source <url>]
harbor task edit <id> [--title ...] [--description ...] [--acceptance ...] [--bot ...] [--project ...] [--priority 0..3] [--tags ...] [--parent <id>] [--depends 1,2] [--due <ISO_DATE>]
harbor task import <https://github.com/OWNER/REPO/issues/N> [--bot <id>] [--project <id>] [--priority 0..3] [--tags a,b]
harbor task plan <id>                     # 仅拆分，生成待处理子任务
harbor task workflow <id>                 # 启动父任务与所有未完成子任务组
harbor task start <id>                    # 启动单个任务
harbor task submit <id> --note <text>     # 手动任务提交验收
harbor task accept <id>                   # 用户验收通过（服务端拒绝 Bot 自验收）
harbor task reject <id> --note <text>     # 带反馈打回修改
harbor task comment <id> --note <text>    # 添加任务评论
harbor task schedule <id> --at <ISO_DATE> [--minutes <1..525600>]
harbor task unschedule <id>
harbor task cancel <id> | archive <id> | restore <id>
harbor task delete <id> --confirm         # 需先归档并解除全部父子/依赖引用

# 2. Agent / 持久会话（session | sessions | agent）
harbor session start --project <nameOrId> [--kind <antigravity|codex|claude|...>] \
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

# 3. Git Worktree 与项目（ws | workspace | project | projects）
harbor ws list                            # 别名：ls
harbor ws create <name> [--repo <path>] [--base <ref>]
harbor ws diff <workspaceId> [--base <ref>]
harbor ws rm <workspaceId> [--destroy [--delete-branch [--force]]]

# 4. 无头 PTY 终端（term | terminal）
harbor term new --ws <workspaceId> [--cols <n>] [--rows <n>] [--cmd <command>]
harbor term ls [--ws <workspaceId>]       # 别名：list
harbor term send <sessionId> <text> [--fg-pgid <n>] [--enter|--newline]
harbor term kill <sessionId> [--signal <sig>]

# 5. 后台守护进程（daemon）
harbor start [--home <path>]
harbor daemon start [--host <addr>] [--port <port>] [--allowed-origins <origins>] [--server-entry <path>]
harbor daemon status                      # 展示 pid、socket、wsUrl 与 tokenPath（不输出明文 token）
harbor daemon stop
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
├── core/            L2   @harbor/core           核心领域服务：storage (SQLite)、event-bus、workspace (Git Worktree)、session、agent-supervisor、bot、task
├── server/          L3   @harbor/server         唯一组合根与后台守护进程：bootstrap、auth、socket-publisher、rpc-dispatcher、transport-unix/ws、LAN 网关
├── cli/             L4-A @harbor/cli            harbor CLI 客户端（运行时经 Unix Socket 连接 server）
├── frontend/        L4-B @harbor/frontend       React + Vite + xterm.js 工作台前端（运行时经 WebSocket/WSS 连接 server）
├── tests/                端到端与真实 CLI 集成测试套件
└── docs/                 系统架构、协议规范、设计系统、ADR 与开发指南
```

> 除 `server/` 作为唯一组合根可汇聚 `contracts/`、`pty/`、`agent-adapters/`、`core/` 外，其余各层严禁互相静态引用，所有跨模块依赖必须经由模块根 `index.ts` 导入。详见 [7 层模块边界规范](./docs/architecture/module-boundaries.md)。

### 技术栈

| 领域 | 核心技术与依赖 |
| :--- | :--- |
| **语言与工程化** | TypeScript `5.8`（ESM + `tsc -b` Project References）、pnpm `11` Workspace、`dependency-cruiser`、`Vitest` |
| **协议与校验** | 双平面协议（JSON-RPC 控制面 + Binary Frame 数据面）、`zod` |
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
pnpm test               # 运行单元测试与 E2E 测试 (Vitest)
pnpm test:watch         # 监听模式运行 Vitest
pnpm test:real-cli      # 运行本机已安装真实 Agent CLI 集成测试
pnpm clean              # 清理 tsc -b 构建产物
```

### 参与贡献

在提交任何代码或配置改动前，请阅读 [AGENTS.md](./AGENTS.md) 与 [标准开发流程](./docs/guides/development-workflow.md)：

1. **先对齐方案**：调研代码并明确改动边界与验证计划后再动手。
2. **独立 Worktree 开发**：从最新 `main` 切出独立 Git worktree 与功能分支，保持主工作区干净。
3. **通过质量门禁后提交**：在 worktree 内跑通 `pnpm check`（涉及前端时额外执行 `pnpm build:frontend`），遵守设计系统 Token 约束与文档同步规范。
4. **回主工作区合并并清理**：快进合入 `main` 后移除临时 worktree 与分支。

---

## 文档导航

完整知识库入口见 [`docs/README.md`](./docs/README.md)：

- **使用指南**：[任务使用指南](./docs/guides/tasks.md) · [手机局域网访问与配对](./docs/guides/lan-access.md) · [动态 Agent 插件系统](./docs/guides/agent-plugin-system.md) · [消息、事件与开发者诊断](./docs/guides/messages-and-diagnostics.md)
- **架构与运行**：[系统总体架构](./docs/architecture/system-overview.md) · [7 层模块边界规范](./docs/architecture/module-boundaries.md) · [运行时磁盘与安全边界](./docs/architecture/runtime-layout.md)
- **通信与事件协议**：[双平面通信协议 (Wire Protocol)](./docs/protocol/wire-protocol.md) · [统一 Agent 事件模型](./docs/protocol/agent-event-schema.md)
- **设计系统与交互**：[设计系统与双主题 Token](./docs/design/design-system.md) · [可复用 UI 组件库](./docs/design/component-library.md) · [Agent Chat 交互规范](./docs/design/agent-chat-ux.md)
- **工程实践与规范**：[Agent 研发约束 (AGENTS.md)](./AGENTS.md) · [标准开发流程](./docs/guides/development-workflow.md) · [新增模块与适配器指南](./docs/guides/adding-a-module.md) · [测试策略](./docs/guides/testing-strategy.md) · [文档维护规则](./docs/guides/documentation-rules.md)
- **决策与演进**：[ADR 决策索引 (ADR-0001..0014)](./docs/adr/README.md) · [演进路线与里程碑](./docs/roadmap/milestones.md) · [Orca 与 tmux 技术对标](./docs/research/orca-and-tmux-benchmark.md)
