# 统一多 Hub 端到端加密传输与跨主机 RPC 协议规范

本文定义基于独立顶层包 `hub/`（`@harbor/hub`，见 [ADR-0019](../adr/ADR-0019-unified-multi-hub-e2ee-gateway.md)）的多机与跨端统一接入传输、同构应用层端到端加密（E2EE）握手、多 Hub 并发择优路由、远端资源寻址及节点管理 RPC 契约。日常使用与公网 Hub 部署步骤见[多机互联与远程 Hub 指南](../guides/usage/multi-host-nodes.md)和[手机与异地网页访问指南](../guides/usage/lan-access.md)。

---

## 1. 统一 `Hub` 拓扑、端到端加密握手与多路径路由

### 1.1 本机与跨端入口

本机浏览器通过 CLI 工作台代理访问 Daemon，CLI 直接走本地 Socket，详见[运行时布局](../architecture/runtime-layout.md)。远端浏览器和主机之间通过 WebSocket Hub 转发应用层 E2EE 消息。Hub 准入与目标主机配对是两次不同的校验。

- **内嵌 LAN Hub** 由 `server/nodes` 管理，默认关闭。开启后可绑定指定网卡或 `0.0.0.0`，通常使用 8787，端口占用时可退回动态端口。以实际邀请地址为准。可显式配置 TLS 证书和密钥。

- **内置官方云端中继（`relay.itharbors.com` · 默认关闭一键开启）**：内置官方托管端点 `https://relay.itharbors.com`（公共入口，浏览器工作台使用下述主机专属子域）及 `wss://relay.itharbors.com/ws`（固定标识 `hubId = 'official'`）。坚守 Local-First 原则默认关闭（`allowOfficial: false`，关闭态零外网连接、零后台报错）；用户显式开启后免填地址与密钥直接建立出站 E2EE 中继待命。
- **并发接入 `0..N` 台自定义外部 Hub**：每台守护进程可同时主动向外连接多台自建私有（带 `secret`）或自建公共（无 `secret`，对应 `--public`）外部 Hub，断线按 `1s → 2s → 5s → 30s` 指数退避安静重连。
- **Hub 零信任盲转边界（`--secret` 私有模式与 `--public` 公共模式显式二选一）**：
  - `hub/` 不包含数据库、不持有节点私钥、不执行任何命令，`harbor-hub start` 必须显式指定 `--secret`（或 `--secret-file`）与 `--public` 二者之一（严防误裸奔）；
  - **私有模式（`--secret`）**：节点准入校验签名和 `hubSecret` 的 HMAC。浏览器必须签名，提供 HMAC 时一并校验，外部客户端默认 `visibility: 'paired_only'`（局域网可选 `discoverable`）；
  - **公共多租户模式（`--public`，如 `relay.itharbors.com`）**：免共享 `hubSecret`，但**强制校验连入主机的 `Ed25519` 随机挑战签名与 `nodeId === sha256(publicKey)`**（杜绝抢注或冒充他人 `nodeId`），**服务端强制覆写所有节点 `visibility: 'paired_only'` 全隐身**（忽略客户端上报的 `discoverable`，彻底阻断公共节点枚举），并执行单 IP 并发连接上限、单 `nodeId` 并发关联客户端通道上限及单连接滑动窗口帧率/字节吞吐配额限流（单帧上限 `4 MiB`，超限以 `1008` / `1009` 保护性断开）。

#### 官方中继的浏览器源隔离

`nodeId` 是原始 32 字节 Ed25519 公钥的 SHA-256 摘要，以 64 个小写十六进制字符表示。将摘要字节按 RFC 4648 Base32 编码为小写且不加填充，得到 52 字符 DNS 标签。末字符仅可为 a 或 q。身份不变时地址不随名称、重连或 IP 变化。该标签可逆，不能用于保密或替代授权。

启用 `--public --host-domain relay.itharbors.com` 后，公共 Host 只提供 `/healthz` 与无 Origin 的节点 `/ws`，后者仅接受 `hub.auth`。单层合法子域提供相同前端文件。浏览器必须从该 HTTPS 源连接同源 `/ws`，仅可用 `hub.auth_client` 访问标签对应的 targetNodeId。Hub 以 Host 为准，拒绝其他源和角色，原配对策略与转发目标限制继续生效。子域响应不取决于主机是否在线。

官方设备邀请将一次性参数放在专属地址片段中，忽略通用 pairWebBaseUrl。浏览器只接受与本域一致的邀请和缓存目标。握手中的 canonicalHubKey 仍是守护端的 `wss://relay.itharbors.com/ws`，浏览器同时验证响应公钥摘要、声明身份及签名。主机间邀请与中继连接继续走公共地址。未配置该选项的自建和 LAN Hub 保留原行为。协议代际、消息结构与授权范围不变。

### 1.2 同构应用层 E2EE 握手、`#pair` 锚点与 6 位 SAS 核验
- **持久身份**：
  - 每台主机在 `data/nodes/identity.json`（`0o600`）保存持久 `Ed25519` 身份密钥对，`nodeId = sha256(publicKey)`（64 位十六进制指纹）；严禁跨机器拷贝 `data/nodes/` 目录。
  - 首次加载有效身份时将本机 ID 写入 `identity-id.json`。已有校验记录、配置、旧身份或写入残留时，缺失身份文件会阻止节点启动。密钥或 ID 不匹配时同样停止加载。请停服后恢复本机原目录备份，无法恢复时使用新数据目录重新配对。校验记录只用于发现意外替换，不能在整个目录丢失或被替换时验证旧身份。
  - 每个手机或远程浏览器在本地持久化设备 `Ed25519` 身份密钥对，网络上不传输静态口令或本机 `daemon.token`。
- **`#pair` 零知识一次性配对与 SAS 防中间人核验**：
  - 配对网页链接格式为 `http(s)://<hub-host>/#pair=<nodeId>.<inviteId>.<oneTimeSecret>`（前后端分离部署时可附 `&hub=wss://...`；`#` 锚点内容永不经 HTTP 发往 Hub 服务器，有效期 120 秒、单次有效）。
  - 每次建立端到端通道（浏览器 ↔ 主机，或 主机 ↔ 主机）均使用临时 `X25519` 密钥对执行 ECDH 前向保密密钥派生（HKDF-SHA256），并以双方 `Ed25519` 长期私钥对握手转录哈希（`transcriptHash`）双向签名。
  - 新浏览设备或新协作主机首次申请绑定时，两端屏幕根据 `transcriptHash` 确定性派生 **6 位数字短验证码（SAS）**；本人在目标主机或已有可信工作台核对短码并允许后，目标主机才记住对方公钥指纹。已获授信的公钥后续在任意共同 Hub 相遇均自动双向验签恢复 E2EE 通道，同一身份切换路径无需重复配对。浏览器更换网页来源时按[跨域重授权规则](../security/compatibility-and-migration.md)处理。
- **浏览器断线恢复**。公共 Hub 的普通 `4001` 可能表示目标离线。已有授权的工作台，或正常打开同一 Hub 下已保存主机的浏览器，遇到此类准入失败、`4005` 或 `hub.peer_offline` 时按原有退避策略复查授权。手动重连跳过等待，复用进行中的检查。只有授权成功才能恢复业务连接。重试不重新提交配对申请，明确拒绝、邀请过期和主机确认撤销按原流程处理。
- **逐帧 AEAD 加密与网关权限边界**：
  - 握手建立后的业务帧（`hello / request / response / stream / ping / pong / changed` 及二进制终端/资源块）全部使用 AEAD（`ChaCha20-Poly1305` / `AES-256-GCM`）配合严格单调递增 64 位 `seq` 加密防重放；任何比特篡改或重放立即断开通道。
  - 每次请求核验发起方身份、配对状态和目标归属。已配对浏览器均可使用完整工作台。hook 和受管 Agent 不得管理设备或批准配对。常规 Bot 编排沿用独立的会话身份校验。

#### V1 可选中继编码与升级回退

沿用 [ADR-0020](../adr/ADR-0020-two-package-protocol-compatibility.md) 的协议代际和签名转录。Hub 连接各自通过 challenge、auth 和 welcome 求交集。发起端只有在本连接支持 `binary-relay-v1` 时才在 E2EE init 提出它，响应端再与自身能力和所在 Hub 连接取交集。两端校验签名覆盖的能力和帧上限。浏览器业务能力还须经过 RPC hello。每次重连重新计算，不按 buildId 推测能力，不跨路径复用密钥、序号或待发批次。

| 组合 | 数据路径 |
| --- | --- |
| 新 Hub、新浏览器和新 Server | 协商成功后可双向发送二进制密文。两台新 Server 经 Hub 通信也适用 |
| 旧 Hub、新端点 | 外层仍为 JSON + Base64。端点可独立协商[密文内编码](wire-protocol.md) |
| 旧浏览器或旧 Server | 与旧端的通道继续使用原 JSON 密文信封、原附件 RPC 和逐条事件 |
| 未声明能力、重新选路或回滚 | 只用当前路径共同声明的能力。握手或验签失败终止通道，禁止尝试更弱握手 |

这里的旧端指已支持 `harbor.compat.v1` 的版本。可按任意顺序升级或回退各部署，切换前等待写操作完成，重连后核对操作结果。无需迁移配对数据。Hub 控制、握手、状态和关闭消息始终为文本 JSON。数据仍经过 Hub，无直连或新监听端口。

二进制 WebSocket 消息只表示一个 `e2ee.frame`。按顺序为魔数 `48 52 01`（十六进制）、通道名长度 u8、序号 u64 BE（1 至 JS 安全整数上限）、目的 ID（64 字节小写十六进制 ASCII）、仅转发时由 Hub 根据认证连接写入的来源 ID（同格式）、通道名（1 至 128 字节，沿用 safeId）和带 16 字节认证标签的密文。沿用原有方向、序号、AAD 和 ChaCha20-Poly1305。Hub 仅解析路由字段，复核两侧 `e2ee-relay` 和二进制能力、路由权限、流量配额以及收发两种信封长度。路径上限取两侧与 4 MiB 的最小值。未协商的二进制或畸形头部按协议错误处理，超出目的路径限额不转发。JSON 路径复用计量时生成的字符串。

### 1.3 多 Hub 路径选择

- 建链后收到对端首条加密权限 `hello` 才将路由视为在线，避免重连期间使用尚未初始化的工作台权限。
- 按 `nodeId` 去重。同一远端同时使用一条健康路径，优先内嵌 LAN，再比较 RTT。当前路径不可用时选择可用候选。恢复 LAN 可立即切回。同类路径都有实测值时，改善至少 15 ms 或 30% 才切换，避免来回切换。排序占位值不能当作实测延迟。
- 默认心跳间隔 10 秒，允许丢失计数为 3。主动关闭与静默断网的检测耗时不同。切换后先核对任务和会话进度，不盲目重发写请求。
- **性能目标与证据**。保留原 `<100 ms` 切路目标，尚无端到端达标结论。分别计量故障到发现、发现到选中备用路径、选中到业务恢复。[模拟测试](../../tests/e2e/multi-hub-failover.test.ts)在测试中以 250 ms 周期采集真实 RTT，生产默认周期仍为 10 秒。模拟测试对主动关闭场景断言 `<250 ms`，另有 1500 ms 内轮询确认备用路径的用例。两者均不能证明公网、移动网络的恢复耗时或吞吐量。

- 每个浏览器通道在对端按 `channel` 持有独立会话订阅与终端附着；通道关闭、解除配对或吊销浏览设备公钥时立即释放全部关联订阅与终端控制权。

---

## 2. 远端资源寻址与白名单边界

- 本机与远程前端统一使用 `@<64 位节点指纹>/<资源 ID>` 区分非当前主控主机的远端资源，发送前校验归属并还原原始 ID（含附属旁路会话引用 `sideOfSessionId`）；个人任务统一采用全局唯一紧凑 `TaskUid`（`<8位节点前缀>-<ULID>`，兼容解析本机旧数字别名），任务内的跨机多会话活书签数组 `sessionIds[]` 与跨机指派 `assigneeBotId` 直接持有规范化的 `@<64 位节点指纹>/<原始会话或Bot ID>` 全局引用（本机资源同步时自动补齐本机节点指纹前缀，接收端落本机视图时自动识别还原）。
- 目标主机校验直接配对关系，按明确列举的操作处理请求。同一目标的项目、Bot、会话、审批、终端、任务、诊断、设置、插件、设备和 Hub 管理在各端一致。校验内部操作及其参数，禁止透传原始凭据或递归代理。平台管理请求需来自本人，未配对设备不能自批。
- 聊天附件与远程会话内的本地图片预览均通过 E2EE 通道按偏移分块传输（`attachment.upload` / `attachment.read` 及受控工作区图片分块读取），在浏览器端合成 `Blob URL` 渲染，Hub 服务器全程零明文接触；上传缓存随浏览器通道释放。
- 设备授权变更记录节点/浏览设备公钥指纹前缀和动作；跨机工作台 RPC 的诊断连接 ID 带有 `peer-<指纹前缀>-`，便于按来源排查。

---

## 3. 目标主机的 Hub 与节点管理 RPC 契约

| 方法 | 输入与结果 |
| --- | --- |
| `hub.status` | 返回本机统一连接枢纽状态 `HubStatus`：含本机 `nodeId`、展示名称、内置入口 `allowLan` 状态与局域网可达 URL、**官方云端中继状态**（`allowOfficial`、`officialUrl` 固定 `wss://relay.itharbors.com/ws`、`officialWebUrl` 为当前主机的 `https://<label>.relay.itharbors.com`、`officialOnline`、`officialRttMs?`、`officialLastError?`、`officialInviteUrl?`、`officialInviteExpiresAtMs?`）、所有自定义外部 `upstreams[]`（`hubId`、`name`、`url`、`visibility`、`online`、`rttMs`、`lastError?`）、待人工核对 6 位 SAS 的接入申请 `pending[]` 以及已授权浏览设备列表 `devices[]`（`deviceId`、`name`、`hubName`、`approvedAtMs`、可选 `expiresAtMs`） |
| `hub.manage` | 本人经任一可信工作台调用：`action` 支持 `setLan`（`enabled: boolean`，一键开关本机局域网共享 Hub）、`setOfficial`（`enabled: boolean`，一键开关官方云端中继 `relay.itharbors.com`）、`addUpstream`（`{ name, url, secret?, visibility? }`，`secret` 留空或省略表示连接 `--public` 公共 Hub）、`updateUpstream`（`{ hubId, name?, url?, secret?, enabled?, visibility? }`）、`removeUpstream`（`{ hubId }`）、`createInvite`（`{ hubId?: 'local' \| 'official' \| string }`，生成 120 秒单次有效 `#pair` 零知识网页链接与二维码数据）、`decidePairing`（`{ requestId, allow: boolean, expiresInDays?: number }`，核对 6 位 SAS 后批准本人设备/协作主机配对或拒绝）、`setDeviceExpiry`（`{ deviceId, expiresInDays? }`，调整浏览设备有效期）、`revokeDevice`（`{ deviceId }`，立即吊销公钥并以 `4003` 断开该浏览设备全部 E2EE 连接）。所有变更触发本机 `hub.changed` 事件 |
| `node.status` | 返回按 `nodeId` 全局唯一归并后的协作主机状态 `NodeStatus`：含本机身份、已配对协作主机列表（`online`、`activeHubId`、`activeHubName`、`rttMs`、`candidateHubCount`、`syncTasks` / `peerSyncTasks` 是否已双向开启「共享个人任务账本」）以及同 Hub 可发现的未配对候选主机 |
| `node.manage` | 本人经任一可信工作台调用：`action` 为 `requestPeer`（向同 Hub 可发现主机或凭 `#pair` 邀请发起主机间 E2EE 协同申请）、`syncTasks`（`nodeId` 与 `enabled: boolean`，显式开关与该节点的个人任务账本对等同步）、`rename`（本机 `name`）、`defaultHost`（`nodeId`，空串表示当前电脑）、`pause`（`nodeId` 和 `paused`）、`revoke`（`nodeId`） |
| `node.call` | 按目标 `nodeId` 路由，资源 ID 在目标主机解释。入口、返回值和重试条件见下表。 |
| `node.changed` | 本机和已配对的浏览设备接收变更通知。`host` 指明来源，`topic` 为 `tasks`、`settings` 或 `catalog`。无 `topic` 时重读连接状态和资源。事件不含原始内容或凭据 |

### 外部 RPC 入口

| 调用者与目标 | 允许范围与拒绝条件 | 返回与断线处理 |
| --- | --- | --- |
| 已配对浏览设备或本机认证非受管客户端 → 本机或已配对远端 | 本机直接执行资源操作；远端须在线、未暂停且已通过 SAS 配对（单跳直达，拒绝 `peer-` 通道再次嵌套发起 `node.call` 与外部调用 `taskSync`） | 保留目标 RPC 的 `result` 或 `error`；查询与委派按下表返回，`task` 和 `send` 成功为 `true`。重连恢复查询与订阅，写入先核实 |
| 受管 Agent → 任意目标 | 禁止 `node.call` | 拒绝，不重试 |

嵌套方法以 [NodeOperation 的 workbench.method 枚举](../../contracts/wire/internal/nodes.ts) 为完整白名单。通道协议能力和目标配对信任状态另行检查，操作完成后复核路由与实时配对状态。

### 内部节点操作

| 操作 | 调用者、目标与授权 | 成功返回与重试 |
| --- | --- | --- |
| `list`、`progress` | 已配对且未暂停的本人主机 → 资源主机 | `NodeSnapshot`、`NodeProgress`，可重查 |
| `send` | 已配对且未暂停的本人主机 → 可写会话 | `true`，不盲重发 |
| `delegate` | 已配对且未暂停的本人主机 → Bot 主机 | `NodeDelegateResult`，只重试查询 |
| `task` | 已配对且未暂停的本人主机 → 任务主机 | 单项命令成功为 `true`，结果未知先查 |
| `taskSync` | 仅内部 `callPeer`，要求双方已配对且双向开启 `syncTasks`。传 `versionVector` 及可选 `mutations`，每批最多 500 条 | `TaskSyncDelta` 含版本向量、增量、可选 `hasMore` 和 `clockDriftMs`。按向量续传，接收方事务提交 HLC 变更和回滚前像后触发调度 |
| `workbench` | 已配对且未暂停的本人主机 → 目标独立工作台通道，逐方法校验并禁止多跳 `node.call` | 转发 RPC 响应，读可恢复，写先核实 |

### 跨主机委派启动

- **普通委派**。验证来源、父会话和目标 Bot，按目标 Bot 默认配置新建，未覆盖项继承目标主机上该 Bot 绑定的 Agent 插件默认值。调用方不指定模式，父会话的模式不限制子 Bot。最多跨 Bot 一跳。
- **任务启动**。目标主机按目标 Bot 默认权限启动。跨主机启动拒绝旧任务传入的权限覆盖，来源端须先在详情改用 Bot 默认权限。日历循环的任务派发携带可选 `automated: true`，目标端保留该标记用于会话分组和 Worker 审批超时。普通 Bot 委派不允许设置此标记。纯计算节点与账本节点遵循同一规则，目标无需启用任务扩展。
- **去重与核实**。任务扩展预留 `reservedSessionId = sess_task_<taskUid>`。接收方按预留编号去重，不重复发送首条消息。来源端在发往纯计算节点前将执行授权 ID、目标 Bot 和带主机前缀的预留号持久写入本机 `task_meta`。响应丢失或重启后，同一意图只用 `delegate.status` 退避核实。明确的启动前拒绝（错误响应可选 `rejectedBeforeStart: true`）才记为派发失败。旧端无标记的错误按未知处理。
- **状态兼容**。保留原 `status`，可选 `sessionState` 区分 `missing`（继续核实）、`archived`（关联已关闭会话）、`present`（按执行状态关联）。旧端单独返回 `failed` 不足以判断是否创建。预留号复用核对来源、父会话和 Bot，复用与带游标查询使用相同状态判定。

## 官方中继的可选 WebRTC 数据通道

### 浏览器到主机

- 仅内置官方端点支持主机设置 `hub.manage {action:"setDirect",enabled:boolean}`。状态为可选 `hub.status.directEnabled`，缺失时隐藏入口。默认关闭，关闭官方中继或设备接入会重置。只有服务端标记的本机管理连接可以开启，响应中 canEnableDirect 缺失或为 false 时禁止开启。已获管理授权的远端仍能关闭。主机开关适用于该主机已授权的浏览器。
- 仅专属 HTTPS 来源、同源 WSS、支持 WebRTC 的浏览器提议 `direct-data-v1`。E2EE 握手签名绑定设备、主机、通道和协商结果。须同时通过二进制中继协商、授权和 RPC hello。Relay 保持在线，继续认证、心跳、撤权、传递信令及接管数据。旧端没有完整交集，继续原路径。Hub 无需理解新信令。
- 只在已协商的通道内使用密封明文前缀 0xff（普通帧长度最高字节不会取此值），后接 UTF-8 JSON，最多 4096 字节。主机发送 `{token,expires,sdp}`，浏览器原样回显 128 位随机 token 和毫秒截止时间并返回 answer。仅当前尝试、15 秒内的一次应答有效。浏览器允许主机时钟最多领先 5 秒，拒绝已过期的提议。浏览器在主机声明的截止时间和本地 15 秒上限中取较早者。主机仍校验原截止时间。关闭用 `{token,stop:true}`。信令不跨密钥、通道或重连复用。时钟偏差、失败或超时保留 Relay。
- 默认主机为 ICE Lite，浏览器不回传候选。官方公共 Hub 显式设置 `HARBOR_DIRECT_STUN=1` 后才向主机提供 `direct-full-v1`。主机仅在内置官方连接协商到该能力后将其纳入浏览器 E2EE 协商。RPC hello 也须匹配。主机网络存在多个活跃接口或未知接口时保留 ICE Lite。浏览器以规范化 offer 中的 `a=ice-lite` 为准，拒绝未协商的 Full ICE。
- Full ICE 双端使用固定的 `stun:relay.itharbors.com:3478`，应用给发现阶段约 1.5 秒预算。双方通过原生 ICE 或 werift 进行 UDP 检查。禁用库默认服务器，无 TURN 和第三方地址。对端不得提供服务器 URL。只使用有序数据通道，两端按白名单重建单个 SCTP 描述，使用固定占位地址、ICE 凭据、角色、SHA-256 DTLS 指纹和至多四个公网单播 UDP host 或 srflx 候选，主机还可提供下述临时名称。丢弃相关地址、基础标识、网卡信息、保留地址、可识别的 EUI-64、其他域名和扩展。无原始 SDP 日志或信令。UDP 或解析失败仍可保留可用候选或 Relay。
- `direct-roam-v1` 双层协商后，主机通过同一密封信令发送 `{ready:true}` 或 `{ready:false}`。前者允许浏览器在网络事件后请求 `{retry:时间戳}`，无可用候选时也可重试。后者清理直连，禁止重试。主机重新校验授权、开关、15 秒新鲜度和 10 秒最小间隔。先按序重放在途密文再启动新尝试，每次重新生成 token、ICE 参数和临时名称。旧端无此控制流。
- 有序可靠 DataChannel（协商 ID 0）传输原 E2EE 密文。每片为大端 uint32 序号、uint32 完整密文长度、最多 12 KiB 数据。长度 0 表示本通道已验收相应序号的 ACK。每方向只重组一帧，使用原帧限额。发送方最多缓存 128 个未确认帧及 1 MiB 密文。超过窗口、序号范围、发送缓冲阈值、1.8 秒无确认或断开时，停止直连并依序通过 Relay 重放未确认的同一份密文。接收方丢弃已直连接收的重复序号，继续使用原 E2EE 连续序列。ACK 不代表 RPC 已执行成功。
- 切换时，首个直连帧可能先于在途的中继帧到达。仅在本次直连尚未交付过数据时，接收方允许最多 8 个前序帧仍在中继途中。复用原有单帧缓冲区暂存密文，最多 1 MiB，从首个提前到达的分片起最多等 1.8 秒，后续分片不续期。前序帧按序认证并交付后，再检查会话权限、按连续序号认证直连帧、交付并确认。等待时再来另一帧、超时或后续直连出现序号缺口均回退。撤权、关闭及换代清空缓冲，排队的旧回调失效。没有新增信令、地址交换或协议字段。
- 同一会话中切换不重新执行业务请求。丢失 Relay、撤权或会话销毁会清理队列和通道，按原规则重新认证，不跨会话重试有副作用请求。路径失败后留在 Relay，可由网络事件、重连或重新开启触发新的协商。关闭开关再回退前端和守护端即可，无密钥或授权迁移。

### 同网临时名称

- `direct-mdns-v1` 是附加能力。只在官方专属来源、既有直连策略打开、设备已授权且 E2EE 和 RPC hello 均协商成功后启用。旧端继续原路径。手动 LAN、自建和主机间连接不参与。
- 双方以 SHA-256 和独立用途前缀从本次随机 token 派生一个 UUID 形态的临时名称。仅允许对应尝试的精确单标签 `.local`，不接受任意域名、网卡名、候选基础标识或相关地址。名称不承载 token、长期主机标识或 IP。组播中的同名或伪造回答可能导致连接失败，不能代替已认证信令中的 DTLS 指纹、ICE 凭据和原业务 E2EE 密钥。
- 主机仅选一张匹配以太网或 Wi-Fi 命名规则且具有实际 UDP host 候选的 RFC1918 IPv4 接口，前缀至少 /16。多义时跳过。仅在该接口加入 IPv4 mDNS 组，对源端口 5353 的同子网精确 A 或 ANY 查询响应，组播 TTL 1、记录 TTL 5 秒、最多三次、间隔至少 250 ms。无主动宣告或网段扫描。最长监听 6 秒，连接成功、关闭、会话销毁或撤权立即清理。局域网旁观者可见短期别名及本地地址。
- 浏览器端限定 macOS 或 Android Chrome 环境，并要求本次原生 ICE 自身生成 mDNS host 候选后才交给原生 ICE 解析远端名称。应用不调用 DNS、HTTP 或外部解析服务。保留系统权限限制。给同网路径 750 ms 优先期，未建立时加入原有公网候选。整个尝试仍受 15 秒上限约束，失败继续中继。
- 浏览器监听 online、pageshow、前台恢复和可用的 Network Information API。隐藏或离线取消等待，稳定 850 ms 后才尝试，两次请求至少相隔 11 秒，销毁会话时注销监听。iOS 不交付远端临时名称，只使用可用的公网候选和中继。无事件的 Wi-Fi 切换可能需要刷新。

### 验证与主机互联评估

构建完整包后，具有本机可达公网单播接口和 Chrome 的环境可设置 `PLAYWRIGHT_CORE` 指向本地 playwright-core，再运行 `node scripts/check-direct.mjs`。HTTP 和 WS 由测试拦截，使用临时身份、模拟 Hub 和内存附件处理器，Chrome、主机 E2EE 管理器与 DataChannel 为真实实现。检查 RPC 顺序、附件逐字节一致、直连期间中继业务量、上传中断及主动关闭。该实验不能预测公网速度。

同一脚本加 `--mdns-only` 强制移除全部公网候选并校验两次尝试的名称不同，加 `--mdns-blocked` 仅留临时名称且阻断解析，验证超时后中继可用。加 `--mdns-public` 阻断名称解析并保留公网候选，验证公网直连可用。加 `--stun` 时两个本地 UDP Binding 服务分别接收浏览器和主机请求。测试只将固定端点重定向到回环，`--stun-drop` 丢弃应答。中断上传后模拟连续 online 事件，验证不重连 Relay 也能恢复直连，关闭后无新增 Binding。另加 `--synthetic-srflx` 可将主机本地可达候选改为模拟的等址映射，注入关联地址，确保 Chrome 只收到清理后的 srflx 并完成数据传输。此实验没有模拟运营商 NAT。同机实验不覆盖两台物理设备之间的无线接入点、跨网漫游或真实手机权限。

现有主机互联已经支持官方 Hub 的节点邀请与双向批准。公共路由仅向获准节点暴露目录，首条邀请与后续授权通道由 Hub 校验。`tryDialPairedPeersOnHub` 只对可信、可见、未撤权的节点按 ID 拨号。`peer-e2ee.ts` 需要独立的加密 hello，再应用 workbench、syncTasks 等权限。`selectOptimalRoute` 优先工作台能力与 LAN，之后按 RTT 和滞回择路。`tests/e2e/multi-hub-failover.test.ts` 覆盖模拟官方与 LAN 的故障切换。

`tests/unit/contracts/wire/direct.test.ts` 用节点请求形状验证了密文分片与打开，可以在单条已授权 PeerRouteLink 内复用序列、分片和确认。双方都是守护端时需要额外的主动 ICE 角色、双向策略协商及路由销毁联动，不能把两端均设为被动 ICE Lite。还需单独验证跨路由权限变更、任务同步、终端流与撤权。当前节点能力列表不声明该扩展，没有新增主机间直连、官方路由或权限。

本地还可执行 `node scripts/check-direct-peers.mjs`。该脚本在同机建立两个独立 Node WebRTC 端点，主动端只存在于脚本中。使用临时双向密钥和内存信令，断言仅 offer 与 answer 经过模拟中继，请求和 64 KiB 响应完整地经过真实 DataChannel。它验证传输可行性，不包含跨机 NAT、真实配对、持久授权或节点 RPC 调度。

### 由主机分发工作台

官方网关的外层路由握手使用 `GATEWAY_WIRE_VERSION=1`，不根据业务 RPC 版本切换。浏览器引导在主机独立来源消耗配对片段，经同源 WSS 完成设备认证、主机身份和短码核对。旧端没有 `host-workbench-v1` 时仍能使用原发布入口。新引导提示升级主机或改用手动 LAN，不自动跳转。

1. 在主机与浏览器的签名握手及 hello 中协商 `host-workbench-v1`。不要求 WebRTC。完成 hello 前不读资源，之后可以走 Relay 或既有 Direct 路径。网关不处理资源 RPC。
2. 引导在当前加密连接上发送 `workbench.resource`，参数为 `{manifest:true}`。仅当前授权、官方端点、在线且设备接入开启时可用。返回严格对象 `{nodeId,version,files}`，依次列出 app.js 和 app.css 的 name、size 和 SHA-256 digest。来源认证来自当前 E2EE 会话，摘要用于内容校验，不是独立的发行者签名。
3. 请求 `{index,offset,digest}`，索引只能为 0 或 1，偏移按 96 KiB 对齐，响应包含 index、offset 和 Base64 data。每次只有一个未完成请求，超时 15 秒，每会话最多 180 个资源请求。每个文件上限 8 MiB，盘上清单上限 2048 字节。主机只从安装位置加载固定文件，拒绝链接、长度或摘要不符。受原帧限额、背压和撤权约束。
4. 浏览器重新验证清单与每个缓存文件，仅补齐缺失或损坏的文件。以主机、版本和完整清单为键，一次 IndexedDB 事务保存整组资源。没有离线授权，存储不足时可使用已验证的内存副本。新会话由主机选择版本，旧版本仅在主机重新认可时使用。
5. 完整验证后才向隔离子页交付资源和一次性端口。引导消费子页 hello，返回已建立连接的能力交集。每条端口消息必须递增且只含一个完整业务帧。禁止重新握手、签名、资源请求、跨主机调用和设备管理，仅允许关闭已有直连。丢失授权、连接关闭、重载或再次导航会撤销端口。不会自动重放业务 RPC。

### 工作台会话和恢复

协商分发能力后，主机在加密 hello 结果附带设备本次批准时间 `approvedAtMs` 和截止时间 `expiresAtMs`。引导对照本次签名设备 ID。两项时间只供引导使用，缺少时禁用跨刷新恢复。主机仍按当前授权记录核验每次调用、异步回复与出站帧。修改授权时由主机决定是否终止旧连接。浏览器时钟不能延长主机授权。

引导的[静态方法表](../../frontend/protocol-client/internal/bridge-policy.ts)独立于服务端 RPC 注册表。新增方法先拒绝。单次请求递归检查嵌套目标和带主机前缀的资源标识，PTY 单独解码会话 ID。设备管理只允许关闭直连，不允许代理调用、切换目标、修改信任、部署插件或跨主机委派。设置、审批、Bot 更新与运行权限变更由本次连接的父页核对来源和方法，发送前重新检查连接与时限。服务端原有授权仍生效。

第二个端口接收本次沙箱的草稿和布局写入，以及需用户确认的文件保存和 HTTPS 外链请求，不提供读取接口或 RPC。刷新时，父页只在当前在线认证、清单验证和授权范围匹配后交付筛选出的初始值。冻结和 pagehide 都销毁会话，恢复时重载并重新认证，不重发未确认命令。

父页保留 boot- 请求 ID 前缀。在 agent.approve 确认前后分别请求当前会话的分页 agent.subscribe 快照，核对同一待审事件及请求标识。不存在、被替换、会话失效或快照失败时不发送决定。最终执行仍由主机核权。

中继异常关闭 1006、服务重启 1012、稍后重试 1013 或认证连接不可达时，通过标签页存储记录连续失败次数。从 1.5 秒起加倍，最多五次，online 可提前触发。每次重载都从授权检查开始，工作台握手成功后清零。不为完整性错误、拒绝或授权过期安排网络重试。无法使用标签页存储时保留手动入口。

每个专属来源最多缓存两份已验证清单对应的资源，单文件最多 8 MiB，每版两个文件，合计最多 32 MiB 净字节。最近使用顺序、写入和淘汰在同一 IndexedDB 事务提交。写入失败仍可运行内存中的已验证资源。回滚仍需主机重新确认对应清单。

### 工作台来源与实际目标

主机在官方 E2EE 会话通过认证、协商分发能力并请求受限工作台资源时，为该连接记录工作台来源。热缓存也必须先取清单。该标记只在主机内传递，不能通过 hello 或 task.change 参数修改。断开后销毁，旧入口和本机客户端沿用原规则。

task.change 提交前按与派发器一致的 resourceHost 和本机节点 ID 检查持久化记录、变更前后负责人和同批子树。还要检查受影响的父任务和引用变更任务的前置依赖关系。即使只提供 ID 和版本也不能启动或重新安排另一台主机的 Bot。保守拒绝涉及这些远端派发关系的整笔编辑，包括部分不会立即启动的变更。失败不写任务、同步日志或派发队列，也不发送变更通知。已有独立排程仍按原有规则运行。

引导和主机分别严格校验启动查询。daemon.plugins 只接受 action=status、businessVersion=1，返回 task、bot 的版本化启用状态。agent.plugins 只接受 action=list，返回只读兼容信息和空的管理字段，沿用单独加载的 agent.catalog，不调用插件管理器或刷新、探测、联网。任何额外参数、路径、重载和安装请求均拒绝。原有鉴权和本机管理接口保留。
