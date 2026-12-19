# 节点互联传输与 RPC 协议规范

本文定义多台 Harbors 主机之间的 TLS 节点配对传输、远端资源寻址与本机节点管理 RPC 契约（对应源码 [contracts/wire/internal/nodes.ts](../../contracts/wire/internal/nodes.ts) 与 `server/nodes/`）。日常使用与配对操作步骤见[多机节点互联使用指南](../guides/usage/multi-host-nodes.md)。

---

## 1. 传输通道、配对握手与生命周期

- **网关与调用权限边界**：
  - 前端只向已登录的本机 daemon 发送请求。仅获单机授权的手机无权调用节点 RPC；电脑可按设备授予多机操作权限，开放精简版 `node.status` 及受限的 `node.call`。网关根据认证连接强制标记 `viaPhone`，对端按手机规则处理终端接管。手机不能管理设备、改名或转发给下一层节点。
  - 临时断线时只为同一手机连接保留先前可见的离线主机标识，暂停或撤销权限后移除。个人漫游任务账本由当前接入的主控后台本地持久化存储，远端计算节点离线不会令个人任务退化为只读（仅关联到离线远端节点的会话胶囊展示离线快照）。
  - 授权工作台可调用 `worker.dispatches`、`worker.read` 及显式确认的 `worker.resolve`。`hook` 无权调用节点 RPC。
- **独立 TLS 监听与本地存储**：
  - 独立的 IPv4 TLS 1.3 监听器绑定所有接口，首次由系统分配端口，重启沿用；与手机局域网入口、`daemon.token` 及原数据库无关。
  - 私有目录 `data/nodes` 下的 `identity.pem` 保存自签名证书和私钥，`state.json` 保存开关、端口、对端证书指纹、本机授权及添加方的重连地址，文件权限 `0600`。禁止复制节点目录到另一台机器。节点 ID 是证书 DER 的 SHA-256 十六进制摘要。
- **邀请链接与双向证书绑定**：
  - 邀请格式为 `harbors://pair/<nodeId>/<host>/<port>/<oneTimeToken>`。添加方在握手时比对证书指纹后才发送邀请凭据；分享方要求客户端证书，首次核验凭据后记住该证书指纹。后续双方均按已保存的指纹识别对端。
  - 按节点 ID 保留一条连接，由添加方每 3 秒尝试重连；5 秒心跳，下一周期仍未回复则断开。不会重放请求，超时或中断后须先核实任务状态再决定是否重试。
- **局域网 mDNS 发现**：
  - 可选 DNS-SD 服务 `_harbors._tcp.local` 使用 IPv4 mDNS，广播节点指纹和端口。候选地址取响应来源，45 秒无更新即过期。原地址失败后仅尝试同一节点的候选，完成证书比对和握手后才更新地址。发现本身不建立授权；无组播且地址失效时可重新分享邀请。
- **帧编码与协议版本协商**：
  - TLS 内为 UTF-8 JSON，每行一帧，发送缓冲上限 4 MiB。
  - `hello` 交换各自授予对方的权限（首次带 `token`）、展示名称 `name` 及是否允许对等同步个人任务账本 `syncTasks`；`request` 和 `response` 按 UUID 对应；`ping` 和 `pong` 保活；`changed` 通知失效、名称、权限或任务账本水位变化，客户端按需重新读取或拉取增量，**会话与终端控制命令严禁转发至其他节点**（仅双方显式双向开启 `syncTasks` 的漫游任务账本节点之间允许按 `VersionVector` 交换任务账本的 HLC 增量变更日志，见 [ADR-0018](../adr/ADR-0018-roaming-task-ledger-and-local-merge-reflog.md)）。
  - `hello` 中的 `pairingVersion` 为 `2` 时支持新版工作台控制连接；旧版设备仅保留身份链路，兼容字段 `grant` 固定为 `none`。`hello` 和 `changed` 中的 `workbench` 表示发送方是否已允许接收方控制本机。
  - 每个浏览器连接在对端按 `channel` 持有独立的订阅与终端连接，`stream` 帧只返回该连接的 Agent、历史缺口和终端事件或 PTY 数据。浏览器断开时发送 `release`，链路关闭或撤销工作台控制时释放相关连接。

---

## 2. 远端资源寻址与白名单边界

- 本机前端使用 `@<64 位节点指纹>/<资源 ID>` 区分远端资源，发送前校验归属并还原原始 ID（含附属旁路会话引用 `sideOfSessionId`）；个人任务统一采用全局唯一紧凑 `TaskUid`（`<8位节点前缀>-<ULID>`，兼容解析本机旧数字别名），任务内的跨机多会话活书签数组 `sessionIds[]` 与跨机指派 `assigneeBotId` 直接持有规范化的 `@<64 位节点指纹>/<原始会话或Bot ID>` 全局引用（本机资源同步时自动补齐本机节点指纹前缀，接收端落本机视图时自动识别还原）。
- 所有跨机请求都先校验控制权，工作台按明确列举的方法分发请求。控制方法白名单见 [contracts/wire/internal/nodes.ts](../../contracts/wire/internal/nodes.ts)，**不包含**设备管理、业务插件安装卸载、本机自定义 Adapter 路径挂载/卸载（`agent.plugins` 的 `installLink` / `uninstall` 严格限本机）、凭据或递归多跳转发；可读写目标主机的运行默认值（`global` 与 `bot` 范围）、修改 Bot 基本资料/专属图标与默认权限档位（`bot.update`）、修改项目专属图标（`workspace.update`）、在任意远端会话底栏切换权限模式与模型（`agent.setConfig`）、发起与升格远端会话的附属侧边对话（`sideOfSessionId` 与 `session.promoteSideChat`）、查询远端主机的自定义 Agent 适配器加载与拒载升级诊断（`agent.plugins` 的只读 `list` / `reload`）、原厂命令/技能列表（`agent.commands`）与受控工作区 `@` 引用文件列表（`workspace.files`），以及编辑 Bot 记忆与专题笔记。
- 聊天附件使用 `attachment.upload` 和 `attachment.read` 按偏移分块传输；上传缓存随浏览器通道释放，文件由所属主机按会话和附件 ID 校验，发送消息只引用已上传的附件 ID。
- 设备授权变更记录节点指纹前缀和动作；工作台 RPC 的诊断连接 ID 带有 `peer-<指纹前缀>-`，便于按来源排查。

---

## 3. 本机节点 RPC 契约

| 方法 | 输入与结果 |
| --- | --- |
| `node.status` | 返回 `NodeStatus`，含 `pairingVersion`、设备身份、地址和附近候选。`online` 表示传输在线，`supportsControl` 表示对端支持新版协议，`workbench` 表示对方授权本机，`allowWorkbench` 表示本机授权对方，`syncTasks` / `peerSyncTasks` 表示本机与对端是否已双向开启「共享个人任务账本」。仅汇总在线、支持新版协议且已授权本机的计算资源 |
| `node.manage` | `action` 为 `enable`、`disable`、`discover`（`enabled`）、`invite`（`host`）、`pair`（`link`，可带 `nearby` 节点 ID）、`authorize` 或 `deauthorize`（`nodeId`）、`syncTasks`（`nodeId` 与 `enabled: boolean`，显式开关与该节点的个人任务账本对等同步）、`rename`（本机 `name`）、`defaultHost`（`nodeId`，空串表示当前电脑）、`pause`（`nodeId` 和 `paused`）、`revoke`（`nodeId`）。`invite` 返回链接，其他操作返回状态。旧 `grant`、`shareWorkspaces`、`workbench` 管理动作不再接受 |
| `node.call` | `nodeId` 指定唯一归属节点，`input` 允许 `list`、`progress`、`send`、`delegate`（跨机 1 跳 Bot 委派及跨机任务单点幂等开聊 `reservedSessionId = "sess_task_" + taskUid`）、`taskSync`（仅双方双向开启 `syncTasks` 时交换 `{ versionVector, mutations }` HLC 增量任务日志，接收方须在单 SQLite 事务内完整重放并写入本机 `task_merge_batches` 前像回滚日志后再唤醒本地调度器）、`workbench`。资源 ID 在该节点内解释，禁止会话与控制面嵌套路由。详见 [contracts/wire/internal/nodes.ts](../../contracts/wire/internal/nodes.ts) |
| `node.changed` | 本机和获准多机操作的手机接收变更通知。`host` 指明来源，`topic` 为 `tasks`、`settings` 或 `catalog`。无 `topic` 时重读连接状态和资源。事件不含原始内容或凭据 |

隔离验收见 [tests/e2e/nodes.test.ts](../../tests/e2e/nodes.test.ts) 和 [tests/e2e/lan-access.test.ts](../../tests/e2e/lan-access.test.ts)。组播测试使用回环接口及独立组地址；真实跨机网络需另行确认路由、防火墙和组播策略。

### 跨主机委派启动

`delegate` 的 `start` 操作支持 `reservedSessionId`（由发起方预留，不携带权限覆盖参数）。接收方校验来源主机、父会话和目标 Bot，直接使用目标 Bot 自身配置的默认运行配置与权限档位（未配置时回退接收端全局默认），重复收到相同预留编号时不会再次发送首条消息。启动结果未知时由发起方查询该编号的状态。
