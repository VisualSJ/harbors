# 统一多 Hub 端到端加密传输与跨主机 RPC 协议规范

本文定义基于独立顶层包 `hub/`（`@harbor/hub`，见 [ADR-0019](../adr/ADR-0019-unified-multi-hub-e2ee-gateway.md)）的多机与跨端统一接入传输、同构应用层端到端加密（E2EE）握手、多 Hub 并发择优路由、远端资源寻址及节点管理 RPC 契约。日常使用与公网 Hub 部署步骤见[多机互联与远程 Hub 指南](../guides/usage/multi-host-nodes.md)和[手机与异地网页访问指南](../guides/usage/lan-access.md)。

---

## 1. 统一 `Hub` 拓扑、端到端加密握手与多路径路由

### 1.1 唯一接入拓扑（`Frontend ──► Hub ◄── Backends`）
全系统无论是本机回环、纯局域网直连还是跨公网异地连接，统一使用同一套 `Hub` WebSocket 盲交换网关与应用层 E2EE 通道（彻底取代旧版独立裸 TCP TLS 节点监听、UDP mDNS 组播与局域网 OpenSSL 自签 `Harbors.crt` 根证书网关）：
- **本机内置保底 Hub**：守护进程默认在 `127.0.0.1:4310` 启动内嵌 `@harbor/hub` 实例并完成本机后端注册，断外网时本机浏览器与 CLI 100% 可用；开启 `allowLan: true` 时本机内嵌 Hub 同时监听局域网接口作为局域网共享 Hub。
- **内置官方云端中继（`relay.itharbors.com` · 默认关闭一键开启）**：内置官方托管端点 `https://relay.itharbors.com`（静态网页入口）及 `wss://relay.itharbors.com/ws`（固定标识 `hubId = 'official'`）。坚守 Local-First 原则默认关闭（`allowOfficial: false`，关闭态零外网连接、零后台报错）；用户显式开启后免填地址与密钥直接建立出站 E2EE 中继待命。
- **并发接入 `0..N` 台自定义外部 Hub**：每台守护进程可同时主动向外连接多台自建私有（带 `secret`）或自建公共（无 `secret`，对应 `--public`）外部 Hub，断线按 `1s → 2s → 5s → 30s` 指数退避安静重连。
- **Hub 零信任盲转边界（`--secret` 私有模式与 `--public` 公共模式显式二选一）**：
  - `hub/` 不包含数据库、不持有节点私钥、不执行任何命令，`harbor-hub start` 必须显式指定 `--secret`（或 `--secret-file`）与 `--public` 二者之一（严防误裸奔）；
  - **私有模式（`--secret`）**：通过 `hubSecret` 的 HMAC-SHA256 挑战响应校验准入，外部客户端默认 `visibility: 'paired_only'`（局域网可选 `discoverable`）；
  - **公共多租户模式（`--public`，如 `relay.itharbors.com`）**：免共享 `hubSecret`，但**强制校验连入主机的 `Ed25519` 随机挑战签名与 `nodeId === sha256(publicKey)`**（杜绝抢注或冒充他人 `nodeId`），**服务端强制覆写所有节点 `visibility: 'paired_only'` 全隐身**（忽略客户端上报的 `discoverable`，彻底阻断公共节点枚举），并执行单 IP 并发连接上限、单 `nodeId` 并发关联客户端通道上限及单连接滑动窗口帧率/字节吞吐配额限流（单帧上限 `4 MiB`，超限以 `1008` / `1009` 保护性断开）。

### 1.2 同构应用层 E2EE 握手、`#pair` 锚点与 6 位 SAS 核验
- **持久身份**：
  - 每台主机在 `data/nodes/identity.json`（`0o600`）保存持久 `Ed25519` 身份密钥对，`nodeId = sha256(publicKey)`（64 位十六进制指纹）；严禁跨机器拷贝 `data/nodes/` 目录。
  - 每个手机或远程浏览器在本地持久化设备 `Ed25519` 身份密钥对，网络上不传输静态口令或本机 `daemon.token`。
- **`#pair` 零知识一次性配对与 SAS 防中间人核验**：
  - 配对网页链接格式为 `http(s)://<hub-host>/#pair=<nodeId>.<inviteId>.<oneTimeSecret>`（前后端分离部署时可附 `&hub=wss://...`；`#` 锚点内容永不经 HTTP 发往 Hub 服务器，有效期 120 秒、单次有效）。
  - 每次建立端到端通道（浏览器 ↔ 主机，或 主机 ↔ 主机）均使用临时 `X25519` 密钥对执行 ECDH 前向保密密钥派生（HKDF-SHA256），并以双方 `Ed25519` 长期私钥对握手转录哈希（`transcriptHash`）双向签名。
  - 新浏览设备或新协作主机首次申请绑定时，两端屏幕根据 `transcriptHash` 确定性派生 **6 位数字短验证码（SAS）**；须在目标主机本机核对 6 位数字一致并点击批准（浏览设备可选「完整工作台」或「仅本机」）后，目标主机才记住对方公钥指纹。已获授信的公钥后续在任意共同 Hub 相遇均自动双向验签恢复 E2EE 通道，无需重复配对。
- **逐帧 AEAD 加密与网关权限边界**：
  - 握手建立后的业务帧（`hello / request / response / stream / ping / pong / changed` 及二进制终端/资源块）全部使用 AEAD（`ChaCha20-Poly1305` / `AES-256-GCM`）配合严格单调递增 64 位 `seq` 加密防重放；任何比特篡改或重放立即断开通道。
  - 仅获单机授权的浏览设备无权调用跨机 `node.*` RPC；获准完整工作台（`multiHost: true`）的手机/远程浏览器可调用精简版 `node.status` 与受限 `node.call`（网关强制标记 `viaPhone / remoteBrowser` 按远端规则处理终端默认只读接管，且严禁修改 Hub 配置、批准新设备或做多跳转发）。`hook` 与受管 Agent 子进程无权调用任何 `hub.*` / `node.*` 管理接口。

### 1.3 多 Hub 按 `nodeId` 全局去重与最低 RTT 自动择优切路
- 当两台主机同时接入多个共同 Hub（如同时在线于 `1ms` 的局域网 Hub 与 `38ms` 的公网云端 Hub）时，连接池按唯一 `nodeId` 合并路由候选（工作台绝不出现重复主机），每 `10s` 测量各 Hub 路径 RTT。
- 对同一远端 `nodeId` 始终单活选用最优健康路径（局域网可达路径优先，其次取最低 RTT；新路径显著更优时平滑切路）；当前活跃 Hub 路径断线或心跳超时时，`<100ms` 自动故障切换至备用在线 Hub 路径，不会盲目重放非幂等写请求，超时或切换后先核实任务与会话连续序号状态。
- 每个浏览器通道在对端按 `channel` 持有独立会话订阅与终端附着；通道关闭、撤销控制权或吊销浏览设备公钥时立即释放全部关联订阅与终端控制权。

---

## 2. 远端资源寻址与白名单边界

- 本机与远程前端统一使用 `@<64 位节点指纹>/<资源 ID>` 区分非当前主控主机的远端资源，发送前校验归属并还原原始 ID（含附属旁路会话引用 `sideOfSessionId`）；个人任务统一采用全局唯一紧凑 `TaskUid`（`<8位节点前缀>-<ULID>`，兼容解析本机旧数字别名），任务内的跨机多会话活书签数组 `sessionIds[]` 与跨机指派 `assigneeBotId` 直接持有规范化的 `@<64 位节点指纹>/<原始会话或Bot ID>` 全局引用（本机资源同步时自动补齐本机节点指纹前缀，接收端落本机视图时自动识别还原）。
- 所有跨机请求都先校验控制权，工作台按明确列举的方法分发请求。控制方法白名单见 [contracts/wire/internal/nodes.ts](../../contracts/wire/internal/nodes.ts)，**不包含** Hub 与设备配对管理（`hub.*` / `node.manage`）、业务插件安装卸载、本机自定义 Adapter 路径挂载/卸载（`agent.plugins` 的 `installLink` / `uninstall` 严格限本机）、凭据或递归多跳转发；可读写目标主机的运行默认值（`global` 与 `bot` 范围）、修改 Bot 基本资料/专属图标与默认权限档位（`bot.update`）、修改项目专属图标（`workspace.update`）、在任意远端会话底栏切换权限模式与模型（`agent.setConfig`）、发起与升格远端会话的附属侧边对话（`sideOfSessionId` 与 `session.promoteSideChat`）、查询远端主机的自定义 Agent 适配器加载与拒载升级诊断（`agent.plugins` 的只读 `list` / `reload`）、原厂命令/技能列表（`agent.commands`）与受控工作区 `@` 引用文件列表（`workspace.files`），以及编辑 Bot 记忆与专题笔记。
- 聊天附件与远程会话内的本地图片预览均通过 E2EE 通道按偏移分块传输（`attachment.upload` / `attachment.read` 及受控工作区图片分块读取），在浏览器端合成 `Blob URL` 渲染，Hub 服务器全程零明文接触；上传缓存随浏览器通道释放。
- 设备授权变更记录节点/浏览设备公钥指纹前缀和动作；跨机工作台 RPC 的诊断连接 ID 带有 `peer-<指纹前缀>-`，便于按来源排查。

---

## 3. 本机 Hub 与节点管理 RPC 契约

| 方法 | 输入与结果 |
| --- | --- |
| `hub.status` | 返回本机统一连接枢纽状态 `HubStatus`：含本机 `nodeId`、展示名称、内置入口 `allowLan` 状态与局域网可达 URL、**官方云端中继状态**（`allowOfficial`、`officialUrl` 固定 `wss://relay.itharbors.com/ws`、`officialWebUrl` 固定 `https://relay.itharbors.com`、`officialOnline`、`officialRttMs?`、`officialLastError?`、`officialInviteUrl?`、`officialInviteExpiresAtMs?`）、所有自定义外部 `upstreams[]`（`hubId`、`name`、`url`、`visibility`、`online`、`rttMs`、`lastError?`）、待人工核对 6 位 SAS 的接入申请 `pending[]` 以及已授权浏览设备列表 `devices[]`（`deviceId`、`name`、`hubName`、`approvedAtMs`、`expiresAtMs`、`multiHost`） |
| `hub.manage` | 严格限本机认证通道调用：`action` 支持 `setLan`（`enabled: boolean`，一键开关本机局域网共享 Hub）、`setOfficial`（`enabled: boolean`，一键开关官方云端中继 `relay.itharbors.com`）、`addUpstream`（`{ name, url, secret?, visibility? }`，`secret` 留空或省略表示连接 `--public` 公共 Hub）、`updateUpstream`（`{ hubId, name?, url?, secret?, enabled?, visibility? }`）、`removeUpstream`（`{ hubId }`）、`createInvite`（`{ hubId?: 'local' \| 'official' \| string }`，生成 120 秒单次有效 `#pair` 零知识网页链接与二维码数据）、`decidePairing`（`{ requestId, allow: boolean, multiHost?: boolean }`，核对 6 位 SAS 后批准或拒绝）、`setDeviceMultiHost`（`{ deviceId, enabled: boolean }`）、`revokeDevice`（`{ deviceId }`，立即吊销公钥并以 `4003` 断开该浏览设备全部 E2EE 连接）。所有变更触发本机 `hub.changed` 事件 |
| `node.status` | 返回按 `nodeId` 全局唯一归并后的协作主机状态 `NodeStatus`：含本机身份、已配对协作主机列表（`online`、`activeHubId`、`activeHubName`、`rttMs`、`candidateHubCount`、`workbench` 对方是否授权本机、`allowWorkbench` 本机是否授权对方、`syncTasks` / `peerSyncTasks` 是否已双向开启「共享个人任务账本」）以及同 Hub 可发现的未配对候选主机 |
| `node.manage` | 严格限本机认证通道调用：`action` 为 `requestPeer`（向同 Hub 可发现主机或凭 `#pair` 邀请发起主机间 E2EE 协同申请）、`authorize` 或 `deauthorize`（`nodeId`，开关允许对方控制本机）、`syncTasks`（`nodeId` 与 `enabled: boolean`，显式开关与该节点的个人任务账本对等同步）、`rename`（本机 `name`）、`defaultHost`（`nodeId`，空串表示当前电脑）、`pause`（`nodeId` 和 `paused`）、`revoke`（`nodeId`） |
| `node.call` | `nodeId` 指定唯一归属主机（底层自动走当前最优 RTT 的活跃 Hub E2EE 通道），`input` 允许 `list`、`progress`、`send`、`delegate`（跨机 1 跳 Bot 委派及跨机任务单点幂等开聊 `reservedSessionId = "sess_task_" + taskUid`）、`taskSync`（仅双方双向开启 `syncTasks` 时交换 `{ versionVector, mutations }` HLC 增量任务日志，接收方须在单 SQLite 事务内完整重放并写入本机 `task_merge_batches` 前像回滚日志后再唤醒本地调度器）、`workbench`。资源 ID 在该节点内解释，禁止会话与控制面嵌套路由 |
| `node.changed` | 本机和获准 `multiHost` 的浏览设备接收变更通知。`host` 指明来源，`topic` 为 `tasks`、`settings` 或 `catalog`。无 `topic` 时重读连接状态和资源。事件不含原始内容或凭据 |

### 跨主机委派启动

`delegate` 的 `start` 操作支持 `reservedSessionId`（由发起方预留），并可携带可选 `safetyMode`。**安全档位遵循「只紧不松 + 目标主机最终裁决」原则**：接收方校验来源主机、父会话和目标 Bot 后，以目标 Bot 自身配置的默认运行权限（未显式配置时收敛至 `default`）作为上限；若请求档位严于或等于目标上限（如目标 Bot 为 `auto`、任务请求 `plan`）则按请求档位启动，若请求档位松于目标上限或跨机/远程请求 `bypass` 则 fail-closed 拒绝启动，不创建会话也不发送首条消息。重复收到相同预留编号时不会再次发送首条消息。活跃 Hub 路径切换或启动结果未知时由发起方查询该编号的状态。
