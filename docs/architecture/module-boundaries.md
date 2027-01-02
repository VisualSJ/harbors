# 层级隔离与单向模块依赖规范 (Module Boundaries)

本文是 Harbors 源码物理组织结构与静态依赖边界的**强制性权威规范**（对应决策见 [ADR-0001](../adr/ADR-0001-layered-dag-isolation.md)）。

---

逻辑分类、状态归属与测试责任见[模块职责](module-responsibilities.md)。

## 1. 静态依赖规则

1. 8 个顶层包按 L0–L4 分层。跨包导入只允许下表列出的方向。图中虚线表示运行时通信，不授予导入权限。
2. 每个逻辑模块独立成目录，只通过根 `index.ts` 公开接口。禁止穿透 `internal/`、同级模块互引和循环依赖。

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
    Frontend -. "本机工作台代理 WebSocket" .-> Server
    Frontend -. "远程 WebSocket + E2EE" .-> Hub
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

较高 Level 才能依赖较低 Level，同级默认隔离，独立扩展另受专门规则约束。目录树中的 `->` 表示允许的依赖方向，仍须满足模块隔离规则。核对实际导入时使用下方的依赖检查命令。

### 4.1 `contracts/`（L0 契约层）
```text
contracts/
├── primitives/          # [Level 0] 基础 ID、错误码、Result、时间戳
├── events/              # [Level 1] TerminalEvent / AgentEvent / WorkspaceEvent -> primitives
├── compat/              # [Level 0] 协议协商、能力交集、安全下限与相邻代转换链
├── ports/               # [Level 2] IPtyRuntime / IProcessHostClient / IAgentRegistry / IStorage -> primitives, events
├── wire/                # [Level 2] JSON-RPC Schema / Binary Frame / Capabilities -> primitives, events, compat
└── index.ts
```

### 4.2 `pty/`（L1-A 底层 PTY 引擎层）
```text
pty/
├── process-spawn/       # [Level 0] Python PTY 桥接与 pipe 降级
├── foreground-probe/    # [Level 0] 前台进程组 fg_pgid 与 argv 探测
├── flow-control/        # [Level 0] 有界队列与 pause/resume 背压控制
├── vt-emulator/         # [Level 0] @xterm/headless + SerializeAddon 快照与 OSC 扫描
├── session-runtime/     # [Level 1] 实现 IPtyRuntime -> process-spawn, foreground-probe, flow-control, vt-emulator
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
├── adapter-registry/    # [Level 2] 动态注册表 (register/unregister/catalog) -> event-normalizer, hook-bridge, plugin-loader, process-detector
└── index.ts             # 公开注册表、插件管理器、驱动工厂、模型查询以及加载、验证与分发接口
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
├── worker/              # [Level 2] 派发、续派、结果通知与并发控制 -> session, event-bus, storage, workspace
├── task/                # [独立扩展] 个人任务看板：任务文档、依赖图、周期规则与操作历史（零会话/Bot/Worker 依赖）
├── evolution/           # [独立扩展] Bot 记忆后台提炼：0 Token 信号筛选、replyOnly 提取与 Checkbox CAS 候选写入（零核心子模块依赖）
├── bot/                 # [Level 3] 多 Bot 实体、SOUL/MEMORY 文件同步与对话创建 -> session
└── index.ts             # 导出领域服务构造器（由外部注入 contracts/ports 实现）
```

`core/task` 可以保存目标 Bot 标识、会话书签和离线快照，不依赖 Session、Bot 或 Worker 的服务实现。组合根负责能力装配，见[模块职责](module-responsibilities.md)。

### 4.5 `server/`（L3 后台隐藏守护服务 & 唯一组合根）
```text
server/
├── auth/                # [Level 0] 本机 Token 与目录安全、Ed25519 节点/浏览设备公钥授权表及 SAS 核验
├── nodes/               # [Level 0] 内嵌 LAN Hub、外部连接、节点去重、路径选择与 E2EE 通道 -> contracts, hub
├── socket-publisher/    # [Level 0] 原子 Unix Socket 发布 (bind .p -> link -> probe -> rename)
├── transport-common/    # [Level 0] 鉴权后帧路由、连接契约、回包编码与送达观察 -> contracts
├── process-host/        # [Level 1] Detached 子进程 Sidecar 与客户端（无业务状态，仅依赖 contracts/pty/auth/socket-publisher）
├── transport-unix/      # [Level 1] 本地 Unix Socket / Named Pipe 传输 -> auth, socket-publisher, transport-common
├── transport-ws/        # [Level 1] 本机 WebSocket、HTTP 附件和预览 -> auth, transport-common, core（附件类型和图片判断）
├── rpc-dispatcher/      # [Level 1] 协议路由、订阅分发与二进制帧转发 -> core, auth, transport-common
├── bootstrap/           # [Level 2] 守护进程组合根 -> auth, nodes, process-host, rpc-dispatcher, transport-unix, transport-ws, core, pty, agent-adapters（Hub 经 nodes 接入）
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
├── entry/               # [Level 3] 参数解析与子命令注册 -> cmd-daemon, cmd-workspace, cmd-terminal, cmd-agent, rpc-client
└── index.ts
```

### 4.7 `frontend/`（L4-B 前端界面层）
```text
frontend/
├── design-system/       # [Level 0] 无业务基础 UI 组件与样式 Token（唯一允许引用 @itharbors/ui-* 和 lucide-react）
├── protocol-client/     # [Level 0] 回环 WS 与统一 Hub E2EE 通道（#pair + 6 位 SAS 握手、AEAD 帧编解码、构建哈希清单校验）-> contracts
├── plugin-api/          # [Level 1] 本地消息契约、校验器与设置贡献类型 -> design-system
├── state-connection/    # [Level 1] 连接状态、自启、Hub 网关、配对门禁与多机节点目录 -> protocol-client
├── state-settings/      # [Level 1] 运行默认值（settings.read/save/discoverModels）与通用设置资源上下文 -> protocol-client
├── state-workspaces/    # [Level 1] 项目列表、注册、创建、修改、移除和目录查询 -> protocol-client
├── state-terminals/     # [Level 1] 会话列表、管理操作、PTY 序号与控制权 -> protocol-client
├── state-agents/        # [Level 1] 按需历史、AgentEvent 流与审批状态 -> protocol-client
├── markdown-renderer/   # [Level 1] 通用 Markdown 解析、渲染和样式 -> design-system
├── state-tasks/         # [Level 1] 个人任务看板列表查询与变更请求 -> protocol-client
├── state-bots/          # [Level 1] 多 Bot 实体与 SOUL.md/MEMORY.md 长期记忆 Store -> protocol-client
├── state-resources/     # [Level 1] 按连接、来源主机、会话、回合、父文档、路径和内联策略隔离文件读取。复核权限与版本后复用内存缓存（最多 128 项、32 MiB），连接重置时清空。文件和附件共用 protocol-client 的并发请求池机制，附件不缓存 -> protocol-client
├── agent-ui/            # [Level 2] Agent 选择、运行默认值表单与状态展示 -> state-agents, design-system
├── workbench/           # [Level 2] 插件宿主、定向请求、订阅、实例表和布局恢复 -> design-system, plugin-api
├── feature-settings/    # [Level 2] 纯设置中心框架（导航、搜索、草稿守卫、多目标与多 Tab 承载）-> design-system, plugin-api
├── feature-terminal/    # [Level 2] xterm.js 终端视图与终端偏好设置 -> design-system, plugin-api, state-terminals
├── feature-agent-chat/  # [Level 3] 原生 Agent / Bot 聊天视图 -> design-system, plugin-api, state-agents, state-resources, state-settings, markdown-renderer, agent-ui
├── feature-task/        # [Level 2] 独立可选任务看板（任务树、标记顺序、循环规则与会话镜像）-> design-system, state-tasks, state-connection, markdown-renderer, plugin-api
├── feature-developer/   # [Level 2] 目标主机只读诊断和调用链视图，组合入口注入读取函数 -> design-system、state-connection（仅唤醒合并）
├── feature-agent/       # [Level 3] 各插件运行默认值、适配器管理与配额菜单 -> plugin-api, state-agents, state-workspaces, state-settings, agent-ui, design-system
├── feature-bot/         # [Level 3] Bot 侧栏、资料、人设、记忆、默认设置与会话操作插件 -> plugin-api, state-bots, state-agents, state-settings, agent-ui, design-system, markdown-renderer
├── feature-connection/  # [Level 3] 启动前门禁、连接状态挂件与三子页连接/多机/设备管理插件 -> plugin-api, state-connection, design-system
├── app-shell/           # [Level 4] 工作台导航、插件槽位承载、资源校验与会话展示上下文（严禁依赖任何业务 feature-*）-> workbench, feature-settings, agent-ui, design-system, plugin-api, protocol-client, state-agents, state-bots, state-connection, state-settings, state-terminals, state-workspaces
└── main.tsx             # [Level 5] 内置插件清单与 React 组合入口
```

#### 静态依赖核对

运行 `pnpm check:arch` 检查依赖规则。需要逐项核对时，从仓库根目录导出当前工作树的依赖图。

```sh
pnpm exec depcruise --config .dependency-cruiser.cjs -T json \
  contracts pty agent-adapters hub core server cli frontend
```

1. 按 `source` 与 `dependencies[].resolved` 的顶层包去重，对照第 2 节的矩阵。类型导入也计入，运行时通信不计入。
2. 在包内按一级模块目录去重，分别列出入口文件和静态资源。比如外壳使用的 `public/` 图标不属于业务模块。
3. 将实际模块依赖与第 4 节的允许方向逐项比较。允许方向可以没有实际导入，例如 Worker 的运行时协作通过注入完成。新增导入须能说明职责和验证范围，不能据此自动放宽矩阵。

Core 的层级表与独立扩展登记见[依赖门禁](../../.dependency-cruiser.cjs)。新增模块必须先登记。下图虚线表示运行时注入或回调，不能据此添加静态导入。

```mermaid
flowchart LR
  Bootstrap[server/bootstrap] -. 注入任务服务 .-> Plugins[业务插件组合器]
  Bootstrap -. 注入 Bot 启动与状态查询 .-> Plugins
  Main[frontend/main.tsx] -. 注册任务页 .-> Shell[工作台宿主]
  Shell -. 导航回调 .-> Task[任务页]
```

#### 内置工作台插件

新增与变更必须遵守[插件与模块边界规范](./plugin-boundaries.md)。

`frontend/main.tsx` 组合内置插件。插件通过 `feature` 声明浏览能力与资源关系，通过 `objectViews` 或会话 `panels` 提供对象视图，通过 `chromeWidgets`、`overlays`、`sessionDetails` 和 `SettingSection` 扩展全局状态、浮层、详情及设置。工作台宿主管理注册、命令、订阅与实例。外壳决定布局。详见[插件边界](plugin-boundaries.md)与[接入指南](../guides/contributing/adding-a-module.md)。

布局与导航按浏览器标签页和后端 `bootId` 隔离。恢复前检查当前资源，远端项等待对应主机目录；已移除的资源过滤掉。表单草稿、搜索正文和个人备注不写入导航记录。停用视图只清理本地资源。交互见[工作台](../design/workbench.md)。

## 5. 三层机器强制门禁

1. **包边界**由各层的 `package.json` 和工作区依赖声明约束。跨层调用使用包入口，同层跨模块调用使用模块的 `index.ts`。
2. **编译检查**由 `pnpm build` 按八个 TypeScript 项目引用顺序执行。随后 `pnpm check:tests` 分别按 NodeNext 与浏览器 Bundler 环境检查测试代码。两者均检查未使用的局部变量与参数。
3. **源码巡检**由 `pnpm check:arch` 执行。专用的 `tsconfig.arch.json` 将 `@harbor/*` 指回源码入口，让跨包依赖和类型导入都进入检查。跳过生成的 `dist`、`dist-types`。扫描入口包含 `tests/`，禁止生产模块依赖测试、Harness 引用业务 Fixture 或用例、Fixture 引用用例，类型导入同样检查。辅助代码按 `*-harness.ts(x)`、`*-fixture.ts(x)` 及 `harness/`、`harnesses/`、`fixture/`、`fixtures/` 目录识别，新增形式时用正反例验证匹配范围。修改解析规则时可临时在 feature 中导入 `@harbor/core`，验证能触发跨层错误，然后移除该导入。

| 规则 | 检查范围 |
| --- | --- |
| `no-unresolved`、`no-circular` | 无法解析的导入和循环依赖 |
| `no-deep-internal-import` | 生产模块禁止穿透其他模块的私有目录（`tests/` 豁免，允许测试代码按需直接导入 `internal/`） |
| `isolated-layers-only-contracts`、`hub-only-contracts` | `pty`、`agent-adapters`、`hub`、`core`、`cli`、`frontend` 之间的违规互引，以及确保 `hub/` 仅依赖 `contracts/`（仅 `server/` 可内嵌引用 `hub/`） |
| `agents-adapters-isolated` | 适配器互引 |
| `frontend-features-isolated`、`frontend-states-isolated` | 同级业务模块互引、业务视图直连协议实现等违规引用 |
| `frontend-settings-framework-pure`、`frontend-shell-no-domain-features` | 守护 `feature-settings` 仅依赖 `design-system` 与 `plugin-api`（100% 纯框架），并阻断 `app-shell` 静态导入任何业务 `feature-*` 插件 |
| `task-no-orchestration-implementation`、`orchestration-no-core-barrel`、`core-task-isolated` | 禁止 `core/task` 与会话、Bot、Worker 互引及从 Core 聚合入口绕行 |
| `core-evolution-isolated`、`evolution-no-core-implementation` | 禁止 `core/evolution` 与 `core/` 其余子模块互引，所有读写与提取能力仅由 `server/bootstrap` 组合根注入 |
| `task-ui-no-orchestration-implementation`、`frontend-task-composition-only` | 任务与聊天、Bot 的视图和状态不得相互导入 |

## 业务模块运行时与 Agent 插件边界

- 服务端的 [业务运行时](../../server/bootstrap/internal/business-runtime.ts) 按主机隔离内置 `task` 与 `bot` 模块的能力与后台作业，组合根提供唯一时钟，并通过 `config/business-v1.json` 持久化主机级启停开关。可信工作台与本机 CLI（`harbor daemon modules`）可管理目标主机启停，见[控制协议](../protocol/business-plugin-control.md)。
- `frontend/main.tsx` 直接装配内置业务视图与共享状态；`AppShell` 根据目标主机 `daemon.plugins(status)` 与 WS 通知动态过滤激活的 `task` / `bot` 模块，停用后自动隐藏导航入口并停止轮询。
- Agent 适配器按需安装或链接。插件发现与加载归 `agent-adapters/`，存量会话交接归 `core/agent-supervisor`。见[插件指南](../guides/contributing/agent-plugin-system.md)。`pnpm check:arch` 检查静态导入。停用后停止轮询、热更新时保留在途会话等行为需单独验证。

### 业务插件的执行事实和启动顺序

- [业务插件控制协议](../protocol/business-plugin-control.md)定义能力与后台作业。Task 管理账本和启动意图，宿主按目标能力协调会话启动。同步提交后才核实启动意图、依赖、关联和目标。默认派发并发预算为 4，计入正在启动的任务和关联本机运行会话的进行中任务。远端所有会话并不共用此上限。未知结果先核实。
- 成功发布 Unix socket 并复核选择后才能接管 Worker 回报队列。编排停用时不执行恢复，重新启用先核对再接收新执行或发送回报。待接管实例不改变活跃发送。

### Task 漫游账本与本机合并回滚存储

`core/task` 在本地 SQLite 中按“共享终态层 + 本机私有审计层”维护四类表（详见 [ADR-0018](../adr/ADR-0018-roaming-task-ledger-and-local-merge-reflog.md)）：
1. **`tasks`（物化当前视图表）**：主键采用不透明标识 `TaskUid`（带节点前缀，兼容保留存量整数 `legacy_local_id` 索引），保存任务属性、跨机会话引用列表 `sessionIds[]`（含主机/标题只读离线快照）、六态生命周期（`todo | in_progress | paused | pending_review | done | cancelled`）与 `deleted_hlc` 删除墓碑（实时状态投影 `sessionMirrors` 仅在查询时只读组装，不落入任务表）。
   定时和循环触发沿用原任务。每期以 `runId` 区分，写入 `task_set_elements` 的 `runs` 集合。账本合并按期次去重，跨机投递另按[节点协议](../protocol/nodes.md#跨主机委派启动)核实。
2. **`task_mutations`（跨账本节点同步的 HLC 增量日志表）**：按 `(origin_node_id, origin_seq)` 记录标量 LWW、集合元素增删（`added_hlc` / `removed_hlc`）、Delete-Wins 墓碑与备注追加；合并事务内对离线并发依赖成环执行确定性自动破环。
3. **`task_sync_peers`（本机私有表）**：记录显式开启「共享个人任务账本」的对端节点及 `VersionVector` 同步水位。
4. **`task_merge_batches` & `task_merge_undo_entries`（本机私有 `reflog` 表，绝不跨机同步）**：记录每次合入批次与合入前本机旧值 `Before-Image`，支撑公私误混库时一键断连物理抹除（Purge）回滚。删除或回滚任务卡片不会级联删除已产生的独立对话历史。

[任务服务](../../core/task/internal/service.ts)创建任务、启动意图、手动期次和重派编号时，在时间字段之外使用随机起点的递增序号，降低服务重建或时钟回拨时复用旧编号的风险。计划期次仍按计划时间计算。恢复时使用原已保存的标识，客户端不从编号推断时间顺序。见[重开账本回归](../../tests/module/core/task/service.test.ts)。

操作历史的离线清理步骤见[离线迁移](../guides/usage/compact-tasks.md)。
