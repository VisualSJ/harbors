# 运行时磁盘物理布局与安全边界 (Runtime Layout)

本文规定 Harbors 在用户本机运行时的磁盘目录结构、权限模型、Unix Socket 原子发布策略以及 Worktree 安全销毁边界。

---

## 1. 磁盘目录物理分区

运行时文件按生命周期和敏感度严格划分为 4 个独立目录（默认根路径 `~/.harbor`，支持环境变量 `HARBOR_HOME` 覆盖；Linux 运行态目录优先支持 `$XDG_RUNTIME_DIR/harbor`）：

```text
~/.harbor/
├── run/                               # [运行态] 权限 0o700，仅当前用户可读写，重启可重建
│   ├── daemon.sock                    # 主控制面/数据面 Unix Domain Socket (0o600)
│   ├── daemon.pid                     # JSON 元数据: pid, bootId, protocolVersion, wsUrl
│   ├── daemon.token                   # 随机 32 字节 Bearer Token (0o600，绝不进入浏览器或受管 Agent)
│   ├── process-host.sock              # Detached process-host Sidecar Socket (0o600；连接前校验父目录 0o700/属主 UID/禁软链，indeterminate 时 fail-closed)
│   ├── process-host.pid               # process-host 进程元数据 (pid, socketPath, startedAtMs)
│   └── hook.sock                      # 专供外部 CLI Agent Hooks 上报状态的轻量入口 (0o600)
│
├── data/                              # [持久态] 权限 0o700，跨重启保留
│   ├── state.db                       # SQLite (WAL 模式，0o600): Workspaces, Sessions, AgentEvents, Tasks, Usage
│   ├── state.db-wal / state.db-shm    # SQLite WAL/SHM 附属文件 (0o600)
│   ├── devices.db                     # 已授权浏览设备的公钥指纹、配对来源 Hub 与可选到期时间 (0o600，零明文凭据)
│   ├── nodes/                         # 节点与多 Hub 互联私有目录 (0o700)，身份与授权留在本机
│   │   ├── identity-id.json           # 本机节点 ID 校验记录，不能用于恢复密钥
│   │   ├── identity.json              # 本机持久 Ed25519 身份密钥对 (0o600，禁软链 + O_NOFOLLOW，公钥 SHA-256 即 nodeId)
│   │   ├── secrets.json               # 独立凭据文件：lanSecret 与 upstreams[].secret (0o600，禁软链 + O_NOFOLLOW + O_EXCL 原子替换)
│   │   └── state.json                 # lanBindHosts（保存的监听范围）、allowLan、默认关闭的 allowOfficial 开关、外部 Hub 元数据 (无密钥)、协作主机公钥及 syncTasks 状态 (0o600)
│   ├── plugins/<plugin-id>/           # Agent 插件专属持久化数据目录 (ctx.dataDir, 0o700；跨热更与常规卸载保留，仅 --purge 删除)
│   ├── removals/                      # 未完成 Worktree 删除意图记录（崩溃恢复用）
│   └── logs/
│       ├── daemon.log                 # 守护进程滚动日志（轮转限额管理）
│       ├── security-audit.jsonl       # 结构化安全审计日志（父目录 0o700、文件 0o600、拒软链 + O_NOFOLLOW、串行锁、10MB×5 备份及 90 天轮转）
│       └── sessions/<session-id>.log  # [规划态 / 未实现占位] 可选会话级审计日志，当前会话事件统一持久化于 state.db
│
├── config/                            # [配置态] 权限 0o700，本机同 UID 私有配置目录
│   ├── config.toml                    # [规划态 / 未实现占位] 全局静态配置文件，当前设置通过 RPC 持久化于 state.db
│   ├── business-v1.json               # 主机级内置业务模块（task / bot）启停状态与防并发降级代数标记 (0o600)
│   ├── agent-links.json               # 本机显式链接 (--link) 的外部自定义 Agent Adapter 开发目录列表 (0o600)
│   └── agents/                        # Agent 插件目录 (<id>/adapter.json + <bundleSha256>.mjs，支持覆盖内置 5 大引擎及卸载恢复基线；0o700/0o600，全树禁软链)
│
└── worktrees/                         # [隔离工作树] 与控制数据物理分离，便于空间管理
    └── <repo-slug>/
        └── <workspace-name>/          # 独立 Git Worktree 目录
```

---

## 2. 关键安全与稳定性不变量

### 2.1 Socket 目录属主校验
- 严禁将带鉴权的 Unix Socket 裸放于全局共享 `/tmp`。本机信任模型见 [ADR-0022](../adr/ADR-0022-local-ipc.md)。

| 本机进程 | 连接与凭据职责 |
| --- | --- |
| 浏览器 | 只连同源工作台代理，持浏览器续期密钥和临时会话，不接触 Socket 或 `daemon.token` |
| CLI 与工作台代理 | 连接 `daemon.sock` 前校验父目录属主为当前 UID、权限为 `0o700`。默认 Socket 免 Token，仍需 hello 协商。工作台代理另行验证浏览器 HELLO 并替换临时凭据后转发 |
| 可信原生直连客户端 | Unix Socket 同样校验私有目录并完成握手，Windows 须支持仅当前用户 SID 的 Named Pipe。直连 WebSocket 需要 daemon 凭据并满足 Host 和 Origin 规则 |

### 2.2 Daemon Socket 原子发布协议（零间隙切换）
借鉴 `stablyai/orca` 经过多轮并发评审沉淀的 Socket 所有权不变量（见 [orca-and-tmux-benchmark.md](../research/orca-and-tmux-benchmark.md)）：
1. 仅正在发布自身的 Daemon 可修改规范 `daemon.sock` 条目；任何外部调用方不得主动删除他人的 Socket 文件。
2. 发布流程：`bind` 私有临时名 `.p<random-hex>` → 尝试排他 `link` 至 `daemon.sock` → 若遇 `EEXIST`，通过实际 `connect` 探测旧进程存活（**仅 `ECONNREFUSED` / `ENOENT` 证明死亡**，超时或 `EPERM` 一律视为不可判定并安全退出）→ 再次确认后以单次 `rename` 原子替换。
3. Daemon 优雅退出时**不主动 `unlink` 规范路径**，避免误删已接管的新实例端点。

### 2.3 取消注册与工作树销毁

界面移除和 `harbor ws rm <id>` 默认关闭关联会话、保留会话记录并取消注册。保留磁盘文件、分支和 Git 工作树，可按原路径重新添加项目。

仅 `harbor ws rm <id> --destroy` 请求物理删除。执行前检查以下条件：

1. 目标为受管目录下的关联工作树，并由 Git 独立确认注册。拒绝主工作树、敏感路径、嵌套已注册工作树和分支不匹配的目录。
2. 没有活动会话、已修改、未跟踪或忽略的文件。Git 检查失败时终止。
3. 持久化删除意图，交由 Git 执行非强制 worktree remove，成功后清理数据库与意图记录。显式传入 `--delete-branch` 才删除对应分支，`--force` 只作用于分支。
4. 启动时在会话恢复前核对未完成记录。原目录存在时保留注册，已消失时清理对应注册。恢复不会重放目录或分支删除，旧版本 .trash 中的文件保留供人工找回。

### 2.4 隔离边界说明
> Git Worktree 仅提供**代码工作目录与分支层面的隔离**，不构成容器级或虚拟机级的操作系统权限沙箱。本地受管 Agent 执行的 Shell 命令继承当前用户权限；高敏场景需配合 Agent 审批机制、容器运行时或独立远程主机使用。


### 2.5 局域网入口

守护进程默认只开放回环入口。启用局域网共享后按配置恢复内嵌 Hub。设备库与会话库分开，待批申请和终端控制权不落盘。撤销或到期后关闭该身份的所有连接。关闭某条路径保留有效配对。参见[设备接入](../guides/usage/lan-access.md)。


## Agent 工作历史

agent_events 的 (session_id, seq) 仍为事实来源。SQLite 在同一事务内追加事件和受影响的会话投影、外部绑定。agent_event_types 与 agent_event_suffix 为可重建的类型索引和已索引后缀，旧库首次按类型查询时从尾部按 128 条一批补建，不在启动时加载全文。物理尾号独立于 JSON 完整性，重启不会复用损坏记录的序号。永久删除同步清理本会话的索引。见 [ADR-0010](../adr/ADR-0010-agent-history.md)。

每台主机在自己的 `state.db` 保存使用统计。创建会话时按会话 ID 登记到 `usage_sessions`，保留创建时间、工作区 ID、Bot ID、会话类型与回填进度。归档、恢复和重命名不增加会话数。每条有效的 `turn.finished` 按会话 ID 和事件序号写入 `usage_turns`，包含结束时间、结果、可确定的 Agent 和模型，以及适配器上报的输入、输出和缓存读取 Token。未上报的数值为 NULL，缓存读取单列，不能直接加到输入量。用量以适配器事件为准，不作账单依据。活跃天数按有回合结束的 UTC 日期去重。统计表不保存正文、标题、工作区路径或附件。

启动时补登记现有会话（包括已归档），按索引检查各会话是否有未处理事件。后台每批最多 128 条，统计与进度同事务提交；中断后从已提交的序号继续。损坏或超出历史读取上限的记录跳过。回填期间追加的事件一起按序处理，其余会话实时写入。永久删除前在删除事务内补齐该会话的待处理记录，保留统计。首次登记前已经删除的历史无法补回。

### 会话的原生引擎绑定

活动引擎继续使用 sessions 的 agent_kind、external_session_id、resumable 和 launch_json。首次更换时从旧字段与最后一次轮次事件建立原绑定，无需迁移。launch_json 中的 agentThreads 按 kind 保存非活动引擎的原生 ID、恢复能力、模型、思考强度、配置事件序号 configSeq 与参与位置 lastActiveSeq。权限以当前会话为准，旁路固定 Plan。旧配置只能在对应引擎恢复时重放。

切换与发送、审批、休眠和归档互斥。先检查目标能力并安全释放原进程，再事务写入带 agentSwitch 的休眠事件和目标投影。switchedAtSeq 是该事件序号。启动后为原生轮次和审批 ID 添加独立前缀。turn.started 和 turn.finished 更新当前 lastActiveSeq。连续切换或读取历史不会推进它。首次发送前重启仍允许懒启动。Claude 通过原生系统提示参数接收交接信息，未声明系统上下文能力的适配器使用 Harbors 的隐藏轮次上下文，记录用户输入前剥离该内容。

## 本机工作台启动与认证

`harbor start` 使用 CLI 的 Unix RPC 连接启动或复用 daemon，通过 `daemon.status` 读取当前回环 WebSocket 地址。CLI 默认在 127.0.0.1:4310 提供前端生产构建，只接受匹配的 Host，并要求 WebSocket 的 Origin 与该页面完全一致。

默认浏览器收到一个 60 秒内有效、只能使用一次的随机路径。访问根路径本身不会签发授权。首次加载时页面清除授权路径，忽略查询参数和旧的手动配置。外部本机浏览器可在页面主动申请，系统弹窗要求核对六位数字，拒绝、关闭或超时均不授权。每个工作台同时最多显示一个确认弹窗。桌面确认不可用时仍可使用命令自动打开的页面。

每次通过启动链接或系统确认时，代理签发随机浏览器 ID 和仅供该浏览器续期的密钥。密钥由 daemon 凭据、工作台来源和 ID 经独立用途的 HMAC-SHA256 派生。浏览器在同源 localStorage 中按实例保存浏览器密钥与临时会话，sessionStorage 同步临时会话供插件使用。工作台进程重启后旧会话失效，已授权浏览器对新挑战签名，取得新会话。同源同实例的其他标签页同步更新。仅在可信浏览器配置中批准，勿与不可信网站共用本机工作台的来源。清除站点数据会忘记本地密钥，已保存的副本仍具有续期能力，轮换 daemon 凭据会使此前派生的浏览器密钥失效。

重复执行 `harbor start` 时，CLI 向已占用本机端口发送随机挑战。工作台与 CLI 使用本机 daemon 凭据、地址和挑战值，分别按不同用途计算 HMAC 验证值和一次性路径。CLI 仅在验证通过后打开浏览器。端口探测不发送 daemon 凭据或打开链接。

CLI 校验前端 HELLO 后替换临时凭据。图片、附件和插件请求也必须通过工作台授权检查。daemon.token 不进入浏览器、启动链接和 CLI 输出。daemon 保留进程托管重启时，工作台等待控制连接重新验证，原标签页自动重连。手机配对和节点互联使用各自的认证流程。

## 解耦运行模式与环境变量

前后端可完全独立构建与运行：后端服务启动时不要求 `frontend/dist` 存在（开启或恢复局域网访问时才查找前端静态构建目录，恢复失败不影响本机服务）。

| 环境变量 | CLI 对应参数 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `HARBOR_HOME` | `--home <path>` | `~/.harbor` | 运行时数据、Socket、Token 与 SQLite 根目录 |
| `HARBOR_WEB_PORT` | — | `4310` | 本机工作台代理端口，局域网 Hub 另见[节点协议](../protocol/nodes.md) |
| `HARBOR_WS_HOST` | `--host <addr>` | `127.0.0.1` | WebSocket / HTTP 监听地址（支持配置非回环地址如 `0.0.0.0`） |
| `HARBOR_WS_PORT` | `--port <port>` | `4311` | Daemon WebSocket / HTTP 端口，显式传 `0` 选择可用端口 |
| `HARBOR_ALLOWED_ORIGINS` | `--allowed-origins <origins>` | 空 | 逗号分隔的允许 Origin 白名单（支持精确 Origin 如 `https://workbench.example.com`、`app://harbors`，以及显式传入 `file://` 以放行 Electron `loadFile` 的 `null`/`file://` Origin） |

- **纯后端启动与可选开机用户级自启**：`pnpm start:daemon`（`harbor daemon start`）或 `pnpm --filter @harbor/server start`（前台直跑，适合容器/systemd）。用户可通过 `harbor daemon autostart enable`（或任一可信工作台的设置中心「设备与连接」）按需开启登录系统自动拉起守护进程（macOS 写入 `~/Library/LaunchAgents/dev.harbors.daemon.plist`，Linux 写入 `~/.config/systemd/user/harbors-daemon.service`，默认关闭，不强行写入系统目录；`harbor daemon autostart disable` 彻底卸载服务项）。
- **独立前端与 Electron-Ready**：`frontend/` 使用 `base: './'` 构建，通过 `pnpm --filter @harbor/frontend start`（`vite preview`）或 Electron `BrowserWindow.loadFile('dist/index.html')` 启动，并通过可选 `window.__HARBOR_HOST__`（`HarborHostBridge`）读取宿主注入的连接配置。

### 工作台构建目录

`harbor start` 与 daemon 的局域网入口都支持 `HARBOR_FRONTEND_DIST`。优先使用调用方显式传入的目录，其次读取环境变量，最后按模块位置查找仓库内的 `frontend/dist/`。配置目录必须指向含 `index.html` 与 `assets/` 的生产构建，推荐绝对路径。显式路径无效时不回退到其他构建。已有 daemon 使用启动时的环境，CLI 环境变更不会改变已运行的 daemon。

静态资源使用 `assets/` 下单层文件名，允许字母、数字、下划线和连字符，后缀为 js、css 或 woff2。构建保留相对资源引用。本机入口另提供 favicon.svg。服务入口可用 `HARBOR_SERVER_ENTRY` 覆盖，Bot 的 CLI 入口可用 `HARBOR_CLI_ENTRY` 覆盖。纯后端启动无需前端目录。

## 本机工作台与后端重启

process-host 向控制连接转发管道输出时，若 Socket 写入触发背压，会暂停对应进程的 stdout 和 stderr，等当前连接发出 `drain` 后继续读取。已写入的帧不重发。会话分离或控制权交接时解除暂停，离线输出仍受环形缓冲区容量限制。PTY、回放和控制帧保留原有连接积压上限。

`harbor daemon restart` 在旧实例退出后启动后端。快捷工作台在 process-host 存活期间保留 HTTP 监听和当前标签页授权，后端离线时暂停转发。重新通过 daemon.sock 认证后，读取实际 WebSocket 地址并恢复转发。浏览器重新握手、拉取会话和订阅历史，不重发写操作。

`daemon stop --preserve` 仅停止后端。`daemon stop` 默认完整关闭，兼容 `--all`。后端已退出时，CLI 通过本机认证的 process-host.sock 请求关闭无人控制的托管服务，不能依据残留 PID 发送信号。

重启期间每个进程最多缓存 4 MiB。若结构化流的确认序号落后于已淘汰序号，拒绝回放残缺协议、终止受影响的进程并记录输出丢失。用户须核对执行结果，系统不会自动重跑。终端允许恢复剩余内容，并提示早期输出被截断。

## 多主机工作台

[连接插件](../../frontend/feature-connection/internal/plugin.tsx) `harbor.connection` 在「设备与连接」同页展示申请、连接方式、互联、远程访问与设备。开机自启在通用分组。工作台聚合已配对主机的项目、Bot 和会话。远端离线时可展示已有目录快照，写操作仍须目标主机在线且可用。本机 daemon 负责转发，对端通过独立的分发器连接复用原有业务服务。终端附着和会话订阅随浏览器连接释放。工作区与会话的持久数据保留在所属主机；个人任务统一存入当前接入主机的本地漫游任务账本（纯计算节点默认不存个人任务、也不被轮询 `task.list`，仅双方显式双向开启「共享个人任务账本」的主力机之间经 HLC 增量同步）。授权、兼容范围与消息格式见[节点互联协议](../protocol/nodes.md)。

## 局域网监听与存储排查

先核对监听地址，再核对主机互联和远程访问开关，最后核对邀请地址。全新配置下，从界面应用监听地址仍需按需开启接入，CLI 首次开启局域网会同时打开两类接入。旧版通配与当前地址快照的差异见[连接指南](../guides/usage/lan-access.md)，状态字段见[节点协议](../protocol/nodes.md)。

SQLite 使用 5000 毫秒的锁等待超时。持续遇到忙错误时检查并发写入和长事务，先核实上次写入结果，再决定是否重试。
