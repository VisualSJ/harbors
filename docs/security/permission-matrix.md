# Harbors 权限矩阵与访问控制规范（Permission Matrix）

> 状态：M2.1 统一授权契约与鉴权切口、M2.2 审计日志与失败分流、M2.3 设备 11 项能力持久化（`devices.db` 0o600、90 天绝对上限、一次性 7 天宽限期）、移除设备 `legacyCompatibilityBridge`、`approval.requested` 服务端可信风险分级、`bypass` 双确认及终端/Agent 覆写封堵、M2.4 `TaskExecutionGrant` 异步执行授权与内容哈希失效/设备撤销暂停隔离、「只紧不松 + 目标主机最终裁决」安全档位裁决与适配器能力验证、4 维任务权限隔离及跨机 Prompt 脱敏边界、M2.5 Peer `pairingVersion: 3` 只读权限完整协议升级（向后兼容 v2 且保守钳制）、来源主机代理四层交集授权、存量活跃连接实时降权与终端写控锁/订阅/附件上传即时回收均已落地。**全仓 `server/` 与 `contracts/` 已彻底移除全部 `legacyCompatibilityBridge` 分支。**

---

## 1. 11 项设备原子能力 + `syncTasks` + `bypass` 策略

### 1.1 设备原子能力（11 项）

所有远程已配对浏览器设备（`clientKind === 'remote'` / `deviceId !== undefined`）的权限由以下 11 项原子能力布尔集精确定义，默认遵循最小权限原则（未显式授予即 `false`）：

| # | 能力标识 | 含义与覆盖范围 | 风险级别 | 默认建议（普通远程设备） |
| :--- | :--- | :--- | :--- | :--- |
| 1 | `workspaceRead` | 浏览已注册项目列表、文件树、目录（受路径边界约束）、会话列表、Bot/Agent 目录与历史只读查看、`resource.read` | 低 | 可按需开启 |
| 2 | `agentChat` | 创建/发送/排队 Agent 对话轮次（`agent.create`/`sendTurn`/`queue`/`hibernate`/`setConfig` 常规项）、会话重命名/归档/恢复、上传/读取对话附件 | 中 | 可按需开启 |
| 3 | `taskRead` | 查看任务列表、任务同步日志与取消合并预览（`task.list`/`task.syncLog`/`task.unmergePreview`） | 低 | 可按需开启 |
| 4 | `taskWrite` | 创建/编辑/评论/状态流转/关联会话/取消合并任务（`task.change` 非执行类操作、`task.unmerge`） | 中 | 可按需开启 |
| 5 | `taskExecute` | 触发任务自动/手动派发执行、创建执行会话与 Worker 启动控制（`task.change` 执行类、`worker.start`/`send`/`stop`、`node.call(delegate)`） | 高 | 默认关闭，按需授予 |
| 6 | `approvalStandard` | 审批常规低/中风险 Agent 工具请求（如工作区内读/常规编辑） | 中 | 可按需开启 |
| 7 | `approvalHighRisk` | 审批高风险 Agent 工具请求（如工作区外路径、破坏性命令、权限提升、高危 Shell/网络操作） | 极高 | 默认关闭，需显式授予 |
| 8 | `terminalRead` | 附加终端只读观察与流控（`terminal.attach` 只读态、`terminal.detach`、接收 `PTY_DATA`、`pty.flow`） | 中 | 默认关闭 |
| 9 | `terminalControl` | 终端交互控制与写入权限（`terminal.create`/`resize`/`control`/`kill`、`PTY_WRITE`、`PTY_FENCED_WRITE`） | 极高 | 默认关闭，需显式授予 |
| 10 | `adminSettings` | 修改主机配置、Bot/Workspace 增删改、记忆/演进管理、插件管理、设备/Hub/节点管理（`settings.save`、`workspace.register/create/update/remove`、`bot.*` 写、`memory.manage`、`evolution.*`、`agent.plugins`、`hub.*`、`lan.*`、`node.manage`、`daemon.*`） | 极高 | 远程设备默认关闭（部分 `daemon.*`/`hub.*`/`lan.*` 保持仅本机） |
| 11 | `multiHost` | 允许通过当前来源主机代理访问其他已互联协作主机（`node.status`、`node.call` 及带 `@<hostId>/` 前缀的跨机请求） | 高 | 默认关闭，需显式授予 |

### 1.2 节点任务同步开关：`syncTasks`

- `syncTasks` 是**主机对主机（Peer-to-Peer）**的双向独立开关（存储于 `nodes/state.json` 的对端策略，经 `PeerPermissionsPayload` 交换），仅控制 `NodeOperation(op: 'taskSync')` 增量任务变更同步，**不授予**交互式工作台、终端或 Agent 执行权限。
- 双方必须同时开启（本端 `syncTasks === true` 且对端 `peerSyncTasks === true`）才允许执行任务同步，任一方关闭立即停止同步。

### 1.3 `bypass` 策略（最高危安全档位）

- `safetyMode === 'bypass'` 表示跳过 Agent 运行时工具审批拦截，属于独立高危特权，**绝不隐含在 `agentChat`、`taskExecute` 或 `approvalHighRisk` 中**。
- 约束规则：
  1. 任何远程设备不得静默将默认配置或会话提升至 `bypass`；通过 `settings.save`、`agent.setConfig`、`agent.create` 或跨机 `delegate` 请求 `bypass` 时，必须经过本机策略显式允许，且默认在远程入口拒绝。
  2. 在跨主机代理与异步任务执行中，`bypass` 受到安全档位裁决规范（见第 4 节）的严格降级/拒绝约束。

---

## 2. 复合 RPC 与非 RPC 入口清单

除 `contracts/wire/internal/rpc-schema.ts` 定义的 `RPC_METHOD`（全部由 `RPC_POLICIES` 显式声明并在 M0 通过 `policy-completeness.test.ts` 强制校验完整覆盖）外，以下**复合入口与非 RPC 数据面入口**必须纳入同一权限模型，防止绕过 RPC 策略表：

| 入口类别 | 源码位置 | 承载动作 / 帧类型 | 权限裁决要求 |
| :--- | :--- | :--- | :--- |
| **1. `browser-e2ee` 附件通道** | `server/nodes/internal/browser-e2ee.ts` (`transferAttachment`) | `attachment.upload`、`attachment.read` | `attachment.upload` 需 `agentChat`；`attachment.read` 需 `workspaceRead` 或 `agentChat`，且必须校验会话归属与大小/MIME 限制，禁止未经授权设备读取跨会话附件。 |
| **2. `browser-e2ee` PTY 二进制帧** | `server/nodes/internal/browser-e2ee.ts` (`onPtyWrite` / `onPtyFencedWrite` / `onPtyFlow`) | `FRAME_KIND.PTY_WRITE`、`PTY_FENCED_WRITE`、`PTY_FLOW`、`PTY_DATA` | `PTY_WRITE`/`PTY_FENCED_WRITE` 必须校验 `terminalControl` 且持有当前终端控制租约；`PTY_FLOW` 与 `PTY_DATA` 推送必须校验 `terminalRead`（或 `terminalControl`）。撤销或降权时立即停止推送并丢弃后续输入帧。 |
| **3. `node-workbench` 复合代理** | `contracts/wire/internal/nodes.ts` (`NodeOperation.op === 'workbench'`)、`server/nodes/internal/nodes.ts` | 封装 60+ `method`（含 `workspace.*`、`bot.*`、`agent.*`、`session.*`、`terminal.*`、`pty.*`、`task.*`、`attachment.*`、`settings.*`、`memory.manage`、`evolution.*`、`worker.*`） | 不得以单个 `allowWorkbench` 布尔值粗放放行全部子方法；目标主机必须按内层 `method` 映射到对应原子能力，并结合来源主机代理交集公式裁决（见第 3 节）。 |
| **4. 其他 `NodeOperation` 复合入口** | `contracts/wire/internal/nodes.ts` (`list` / `progress` / `send` / `delegate` / `taskSync` / `task`) | 跨机快照读取、会话进度查询、直接发送、异步派发、任务同步与任务变更 | 分别映射：`list`/`progress` → `workspaceRead`；`send` → `agentChat`；`delegate` → `taskExecute`（加安全档位校验）；`taskSync` → 双向 `syncTasks`；`task` → `taskWrite`。 |
| **5. `dispatcher` 事件与流推送** | `server/rpc-dispatcher/internal/dispatcher.ts` (`sendEvent` / `sendPtyData` / `agentSubscriptions`) | `AgentEvent` 实时广播、终端输出帧、审批请求事件、系统状态变更事件 | 订阅与推送均须按连接有效能力过滤；连接权限降权或撤销时立即清理订阅集合，禁止继续向失权连接推送敏感事件或终端输出。 |
| **6. HTTP 入口** | `server/transport-ws/internal/ws-transport.ts`、`server/transport-ws/internal/chat-attachments.ts`、`cli/cmd-daemon/internal/workbench.ts` | `/api/local-image`、`/api/chat-attachments/*`、工作台静态资源与续期挑战端点 | 本机 HTTP 仅允许严格匹配的 `Host` / `Origin` 与有效 Bearer/工作台会话授权；禁止路径穿越与符号链接逃逸；受限资源强制校验 MIME 与大小上限。 |

---

## 3. 跨机来源主机代理四层交集公式

当远程设备 $D$ 经由来源主机（Origin Host）$H_{\text{src}}$ 代理，调用目标协作主机（Target Host）$H_{\text{dst}}$ 上的某项操作 $op$（需要能力集合 $R(op)$）时，有效权限 $P_{\text{eff}}$ 必须满足**四层交集**（任一层不满足即拒绝，严禁任何单层越权提升）：

$$
P_{\text{eff}}(D, H_{\text{src}}, H_{\text{dst}}, op)
= C_{\text{device}}(D \text{ on } H_{\text{src}})
\;\cap\; C_{\text{proxy}}(H_{\text{src}} \to H_{\text{dst}})
\;\cap\; C_{\text{peer}}(H_{\text{dst}} \text{ allows } H_{\text{src}})
\;\cap\; C_{\text{host\_policy}}(H_{\text{dst}}, \text{viaPhone})
$$

其中四层含义如下：

1. **$C_{\text{device}}(D \text{ on } H_{\text{src}})$**：来源主机 $H_{\text{src}}$ 授予该远程设备 $D$ 的原子能力集，且**必须包含 `multiHost`**（若无 `multiHost`，直接拒绝跨机转发）。
2. **$C_{\text{proxy}}(H_{\text{src}} \to H_{\text{dst}})$**：来源主机 $H_{\text{src}}$ 本地配置的允许向目标主机转发的代理上限（例如主机未暂停、通道已就绪、未超出出站委托范围）。
3. **$C_{\text{peer}}(H_{\text{dst}} \text{ allows } H_{\text{src}})$**：目标主机 $H_{\text{dst}}$ 授予对端主机 $H_{\text{src}}$ 的协作权限集（例如 `allowWorkbench` / v3 细粒度对端能力集、且 `paused !== true`）。
4. **$C_{\text{host\_policy}}(H_{\text{dst}}, \text{viaPhone})$**：目标主机 $H_{\text{dst}}$ 对「经由手机/远程设备二次代理（`viaPhone: true`）」施加的本地安全策略上限（例如默认屏蔽 `adminSettings`、`bypass` 与未显式允许的 `approvalHighRisk`/`terminalControl`）。

> **不变量**：
> - `viaPhone: true` 标记由来源主机 $H_{\text{src}}$ 强制注入，客户端不可伪造清除；目标主机 $H_{\text{dst}}$ 对来自未知或旧版对端的请求必须按最小权限（视为受限远程上下文）处理。
> - 最终判定条件：$R(op) \subseteq P_{\text{eff}}$，否则返回 `UNAUTHORIZED`。

---

## 4. `TaskExecutionGrant` 异步执行授权与安全档位裁决规范

周期性任务、离线触发任务或跨机 `delegate` 会在用户离开交互会话后异步启动 Agent 执行，因此禁止无界继承调用方长期身份，必须签发显式有界的 `TaskExecutionGrant`：

### 4.1 `TaskExecutionGrant` 核心字段约束

| 字段 | 约束规范 |
| :--- | :--- |
| `grantId` | 唯一不可预测 ID（`grant_<uuid>`），落盘于任务 SQLite `data` 中。 |
| `grantedBy` | 明确记录签发主体（`{ kind: 'local_admin' }` 或 `{ kind: 'remote_device', hostId?, deviceId }`）；远程签发须具备 `taskExecute` 且严禁 `bypass`。 |
| `grantScope` | `'single_run'`（单次执行）或 `'persistent_automation'`（定时/循环自动化）。 |
| `taskContentHash` | 对 `title + description + acceptance + targetHost + assigneeBotId + launchSafetyMode + recurrence` 规范化串计算的 SHA-256 哈希；任一字段变更立即标记 `invalidated`。 |
| `targetHost` / `assigneeBotId` | 严格绑定目标主机与目标 Bot，禁止跨目标复用。 |
| `maxSafetyMode` | 允许执行的最高安全档位上限（枚举：`plan` < `default` < `accept-edits` < `auto` < `bypass`）。 |
| `allowSchedule` / `allowMissedCatchUp` | 显式声明是否允许定时触发与离线错过补跑（`catch_up_once`）。 |
| `grantedAtMs` / `revokedAtMs?` | 授权签发与失效/撤销时间戳。 |
| `authorizationStatus` | `'active' | 'invalidated' | 'authorization_revoked'`。原 `remote_device` 被撤销或失去 `taskExecute` 时，待执行 `single_run` 标记 `invalidated`，`persistent_automation` 自动暂停并标记 `authorization_revoked`（绝不继承 `local_admin`，需本机管理员显式接管重签）。 |

### 4.2 安全档位裁决规范（Minimum-Privilege Floor）

设安全档位严格全序为：

$$
\text{plan} \;<\; \text{default} \;<\; \text{accept-edits} \;<\; \text{auto} \;<\; \text{bypass}
$$

一次异步或跨机任务执行的实际生效档位 $S_{\text{eff}}$ 按以下规则裁决：

$$
S_{\text{eff}} = \min\Big(
S_{\text{requested}},\;
S_{\text{grant\_cap}},\;
S_{\text{bot\_or\_global\_cap}},\;
S_{\text{host\_policy\_cap}}
\Big)
$$

1. **禁止静默提权**：请求档位 $S_{\text{requested}}$ 高于任一上限时，必须明确**拒绝执行**（或按显式策略提示降级并记录审计），严禁在未获批准的情况下以高于授权上限的档位运行。
2. **远程与异步默认封顶**：经由远程设备或跨机 `delegate` 创建的异步执行，默认上限不超过 `accept-edits`；请求 `auto` 或 `bypass` 必须具备目标主机本机显式预授权（`TaskExecutionGrant` 明确签名/登记），否则一律拒绝。
3. **撤销优先**：若签发该 Grant 的设备已被撤销、或目标主机关闭了对应对端协作权限，尚在队列中的异步任务在启动前复核失败并中止，已运行中的会话不自动续发新轮次。
