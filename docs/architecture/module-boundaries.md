# 层级隔离与单向模块依赖规范 (Module Boundaries)

本文是 Harbors 源码物理组织结构与静态依赖边界的**强制性权威规范**（对应决策见 [ADR-0001](../adr/ADR-0001-layered-dag-isolation.md)）。

---

逻辑分类、状态归属与测试责任见[模块职责](module-responsibilities.md)。

## 1. 两条核心铁律

1. **顶层物理隔离**：底层 `pty`、底层 `agent-adapters`、零业务网关 `hub`、核心 `core`、命令行 `cli`、前端 `frontend` 分别位于独立顶层文件夹与独立 Workspace 包中，**严禁互相静态引用**。
2. **一文件夹一逻辑模块 + 严格单向 DAG**：每一层内部按“一个文件夹 = 一个逻辑模块”划分；外部只能从模块根 `index.ts` 导入公有接口，严禁穿透 `internal/`、严禁同级模块互引、严禁任何循环依赖。

---

## 2. 顶层 8 大物理隔离目录与依赖矩阵

```mermaid
flowchart TD
    Contracts["contracts (L0 契约层)"]
    Pty["pty (L1-A 底层 PTY 引擎)"]
    Agents["agent-adapters (L1-B 底层 Agent 适配)"]
    Hub["hub (L1-C 统一前端网页与盲交换网关)"]
    Core["core (L2 核心领域服务)"]
    Server["server (L3 唯一组合根 & 后台守护进程)"]
    CLI["cli (L4-A 命令行客户端)"]
    Frontend["frontend (L4-B 前端界面)"]

    Pty --> Contracts
    Agents --> Contracts
    Hub --> Contracts
    Core --> Contracts

    Server --> Contracts
    Server --> Core
    Server --> Pty
    Server --> Agents
    Server --> Hub

    CLI --> Contracts
    Frontend --> Contracts

    CLI -. "Unix Socket (运行时协议)" .-> Server
    Frontend -. "WebSocket + E2EE (运行时协议)" .-> Hub
    Server -. "出站 WebSocket + E2EE (多 Hub 接入)" .-> Hub
```

| 当前层级 | 允许静态 `import` | 严格禁止静态 `import` |
| :--- | :--- | :--- |
| **`contracts/`** | 无（零内部依赖） | 其他全部 7 层 |
| **`pty/`** | 仅 `contracts/` | `agent-adapters/`, `hub/`, `core/`, `server/`, `cli/`, `frontend/` |
| **`agent-adapters/`** | 仅 `contracts/` | `pty/`, `hub/`, `core/`, `server/`, `cli/`, `frontend/` |
| **`hub/`** | 仅 `contracts/` | `pty/`, `agent-adapters/`, `core/`, `server/`, `cli/`, `frontend/` |
| **`core/`** | 仅 `contracts/` | `pty/`, `agent-adapters/`, `hub/`, `server/`, `cli/`, `frontend/` |
| **`server/`** | `contracts/`, `core/`, `pty/`, `agent-adapters/`, `hub/` | `cli/`, `frontend/`（且任何层不可反向依赖 `server/`） |
| **`cli/`** | 仅 `contracts/` | `pty/`, `agent-adapters/`, `hub/`, `core/`, `server/`, `frontend/` |
| **`frontend/`** | 仅 `contracts/` | `pty/`, `agent-adapters/`, `hub/`, `core/`, `server/`, `cli/` |

---

## 3. 单模块物理结构标准

所有层级内的每一个逻辑模块目录均统一采用如下结构：

```text
<module-name>/
├── index.ts          # 唯一合法对外导出入口 (Public API Barrel)
├── types.ts          # （可选）模块公有/局部类型
└── internal/         # 私有实现文件（外部禁止深层引用）

tests/unit/<layer>/<module-name>/  # 独立单元测试
```

---

## 4. 各层级内部逻辑模块与单向 DAG 清单

规则约定：只允许较高 Level 单向依赖较低 Level；同一 Level 的平铺模块之间默认禁止互相引用。

### 4.1 `contracts/`（L0 契约层）
```text
contracts/
├── primitives/          # [Level 0] 基础 ID、错误码、Result、时间戳
├── events/              # [Level 1] TerminalEvent / AgentEvent / WorkspaceEvent -> primitives
├── ports/               # [Level 2] IPtyRuntime / IProcessHostClient / IAgentRegistry / IStorage -> primitives, events
├── wire/                # [Level 2] JSON-RPC Schema / Binary Frame / Capabilities -> primitives, events
└── index.ts
```

### 4.2 `pty/`（L1-A 底层 PTY 引擎层）
```text
pty/
├── process-spawn/       # [Level 0] OS PTY 启动封装 (node-pty / tmux / Rust bridge)
├── foreground-probe/    # [Level 0] 前台进程组 fg_pgid 与 argv 探测
├── flow-control/        # [Level 0] 有界队列与 pause/resume 背压控制
├── vt-emulator/         # [Level 0] @xterm/headless + SerializeAddon 快照与 OSC 扫描
├── session-runtime/     # [Level 1] 组合以上 4 个原子模块，实现 IPtyRuntime
└── index.ts             # 导出 createPtyRuntime 与 spawnPtyProcess 底层进程原语
```

### 4.3 `agent-adapters/`（L1-B 底层 Agent 适配层）
```text
agent-adapters/
├── event-normalizer/    # [Level 0] 流式解析与标准 AgentEvent 归一化工具
├── process-detector/    # [Level 0] 基于纯进程快照识别 Agent 类型（不引用 pty/）
├── hook-bridge/         # [Level 0] 外部 CLI Hook 回调信号解析
├── plugin-loader/       # [Level 0] 动态插件目录发现、校验与本机 PATH 二进制探测
├── antigravity-adapter/ # [Level 1] Antigravity CLI (agy) 适配 -> event-normalizer
├── codex-adapter/       # [Level 1] Codex CLI 适配 -> event-normalizer
├── claude-adapter/      # [Level 1] Claude Code 适配 -> event-normalizer
├── acp-adapter/         # [Level 1] 通用 ACP 协议适配 -> event-normalizer
├── generic-pty-adapter/ # [Level 1] 未知 CLI 兜底适配 -> event-normalizer
├── adapter-registry/    # [Level 2] 动态注册表 (register/unregister/catalog) -> Level 0 & 1
└── index.ts             # 仅导出 createAgentRegistry 与 loadAgentPluginsIntoRegistry
```
> 每个 `*-adapter/` 文件夹都是完全孤立的模块，禁止互相引用。

### 4.3.1 `hub/`（L1-C 统一前端网页与盲交换网关层，详见 [ADR-0019](../adr/ADR-0019-unified-multi-hub-e2ee-gateway.md)）
```text
hub/
├── auth-gate/           # [Level 0] --secret HMAC 准入与 --public Ed25519 挑战防伪、多维配额限流及 4 MiB 帧上限 -> contracts
├── router/              # [Level 0] 内存态节点验签登记、--public 强制 paired_only 全隐身过滤、E2EE 信封盲转与 RTT 测量 -> contracts
├── web-host/            # [Level 0] 可选托管静态 frontend/dist（SPA 入口与严格 CSP/安全响应头） -> contracts
├── server/              # [Level 1] 组合 HTTP/HTTPS + WebSocket (/ws) 网关实例 createHubServer -> auth-gate, router, web-host
├── cli.ts               # [Level 2] 独立服务器启动与密钥生成可执行入口 harbor-hub (start --public|--secret / keygen)
└── index.ts             # 仅导出 createHubServer 等公有装配接口（零 SQLite、零 PTY、零 Agent 依赖）
```

### 4.4 `core/`（L2 核心领域服务层）
```text
core/
├── event-bus/           # [Level 0] 强类型进程内事件总线与每个守护进程独立的诊断上下文
├── storage/             # [Level 0] SQLite WAL 持久化、物理尾序号、历史分页与原子事件提交
├── workspace/           # [Level 1] Git Worktree 创建、Hooks 与四重防误删状态机 -> storage, event-bus
├── session/             # [Level 1] 持久会话、能力复核与归档，通过注入的 Runtime 调用执行层
├── agent-supervisor/    # [Level 2] 双轨 Agent 生命周期协调、休眠唤醒与摘要等待 -> session, event-bus
├── worker/              # [Level 2] 派发、续派、结果通知与并发控制 -> session, event-bus
├── task/                # [独立扩展] 个人任务看板：任务文档、依赖图、周期规则与操作历史（零会话/Bot/Worker 依赖）
├── evolution/           # [独立扩展] Bot 记忆后台提炼：0 Token 信号筛选、replyOnly 提取与 Checkbox CAS 候选写入（零核心子模块依赖）
├── bot/                 # [Level 3] 多 Bot 实体、SOUL/MEMORY 文件同步与对话创建 -> session
└── index.ts             # 导出领域服务构造器（由外部注入 contracts/ports 实现）
```

**核心编排与个人任务看板的职责隔离**：`core/task` 是纯独立的个人任务看板领域模块，仅依赖契约与 SQLite，不持有任何会话、Bot 或 Worker 引用，也不注入提示词或锁定会话输入。Worker 的派发、结果回报、异常核对和恢复完全由会话与 Bot 编排侧协调。由服务端组合根按独立业务插件槽位装配，保持严格单向依赖。详见[系统总体逻辑架构](./system-overview.md#34-botworker-与个人任务看板)。

### 4.5 `server/`（L3 后台隐藏守护服务 & 唯一组合根）
```text
server/
├── auth/                # [Level 0] 本机 Token 与目录安全、Ed25519 节点/浏览设备公钥授权表及 SAS 核验
├── nodes/               # [Level 0] 多 Hub 并发出站连接池、按 nodeId 去重与最低 RTT 自动择优切路、E2EE 节点通道 -> contracts, hub
├── plugin-runtime/      # [Level 0] 签名业务插件验签、版本切换与发布指针管理（仅由 bootstrap 装配）
├── socket-publisher/    # [Level 0] 原子 Unix Socket 发布 (bind .p -> link -> probe -> rename)
├── transport-common/    # [Level 0] 鉴权后帧路由、连接契约、回包编码与送达观察 -> contracts
├── process-host/        # [Level 1] Detached 子进程 Sidecar 与客户端（无业务状态，仅依赖 contracts/pty/auth/socket-publisher）
├── transport-unix/      # [Level 1] 本地 Unix Socket / Named Pipe 传输 -> auth, socket-publisher, transport-common
├── transport-ws/        # [Level 1] 内嵌本机 127.0.0.1 / 局域网共享 Hub 网关装配与本机静态资源入口 -> auth, transport-common, hub
├── rpc-dispatcher/      # [Level 1] 协议路由、订阅分发与二进制帧转发 -> core
├── bootstrap/           # [Level 2] 唯一组合根：注入 pty + agent-adapters + process-host + hub -> core + transports
├── process-host.ts      # Detached Sidecar 独立可执行入口 (server/dist/process-host.js)
└── index.ts
```

### 4.6 `cli/`（L4-A 命令行管理工具）
```text
cli/
├── daemon-launcher/     # [Level 0] 探测并无界面拉起后台 server
├── rpc-client/          # [Level 1] 本地 Socket 连接、重试与错误处理 -> daemon-launcher
├── cmd-daemon/          # [Level 2] harbor daemon / harbor hub 连接与配对管理 -> rpc-client
├── cmd-workspace/       # [Level 2] harbor ws create|ls|rm -> rpc-client
├── cmd-terminal/        # [Level 2] harbor term new|attach|ls|send -> rpc-client
├── cmd-agent/           # [Level 2] harbor session / harbor agent 插件与编排管理 -> rpc-client
├── entry/               # [Level 3] 参数解析与子命令注册 -> cmd-*
└── index.ts
```

### 4.7 `frontend/`（L4-B 前端界面层）
```text
frontend/
├── design-system/       # [Level 0] 无业务基础 UI 组件与样式 Token（唯一允许引用 radix-ui / lucide-react）
├── protocol-client/     # [Level 0] 回环 WS 与统一 Hub E2EE 通道（#pair + 6 位 SAS 握手、AEAD 帧编解码、构建哈希清单校验）-> contracts
├── plugin-api/          # [Level 1] 本地消息契约、校验器与设置贡献类型 -> design-system
├── state-settings/      # [Level 1] 默认值、连接与 LAN 管理请求 -> protocol-client
├── state-workspaces/    # [Level 1] Worktree 状态与按调用方返回的 Diff 查询 -> protocol-client
├── state-terminals/     # [Level 1] 会话列表、管理操作、PTY 序号与控制权 -> protocol-client
├── state-agents/        # [Level 1] 按需历史、AgentEvent 流与审批状态 -> protocol-client
├── markdown-renderer/   # [Level 1] 通用 Markdown 解析、渲染和样式 -> design-system
├── state-tasks/         # [Level 1] 个人任务看板列表查询与变更请求 -> protocol-client
├── state-bots/          # [Level 1] 多 Bot 实体与 SOUL.md/MEMORY.md 长期记忆 Store -> protocol-client
├── state-resources/     # [Level 1] 绑定来源主机的会话附件分块流式读取 -> protocol-client
├── agent-ui/            # [Level 2] Agent 选择与状态展示 -> state-agents, design-system
├── plugin-runtime/      # [Level 2] 前端签名插件发布加载与版本管理面板 -> design-system, plugin-api
├── workbench/           # [Level 2] 插件宿主、定向请求、订阅、实例表和布局恢复 -> design-system, plugin-api
├── feature-terminal/    # [Level 2] xterm.js 终端视图 -> design-system, state-terminals
├── feature-agent-chat/  # [Level 2] 原生 Agent / Bot 聊天视图 -> design-system, state-agents, markdown-renderer
├── feature-task/        # [Level 2] 独立可选任务看板（清单、三栏看板、层级、循环规则与只读对话镜像）-> design-system, state-tasks, markdown-renderer
├── feature-developer/   # [Level 2] 目标主机只读诊断和调用链视图，组合入口注入读取函数 -> design-system
├── feature-settings/    # [Level 3] 设置中心与运行默认值 -> plugin-api, state-*, agent-ui, design-system
├── feature-bot/         # [Level 3] Bot 侧栏、资料与会话操作 -> plugin-api, state-bots, agent-ui, design-system
├── app-shell/           # [Level 4] 工作台导航、资源校验与会话展示上下文 -> workbench, feature-*, state-*
├── main.tsx             # [Level 5] 内置插件清单与 React 组合入口
└── index.ts
```

#### 内置工作台插件

新增与变更必须遵守[插件与模块边界规范](./plugin-boundaries.md)。

按 [ADR-0006](../adr/ADR-0006-workbench-plugins.md) 及 [ADR-0007](../adr/ADR-0007-panel-lifecycle.md)，`main.tsx` 装配内置清单，按需导入 Chat、Terminal 和目标主机开发者工具的公开入口。每个插件可贡献零至多个面板定义。所有插件、面板、命令和菜单 ID 唯一，注册冲突按插件隔离。feature 通过公开状态层、设计系统与组合入口注入的业务回调协作，不能依赖宿主、其他 feature、protocol-client、页面壳或组合入口。

- 设置入口由各插件通过 [SettingSection](../../frontend/plugin-api/internal/settings.ts) 声明。工作台只收集已启用的贡献，AppShell 提供对象列表与连接能力，设置中心统一过滤、排序并展示子页（仅含平台全局设置与 Bot 角色设置，不设项目配置页；连接与配对统一收口在「设备与连接」单页的「接入枢纽」与「已授权主机与浏览设备」两块）。Bot 菜单传入目标标识直接定位设置中心；Bot 角色记忆、专题笔记与 Bot 自身默认运行配置归 Bot 插件（桌面与已授权手机浏览器 100% 对等可用），全局默认 Agent 配置由设置插件注册。共用编辑器在装配时注入。参见 [ADR-0014](../adr/ADR-0014-settings-center.md)。
- 任务插件由 `main.tsx` 注册，使用 `ShellPlugin.page` 贡献第一栏同构入口、标准第二栏 7 清单二级导航槽位、共享统一 `44px` 顶栏的主区域任务画布和可选全局搜索结果，不在会话面板内挂载任务横幅、验收附件或会话锁。AppShell 只渲染已注册且启用的贡献并注入本机与已配对主机上的可用 Bot 候选、会话只读摘要与跳转到对话回调，不导入任务内部模块。页面首次进入时加载，切回会话时保留草稿并停止列表轮询，停用或更换连接时卸载。任务说明和聊天共用 Markdown 渲染器，任务说明关闭外部图片加载。
- 宿主验证启用归属和资源后执行本地命令。主工作区采用**纯粹单会话专注视图**（无顶部多会话标签栏、无内置 Diff 面板、无左右分屏），永远 100% 全宽呈现当前选中的那 1 条 Agent 对话或持久终端（桌面端支持一键「专注模式」临时收起左侧两栏）；第二栏作为唯一会话与终端切换器按 Bot 或项目范围分别记住最近会话。Worker 在项目中执行，从发起 Bot 或所属项目打开时保留对应导航范围。
- 面板通过实例绑定的工作区或会话 ID 请求业务数据。工作区和会话事实继续由原有广播分发，按 ID 更新资源。宿主本地事件只在快照更新后发出。
- `sessionStorage` 按浏览器标签页及认证后端 bootId 隔离。保存侧栏宽度、当前范围、焦点及选中会话引用，恢复前核对工作区、会话和 Bot 清单。关闭、停用和重置只清理本地资源，服务端归档或删除会话会反向移除对应实例。恢复会话仅更新列表。
- 导航与布局使用同一个标签页和 bootId 范围。独立保存选中的插件页、Bot 或项目标识、设置位置，以及任务中心的清单、任务编号、筛选项和视图模式。搜索正文、表单草稿与个人备注草稿不进入导航记录。恢复远端会话选择前等待对应在线节点的首份目录，已经移除的资源按布局校验规则过滤。

---

## 5. 三层机器强制门禁

1. **包边界**由各层的 `package.json` 和工作区依赖声明约束。跨层调用使用包入口，同层跨模块调用使用模块的 `index.ts`。
2. **编译检查**由 `pnpm build` 按八个 TypeScript 项目引用顺序执行。随后 `pnpm check:tests` 分别按 NodeNext 与浏览器 Bundler 环境检查测试代码。两者均检查未使用的局部变量与参数。
3. **源码巡检**由 `pnpm check:arch` 执行。专用的 `tsconfig.arch.json` 将 `@harbor/*` 指回源码入口，让跨包依赖和类型导入都进入检查。跳过生成的 `dist`、`dist-types`。扫描入口包含 `tests/`，禁止生产模块依赖测试、Harness 引用业务 Fixture 或用例、Fixture 引用用例，类型导入同样检查。测试辅助代码沿用已有命名与职责，新增形式时用正反例验证匹配范围。修改解析规则时可临时在 feature 中导入 `@harbor/core`，验证能触发跨层错误，然后移除该导入。

| 规则 | 检查范围 |
| --- | --- |
| `no-unresolved`、`no-circular` | 无法解析的导入和循环依赖 |
| `no-deep-internal-import` | 穿透其他模块的私有目录 |
| `isolated-layers-only-contracts`、`hub-only-contracts` | `pty`、`agent-adapters`、`hub`、`core`、`cli`、`frontend` 之间的违规互引，以及确保 `hub/` 仅依赖 `contracts/`（仅 `server/` 可内嵌引用 `hub/`） |
| `agents-adapters-isolated` | 适配器互引 |
| `frontend-features-isolated`、`frontend-states-isolated` | 同级业务模块互引、业务视图直连协议实现等违规引用 |
| `task-no-orchestration-implementation`、`orchestration-no-core-barrel`、`core-task-isolated` | 禁止 `core/task` 与会话、Bot、Worker 互引及从 Core 聚合入口绕行 |
| `core-evolution-isolated`、`evolution-no-core-implementation` | 禁止 `core/evolution` 与 `core/` 其余子模块互引，所有读写与提取能力仅由 `server/bootstrap` 组合根注入 |
| `task-ui-no-orchestration-implementation`、`frontend-task-composition-only` | 任务与聊天、Bot 的视图和状态不得相互导入 |

## 业务插件运行时

- 服务端的 [业务运行时](../../server/bootstrap/internal/business-runtime.ts) 按主机隔离固定能力与作业，组合根提供唯一时钟。选择签名版本不隐含启用授权。可信工作台可管理目标主机启停，公开执行协议另行评审，详见[实施记录归档](../roadmap/archive/2026-12-business-plugins.md)。

- `frontend/main.tsx` 组合内置视图、共享状态和 `frontend/plugin-runtime`。后者在前端层内只依赖设计系统和 plugin-api。业务视图通过 plugin-api 使用宿主提供的状态保留能力。
- `server/bootstrap` 是唯一接入 `server/plugin-runtime` 的服务端组合根。运行时负责验签、版本和发布指针，通过注入的预检函数准备实例，不引用 core 或 RPC 实现。调度、会话和连接由宿主持有。
- 上述边界由 `pnpm check:arch` 检查。签名包入口、兼容要求与验证流程见[插件发布指南](../guides/usage/plugin-releases.md)。

### 业务插件的执行事实和启动顺序

- `task` 插件提供 `task.manage`，管理个人漫游账本、父子与前置依赖、HLC 增量日志、本机合并回滚快照和 `scheduler`。新建、预选 Bot、计划日期到达、依赖解除和同步提交均不能单独启动任务。只有本人显式启动或已配置的定时、循环规则触发，才进入[派发流程](../design/features/task.md#显式启动派发与手动绑定的共存边界)。
- 整批同步提交后核实已启动任务的依赖、关联会话和目标状态。满足条件时由目标 Bot 所在主机按预留 ID 幂等开聊，发送结构化首条消息。任务扩展负责组织内容，不向 Bot 注入任务系统指令。单 Bot 可并行处理多项任务，主机默认最多同时运行 4 条任务对话。未投递且离线时等待，结果未知时先核实。
- `bot` 插件提供 `bot.execute`，独立负责委派、Worker 编排和 `reports` 回报队列。纯计算节点无需启用 `task` 即可作为关联或委派目标。停用 Bot 后个人待办仍可使用。
- 结构化会话的原生工具授权由对应适配器校验，平台不维护额外的会话内确认卡片存储。Task 签名包只提供任务仓库工厂（`createTaskRepository`），不接收执行器。
- Bot 指令只拼装通用平台协作协议（含未预期改动/目录冲突先提醒确认的自然提示）、当前 Bot 的角色与长期记忆，不包含任何任务系统指令。RPC 和节点写入均以目标主机的有效授权为准。
- 成功发布 Unix socket 并复核选择后才能接管 Worker 回报队列。编排停用时不执行恢复；重新启用后先核对，再接收新执行或发送回报。待接管实例不改变活跃发送。

### Task 漫游账本与本机合并回滚存储

`core/task` 在本地 SQLite 中按“共享终态层 + 本机私有审计层”维护四类表（详见 [ADR-0018](../adr/ADR-0018-roaming-task-ledger-and-local-merge-reflog.md)）：
1. **`tasks`（物化当前视图表）**：主键采用全局唯一紧凑 `TaskUid`（`<8位节点前缀>-<ULID>`，兼容保留存量整数 `legacy_local_id` 索引；循环生成实例采用确定性 `rec-<ruleUid>-<slotIndex>`），保存任务属性、跨机会话引用列表 `sessionIds[]`（含主机/标题只读离线快照）、四态生命周期（`todo | in_progress | done | cancelled`）与 `deleted_hlc` 删除墓碑（实时状态投影 `sessionMirrors` 仅在查询时只读组装，不落入任务表）。
2. **`task_mutations`（跨账本节点同步的 HLC 增量日志表）**：按 `(origin_node_id, origin_seq)` 记录标量 LWW、集合元素增删（`added_hlc` / `removed_hlc`）、Delete-Wins 墓碑与备注追加；合并事务内对离线并发依赖成环执行确定性自动破环。
3. **`task_sync_peers`（本机私有表）**：记录显式开启「共享个人任务账本」的对端节点及 `VersionVector` 同步水位。
4. **`task_merge_batches` & `task_merge_undo_entries`（本机私有 `reflog` 表，绝不跨机同步）**：记录每次合入批次与合入前本机旧值 `Before-Image`，支撑公私误混库时一键断连物理抹除（Purge）回滚。删除或回滚任务卡片不会级联删除已产生的独立对话历史。

操作历史的离线清理步骤见[离线迁移](../guides/usage/compact-tasks.md)。
