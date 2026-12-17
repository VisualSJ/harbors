# 层级隔离与单向模块依赖规范 (Module Boundaries)

本文是 Harbors 源码物理组织结构与静态依赖边界的**强制性权威规范**（对应决策见 [ADR-0001](../adr/ADR-0001-layered-dag-isolation.md)）。

---

## 1. 两条核心铁律

1. **顶层物理隔离**：底层 `pty`、底层 `agent-adapters`、核心 `core`、命令行 `cli`、前端 `frontend` 分别位于独立顶层文件夹与独立 Workspace 包中，**严禁互相静态引用**。
2. **一文件夹一逻辑模块 + 严格单向 DAG**：每一层内部按“一个文件夹 = 一个逻辑模块”划分；外部只能从模块根 `index.ts` 导入公有接口，严禁穿透 `internal/`、严禁同级模块互引、严禁任何循环依赖。

---

## 2. 顶层 7 大物理隔离目录与依赖矩阵

```mermaid
flowchart TD
    Contracts["contracts (L0 契约层)"]
    Pty["pty (L1-A 底层 PTY 引擎)"]
    Agents["agent-adapters (L1-B 底层 Agent 适配)"]
    Core["core (L2 核心领域服务)"]
    Server["server (L3 唯一组合根 & 后台守护进程)"]
    CLI["cli (L4-A 命令行客户端)"]
    Frontend["frontend (L4-B 前端界面)"]

    Pty --> Contracts
    Agents --> Contracts
    Core --> Contracts

    Server --> Contracts
    Server --> Core
    Server --> Pty
    Server --> Agents

    CLI --> Contracts
    Frontend --> Contracts

    CLI -. "Unix Socket (运行时协议)" .-> Server
    Frontend -. "WebSocket (运行时协议)" .-> Server
```

| 当前层级 | 允许静态 `import` | 严格禁止静态 `import` |
| :--- | :--- | :--- |
| **`contracts/`** | 无（零内部依赖） | 其他全部 6 层 |
| **`pty/`** | 仅 `contracts/` | `agent-adapters/`, `core/`, `server/`, `cli/`, `frontend/` |
| **`agent-adapters/`** | 仅 `contracts/` | `pty/`, `core/`, `server/`, `cli/`, `frontend/` |
| **`core/`** | 仅 `contracts/` | `pty/`, `agent-adapters/`, `server/`, `cli/`, `frontend/` |
| **`server/`** | `contracts/`, `core/`, `pty/`, `agent-adapters/` | `cli/`, `frontend/`（且任何层不可反向依赖 `server/`） |
| **`cli/`** | 仅 `contracts/` | `pty/`, `agent-adapters/`, `core/`, `server/`, `frontend/` |
| **`frontend/`** | 仅 `contracts/` | `pty/`, `agent-adapters/`, `core/`, `server/`, `cli/` |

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

### 4.4 `core/`（L2 核心领域服务层）
```text
core/
├── event-bus/           # [Level 0] 强类型进程内事件总线与每个守护进程独立的诊断上下文
├── storage/             # [Level 0] SQLite WAL 持久化、物理尾序号、历史分页与原子事件提交
├── workspace/           # [Level 1] Git Worktree 创建、Hooks 与四重防误删状态机 -> storage, event-bus
├── session/             # [Level 1] 持久会话、能力复核与归档，通过注入的 Runtime 调用执行层
├── agent-supervisor/    # [Level 2] 双轨 Agent 生命周期协调、休眠唤醒与摘要等待 -> session, event-bus
├── worker/              # 派发、续派、结果通知与并发控制，按 Task 查询
├── task/                # 任务文档、依赖图、操作历史和界面状态投影
├── linked-work/         # 关联会话的工作记录、调度、交付及旧命令适配
├── bot/                 # [Level 3] 多 Bot 实体、SOUL/MEMORY 文件同步与对话创建 -> session
└── index.ts             # 导出领域服务构造器（由外部注入 contracts/ports 实现）
```

**会话与任务的职责边界**：关联工作调度器通过 `TaskExecutor` 获取会话整体状态。Worker 的派发、结果回报、异常核对和恢复由会话侧协调。任务界面可以展示 Worker 明细用于诊断，调度器不应根据明细自行推导会话状态。由服务端组合根装配各领域服务，保持现有单向依赖。状态语义见[任务与 Bot](./system-overview.md#34-任务与-bot)。

### 4.5 `server/`（L3 后台隐藏守护服务 & 唯一组合根）
```text
server/
├── auth/                # [Level 0] 本机 Token 与目录安全、配对凭据、设备授权及证书
├── nodes/               # [Level 0] 独立 TLS 节点连接、配对、重连和 DNS-SD 发现 -> contracts
├── socket-publisher/    # [Level 0] 原子 Unix Socket 发布 (bind .p -> link -> probe -> rename)
├── transport-common/    # [Level 0] 鉴权后帧路由、连接契约、回包编码与送达观察 -> contracts
├── process-host/        # [Level 1] Detached 子进程 Sidecar 与客户端（无业务状态，仅依赖 contracts/pty/auth/socket-publisher）
├── transport-unix/      # [Level 1] 本地 Unix Socket / Named Pipe 传输 -> auth, socket-publisher, transport-common
├── transport-ws/        # [Level 1] 回环 WS 与独立局域网 HTTPS/WSS 入口、只读静态资源 -> auth, transport-common
├── rpc-dispatcher/      # [Level 1] 协议路由、订阅分发与二进制帧转发 -> core
├── bootstrap/           # [Level 2] 唯一组合根：注入 pty + agent-adapters + process-host -> core + transports
├── process-host.ts      # Detached Sidecar 独立可执行入口 (server/dist/process-host.js)
└── index.ts
```

### 4.6 `cli/`（L4-A 命令行管理工具）
```text
cli/
├── daemon-launcher/     # [Level 0] 探测并无界面拉起后台 server
├── rpc-client/          # [Level 1] 本地 Socket 连接、重试与错误处理 -> daemon-launcher
├── cmd-daemon/          # [Level 2] harbor daemon start|stop|status -> rpc-client
├── cmd-workspace/       # [Level 2] harbor ws create|ls|rm -> rpc-client
├── cmd-terminal/        # [Level 2] harbor term new|attach|ls|send -> rpc-client
├── cmd-agent/           # [Level 2] harbor session 管理、Agent 编排和历史读取 -> rpc-client
├── entry/               # [Level 3] 参数解析与子命令注册 -> cmd-*
└── index.ts
```

### 4.7 `frontend/`（L4-B 前端界面层）
```text
frontend/
├── design-system/       # [Level 0] 无业务基础 UI 组件与样式 Token（唯一允许引用 radix-ui / lucide-react）
├── protocol-client/     # [Level 0] 回环 WS 与同源 HTTPS 配对、WSS 客户端、RPC/Binary 编解码 -> contracts
├── plugin-api/          # [Level 1] 本地消息契约、校验器与设置贡献类型 -> design-system
├── state-settings/      # [Level 1] 默认值、连接与 LAN 管理请求 -> protocol-client
├── state-workspaces/    # [Level 1] Worktree 状态与按调用方返回的 Diff 查询 -> protocol-client
├── state-terminals/     # [Level 1] 会话列表、管理操作、PTY 序号与控制权 -> protocol-client
├── state-agents/        # [Level 1] 按需历史、AgentEvent 流与审批状态 -> protocol-client
├── markdown-renderer/   # [Level 1] 通用 Markdown 解析、渲染和样式 -> design-system
├── state-tasks/         # [Level 1] 任务列表、会话目标轮询与交付物查询 -> protocol-client
├── state-bots/          # [Level 1] 多 Bot 实体与 SOUL.md/MEMORY.md 长期记忆 Store -> protocol-client
├── agent-ui/            # [Level 2] Agent 选择与状态展示 -> state-agents, design-system
├── workbench/           # [Level 2] 插件宿主、定向请求、订阅、实例表和布局恢复 -> design-system, plugin-api
├── feature-terminal/    # [Level 2] xterm.js 终端视图 -> design-system, state-terminals
├── feature-agent-chat/  # [Level 2] 原生 Agent / Bot 聊天视图 -> design-system, state-agents, markdown-renderer
├── feature-task/        # [Level 2] 任务中心、会话目标和交付预览 -> design-system, state-tasks, state-agents, markdown-renderer
├── feature-diff/        # [Level 2] Git Diff 审阅视图（按需挂载）-> design-system, state-workspaces
├── feature-developer/   # [Level 2] 本机只读诊断和调用链视图，组合入口注入读取函数 -> design-system
├── feature-settings/    # [Level 3] 设置中心与运行默认值 -> plugin-api, state-*, agent-ui, design-system
├── feature-bot/         # [Level 3] Bot 侧栏、资料与会话操作 -> plugin-api, state-bots, agent-ui, design-system
├── app-shell/           # [Level 4] 工作台导航、资源校验与会话展示上下文 -> workbench, feature-*, state-*
├── main.tsx             # [Level 5] 内置插件清单与 React 组合入口
└── index.ts
```

#### 内置工作台插件

新增与变更必须遵守[插件与模块边界规范](../guides/plugin-boundaries.md)。

按 [ADR-0006](../adr/ADR-0006-workbench-plugins.md) 及 [ADR-0007](../adr/ADR-0007-panel-lifecycle.md)，`main.tsx` 装配内置清单，按需导入 Chat、Terminal、Diff 和本机开发者工具的公开入口。每个插件可贡献零至多个面板定义。所有插件、面板、命令和菜单 ID 唯一，注册冲突按插件隔离。feature 通过公开状态层、设计系统与组合入口注入的业务回调协作，不能依赖宿主、其他 feature、protocol-client、页面壳或组合入口。

- 设置入口由各插件通过 [SettingSection](../../frontend/plugin-api/internal/settings.ts) 声明。工作台只收集已启用的贡献，AppShell 提供对象列表与连接能力，设置中心和资源侧栏共用过滤、排序和子页定义。Bot 主题记忆归 Bot，项目与 Agent 默认配置由必需插件注册。共用编辑器在装配时注入。参见[设置中心插件化设计与验收](../roadmap/settings-plugins.md)。
- 任务插件由 `main.tsx` 注册，使用 `ShellPlugin.page` 贡献侧栏入口、主区域页面和会话附加内容。AppShell 只渲染已注册且启用的贡献，不导入任务模块。页面首次进入时加载，切回会话时保留草稿并停止列表轮询，停用或更换连接时卸载。页面不写入会话标签布局。任务审核和聊天共用 Markdown 渲染器，任务附件关闭外部图片加载。
- 宿主验证启用归属和资源后执行本地命令。布局树只引用实例 ID，旧分屏恢复为单栏，保留标签与焦点。同一结构化会话允许不同定义的视图，单个 PTY 跨定义只保留一个可写视图，Diff 按工作区固定。左栏按 Bot 或项目切换标签组，分别记住最近会话。Bot 只展示自己的对话，Worker 归入所属项目。空组隐藏已挂载的面板。
- 面板通过实例绑定的工作区或会话 ID 请求业务数据。以 `workspace.diff` 为例，查询只答复对应面板，刷新或卸载使旧请求失效。工作区和会话事实继续由原有广播分发，按 ID 更新资源。宿主本地事件只在快照更新后发出，拖放无需后端布局服务。
- `sessionStorage` 按浏览器标签页及认证后端 bootId 隔离。版本 1 仅保存分组、比例、焦点、激活标签及资源引用，恢复前核对工作区、会话和 Bot 清单。关闭、停用和重置只清理本地资源，服务端归档或删除会话会反向移除对应实例。恢复会话仅更新列表。
- 导航与布局使用同一个标签页和 bootId 范围。独立保存选中的插件页、Bot 或项目标识、设置位置，以及任务中心的主机、任务编号、筛选项和视图模式。搜索正文、表单草稿与交付内容不进入导航记录。恢复远程标签前等待对应在线节点的首份目录，已经移除的资源按布局校验规则过滤。

---

## 5. 三层机器强制门禁

1. **包边界**由各层的 `package.json` 和工作区依赖声明约束。跨层调用使用包入口，同层跨模块调用使用模块的 `index.ts`。
2. **编译检查**由 `pnpm build` 按七个 TypeScript 项目引用顺序执行。随后 `pnpm check:tests` 分别按 NodeNext 与浏览器 Bundler 环境检查测试代码。两者均检查未使用的局部变量与参数。
3. **源码巡检**由 `pnpm check:arch` 执行。专用的 `tsconfig.arch.json` 将 `@harbor/*` 指回源码入口，让跨包依赖和类型导入都进入检查。跳过生成的 `dist`、`dist-types` 和测试目录。修改解析规则时可临时在 feature 中导入 `@harbor/core`，验证能触发跨层错误，然后移除该导入。

| 规则 | 检查范围 |
| --- | --- |
| `no-unresolved`、`no-circular` | 无法解析的导入和循环依赖 |
| `no-deep-internal-import` | 穿透其他模块的私有目录 |
| `isolated-layers-only-contracts` | PTY、适配器、Core、CLI、前端之间的违规引用 |
| `agents-adapters-isolated` | 适配器互引 |
| `frontend-features-isolated`、`frontend-states-isolated` | 同级业务模块互引、业务视图直连协议实现等违规引用 |
| `task-no-orchestration-implementation`、`orchestration-no-core-barrel`、`core-task-isolated`、`linked-work-only-at-composition` | 禁止任务与 Bot、Worker 互引及从 Core 聚合入口绕行 |
| `task-ui-no-orchestration-implementation`、`frontend-task-composition-only` | 任务和 Bot 的视图、状态不得相互导入。存量语义耦合见[实施记录](../roadmap/business-plugins-implementation.md) |

## 业务插件运行时

- 服务端的 [业务运行时](../../server/bootstrap/internal/business-runtime.ts) 按主机隔离固定能力与作业，组合根提供唯一时钟。选择签名版本不隐含启用授权。本机启停 v1 已批准，远端发现与公开执行协议仍需评审，详见[实施记录](../roadmap/business-plugins-implementation.md)。

- `frontend/main.tsx` 组合内置视图、共享状态和 `frontend/plugin-runtime`。后者在前端层内只依赖设计系统和 plugin-api。业务视图通过 plugin-api 使用宿主提供的状态保留能力。
- `server/bootstrap` 是唯一接入 `server/plugin-runtime` 的服务端组合根。运行时负责验签、版本和发布指针，通过注入的预检函数准备实例，不引用 core 或 RPC 实现。调度、会话和连接由宿主持有。
- 上述边界由 `pnpm check:arch` 检查。签名包入口、兼容要求与验证流程见[插件发布指南](../guides/plugin-releases.md)。

### 业务插件的执行事实和启动顺序

- Task 只管理任务文档和依赖关系，按会话信息展示当前需要的操作。会话拥有人工请求，工具授权由原适配器校验。Bot 插件负责调度、回报和恢复。Worker 只接收执行需要的关联和处置证据。
- 宿主在 `core/linked-work` 组合任务仓库与会话工作记录，处理旧任务命令、关联会话的决定与交付。Task、Session、Bot 和 Worker 均不得反向依赖该模块。Task 签名包只提供仓库工厂，不接收执行器。
- Bot 静态指令只保留通用协作约束。宿主在发送时向所属 Bot 提供关联工作的指令和任务上下文，关联解除时撤回快照。旧包的静态文字不授予权限。RPC 和节点写入均以目标主机的有效授权为准。
- 成功发布 Unix socket 并复核选择后才能接管 Worker 回报队列。编排停用时不执行恢复。重新启用后先核对，再执行调度或接收新执行。待接管实例不改变活跃发送。任务绑定仍约束原会话，独立 Worker 不阻塞无关任务插件的停用。
- SQLite 兼容列 task_id、task_binding、旧 Worker 观察队列、SDK 1 签名槽位和旧 RPC 响应仍用于回读与核对。旧包不自动获得新能力。模块入口仅供受信组合，未发布新远端契约。

### Task 精简存储和会话工作记录

任务文档只保存任务属性（含定时规则）、四态生命周期、会话关联与操作历史。操作历史由 `taskOperation` 统一筛选，保留人工留言。留言不触发新轮次，也不拼入下次执行提示。旧的会话启动事件转为关联，验收通过转为完成。

会话工作记录和交付版本由 Session 的存储接口管理，与任务文档在同一个 SQLite 事务提交。现有执行服务按工作编号（沿用任务 ID）恢复执行记录和原始事件位置。人工提交和分配会话前的执行可以没有会话 ID。对已关联会话，旧命令和会话卡片操作同一份工作记录，避免重复提交。删除任务会同时清理其工作记录和交付文件。旧协议的 `needs_me` 仍可出现在列表结果中，不写入新的任务文档。

操作历史与会话记录的升级步骤见[离线迁移](../guides/compact-tasks.md)。
