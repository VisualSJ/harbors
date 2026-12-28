# Harbors 威胁模型与安全边界（Threat Model）

> 本文描述个人工作台的目标边界。历史里程碑仅供追溯，当前设计的验收以[验证矩阵](verification-matrix.md)为准。

---

## 1. 八大安全领域设计原则

Harbors 安全架构按 8 个正交领域组织，并服从仓库 8 个包的五层单向 DAG 物理边界（`.dependency-cruiser.cjs`）：

| 编号 | 安全领域 | 核心设计原则 |
| :--- | :--- | :--- |
| **D1** | **默认零外连与最小暴露面** | 后台守护进程默认仅监听回环地址与私有 Unix Socket（`0o700`/`0o600`），默认不建立任何外部网络出站连接；远程与多 Hub 入口均为显式 Opt-in。 |
| **D2** | **强身份与端到端加密（E2EE）** | 每台主机与客户端均持有持久 Ed25519 身份密钥；所有跨设备与跨节点会话均通过 X25519 + HKDF-SHA256 + AES-256-GCM 端到端加密并绑定握手抄本（transcript）签名，中继节点不可解密业务明文。 |
| **D3** | **显式声明式授权（Default-Deny）** | 所有 RPC、复合入口与非 RPC 通道均遵循默认拒绝原则；每个方法必须在统一策略表中显式声明权限与边界，禁止隐式放行或凭版本差异扩权。 |
| **D4** | **个人设备信任** | 验证配对、有效期和撤销状态。可信设备操作对等，跨机核对来源及目标，终端接管仅协调输入。 |
| **D5** | **工作现场与进程隔离边界** | 明确区分代码工作树隔离（Git Worktree）与操作系统权限隔离；受管 Agent 仅继承当前 OS UID，不伪称容器沙箱；进程控制面与凭据存储严格避免暴露到不受信任环境。 |
| **D6** | **凭据最小留存与分层存储** | `daemon.token` 绝不进入浏览器、启动链接或日志；敏感密钥（节点身份私钥、Hub 准入密钥）与普通运行状态解耦存储并强制 `0o600` 权限；浏览器侧优先使用不可导出 WebCrypto 密钥材料。 |
| **D7** | **安全事件与恢复** | 记录配对、撤销和连接变化，日志脱敏。日志故障不阻塞原厂审批和撤销。 |
| **D8** | **防漏跑自动化验证门禁** | 安全承诺与自动化测试及 CI 门禁建立 1:1 可追溯映射；门禁强制校验必跑套件完整性、非零执行用例数及零跳过（`skipped = 0`、`todo = 0`），防止静默漏跑。 |

---

## 2. 三种部署模式信任边界

### 模式 A：本机工作台（Local Workbench，默认）

- **拓扑**：浏览器经本机工作台代理连接 Daemon。CLI 管理命令使用本地 Socket，见[系统概览](../architecture/system-overview.md)。
- **信任边界**：
  - 本机 Daemon 仅在用户私有目录 `~/.harbor/run/`（`0o700`）发布 `daemon.sock`（`0o600`）、`process-host.sock`、`hook.sock` 与供回环 WebSocket/Sidecar 使用的 `daemon.token`（`0o600`）。本机同 OS UID 的 CLI 与受管会话经目录属主与 `0o700` 非软链信任校验后免 Token 直连 `daemon.sock`。
  - `harbor start` 通过单次有效（60 秒 TTL）随机路径或系统 6 位数字确认弹窗向同源浏览器签发基于 HMAC-SHA256 派生的浏览器续期密钥，由工作台代理在转发至 Daemon 回环 WebSocket 时核验并置换为 `daemon.token`；`daemon.token` 绝不下发至浏览器。
  - 仅接受严格匹配的 `Host` 与同源 `Origin`；图片、附件与插件请求均受工作台授权保护。
- **不在信任边界内**：同机其他浏览器标签页中的恶意网站（靠 Host/Origin + 同源隔离阻断）；同机其他 OS 用户（靠 `0o700`/`0o600` 文件系统属主校验阻断）。

### 模式 B：局域网内嵌 LAN Hub（Embedded LAN Hub，显式开启）

- **拓扑**：`局域网移动/桌面浏览器` ↔ `Daemon 内嵌 LAN Hub（TLS 可选）` ↔ `本机 Daemon (BrowserE2eeManager)`。
- **信任边界**：
  - 默认关闭（`allowLan = false`）；开启后由 Daemon 按[节点配置](../protocol/nodes.md)监听并提供静态前端与 Hub 转发服务。
  - **可选本地 TLS（M5）**：支持 `lanTlsCertPath` / `lanTlsKeyPath`（或 `HARBOR_LAN_TLS_CERT` / `HARBOR_LAN_TLS_KEY`）。加载前强制校验属主 UID、拒绝软链（`lstat` + `O_NOFOLLOW`）、私钥权限严格 `0o600` 与 `createSecureContext` PEM 校验；显式配置 TLS 但文件缺失、无效或权限不安全时严格 **fail-closed 启动失败**，严禁静默降级回明文 HTTP。自连通道通过 pinned `tlsCa` 验证证书，绝不禁用 TLS 校验。
  - 配对必须经由短期邀请（`INVITE_TTL_MS = 120_000`）与 6 位 SAS 校验码确认，授权绑定设备 Ed25519 公钥（零明文密码/Cookie 凭据）。
  - 端到端加密保护通道内容。浏览器还依赖前端分发源可信，明文 HTTP 页面存在被替换风险，需明确提示。
  - 关闭 LAN 入口时以 `WS_CLOSE_CODES.LAN_STOPPED`（`4004`）关闭该入口的连接，其他路径保留，撤销设备时以 `WS_CLOSE_CODES.REVOKED`（`4003`）立即断开。

### 模式 C：普通自建 Hub 与独立前端

以下单服务说明仅适用于普通自建入口。官方部署由网关转发密文，可信引导页验证身份和主机工作台资源，并隔离业务页面。见[引导页边界](direct-privacy.md)和[入口能力表](permission-matrix.md#入口能力表)。

- **拓扑（默认单服务）**：`浏览器` ↔ `公网/自托管 harbor-hub（默认同时托管内置 frontend/dist 与 WSS E2EE 盲转发，HTTPS 保护传输）` ↔ `一台或多台主机 Daemon（出站 WSS）`。
- **拓扑（可选拆分演进）**：`独立托管前端（scripts/serve-standalone-frontend.mjs 或静态 HTTPS 源，meta[name="harbor-mode"]="standalone-relay"）` ↔ `harbor-hub --no-web / HARBOR_HUB_NO_WEB=1（纯转发，非 /healthz 返回 404）` ↔ `一台或多台主机 Daemon（出站 WSS）`。
- **信任边界（诚实声明）**：
  - **静态资源分发信任边界**：浏览器直接访问某 Hub 托管的网页，即意味着**信任该 Hub 首次静态资源（HTML/JS）分发**（本机/局域网直连为零第三方）；HTTPS 保护传输完整性，业务数据仍全程 E2EE，Hub 无法解密业务载荷或伪造已配对设备签名。未来演进路径为 `--no-web` 纯转发 + 独立签名客户端。
  - **中继层定位**：`harbor-hub` CLI 默认托管内置 `frontend/dist`（保留 `--web` / `HARBOR_HUB_WEB=1` / `--static-dir <dir>` 向后兼容，单服务扫码零 404）；显式传 `--no-web` 或 `HARBOR_HUB_NO_WEB=1` 时切为纯 WebSocket 盲转发（非 `/healthz` HTTP 请求返回 `404`，优先级始终高于 `--web`/`--static-dir`）。无论何种模式，中继仅负责挑战验签、配额限流、`paired_only` 隐身目录过滤与 `e2ee.frame` 密文盲转，**绝不持有会话密钥、绝不可解密业务载荷、绝不具备单方面授予设备权限的能力**。
  - **授权 Relay 白名单与动态 vs 静态 CSP 边界**：
    - 独立前端模式通过 `frontend/protocol-client/internal/relay-allowlist.ts` 在发起任何 WebSocket 连接前严格校验目标 Relay 是否在当前 Origin `localStorage` 已授权白名单内；公网明文 `ws://` 严格阻断（回环地址仅开发显式放行）。
    - **动态 CSP 托管（`scripts/serve-standalone-frontend.mjs`）**：按已确认 Relay 列表下发精确 `connect-src 'self' wss://<relay>`（禁通配 `*`、禁裸 `wss:`/`ws:`）；遵守 MDN CSP 不可追加放宽规则，新增/移除 Relay 后经受控重载接口（需 Bearer `adminToken`）原子切换并提示页面重载。
    - **纯静态托管（`scripts/standalone-static-headers.template`）**：无法按用户动态改写响应头，仅下发 `connect-src 'self' wss:;`（禁通配 `*` 与明文 `ws:`），并依赖前端 Relay 白名单拦截器强制人工确认后方可建连。
  - **独立前端视为独立 Origin 域**：每个前端 Origin 持有独立的本地 WebCrypto 密钥对与设备身份，跨域切换时明确引导「重新配对授权」，不迁移旧身份，详见 [兼容与迁移策略](./compatibility-and-migration.md)。
  - **主机核实身份**。目标主机检查配对、撤销、对象归属与操作来源，Hub 不参与业务授权。

---

## 3. 受管 Agent 同 OS UID 隔离边界

Harbors 通过 `pty/`（`process-host`）与 `agent-adapters/` 托管 Claude Code、Codex、Antigravity、ACP 及通用终端进程。其 OS 隔离边界必须如实界定：

1. **进程权限事实**：受管 Agent 与终端子进程均运行在**与 Daemon 相同的当前操作系统用户（OS UID）**下，继承当前用户的环境变量、文件系统读写权限与本机工具链权限。
2. **Git Worktree 边界**：Git Worktree 仅提供**代码分支与工作目录层面的工作空间隔离**，**不构成** Linux Namespace/cgroups 容器、macOS Sandbox 或虚拟机级安全沙箱。
3. **凭据与运行面防护**：
   - Daemon 与 CLI 在向子进程派生环境时不主动注入 `daemon.token` 或节点私钥；但处于同一 OS UID 下的恶意进程理论上仍受宿主 OS 权限模型支配，因此高敏/不可信代码库执行必须由用户结合容器、VM、低权账号或独立远程主机隔离。
   - **本机 IPC 免 Token 与受管会话协作式防呆护栏**：同 OS UID 本机进程共享同一系统用户信任边界，本机 `daemon.sock` 依托 `0o700` 私有目录与 `0o600` Socket 文件系统权限隔离（服务端 `ensurePrivateDir` 与客户端 `verifySocketParentTrust` 强制拒绝非 `0o700`、异主或软链目录），免除冗余 CLI/会话 Token（从根源消除外部 CLI 过滤 `*TOKEN*` 环境变量或 Daemon 重启导致本机命令失联，同时 WebSocket/HTTP 与跨机 E2EE 鉴权 100% 保持严格强制）。全部受管会话创建、唤醒与 `process-host` 热重附着（含 Codex `attachExecSession`）仅注入上下文环境 `HARBOR_MANAGED_AGENT=1` 与 `HARBOR_SESSION_ID`；CLI 在 `HELLO` 声明 `managedSessionId` / `managedAgent` 后，服务端一律通过 `sessionService.getSession(conn.managedSessionId)` 查询权威活跃会话记录（核实真实的 `botId`、`createdByBotId`、`createdBySessionId`、`sideOfSessionId`，绝不采信客户端伪造角色），执行防自批（禁 `agent.approve`）、禁改安全设置与信任关系、禁跨 Bot 写记忆、禁叶子 Worker 套娃及任务最小受控操作面等应用层业务防呆护栏。该机制定位为**应用层防误操作与职责隔离**，**不构成**同 OS UID 恶意进程间的强安全边界（后者由宿主容器 / VM / 独立 OS 账号承担）。
   - `resource.read` 等读取接口对凭证文件名模式（如 `credentials`/`secrets`/`private-key`/`auth.json`/`id_rsa`）执行默认拦截，防止通过工作台只读预览意外外泄敏感文件。
4. **原厂审批**。工具审批由引擎发起，用户在任一可信设备作答。受管进程不能调用平台接口代替本人审批或修改配置。详见[操作边界](permission-matrix.md)。

---

## 4. 默认零外连与用户主动联网服务边界

| 类别 | 默认行为 | 允许联网的前提条件 | 说明 |
| :--- | :--- | :--- | :--- |
| **Harbors 核心守护进程** | **严格零外连** | 仅用户显式启用后开放 | 启动时 `allowOfficial = false`、`allowLan = false`、`upstreams = []`；不静默连接官方 Relay（`relay.itharbors.com`）、不静默上报遥测、不自动下载远程插件或更新包。 |
| **远端 Hub / 多机互联** | 关闭 | 用户主动执行 `hub.manage` / `node.manage` 开启官方 Relay、自托管 Hub 或 LAN 入口 | 连接目标严格限定为用户显式配置的 Hub URL 或已配对局域网节点。 |
| **用户主动使用的 Agent / 模型 API** | 随用户发起的 Agent 会话 | 用户主动启动 Claude Code / Codex / Antigravity / ACP 或主动调用 `agent.quota` | 第三方 CLI 进程自身访问其配置的 LLM API 端点属于**用户主动触发的业务联网**，不由 Harbors 后台在无操作时静默发起。 |
| **前端静态资源** | 零第三方 CDN 外链 | 仅连接当前工作台同源或用户显式配对的 Hub WSS | 生产构建内联打包字体与脚本，不加载外部统计脚本或第三方 CDN 资源（通过 `pnpm test:zero-egress` 实施三层自动化验证）。 |

---

## 5. 设备与连接事件

记录配对、撤销、暂停、恢复和异常连接的时间、目标、身份指纹前缀与结果。日志按用户隔离，限制访问、轮转和留存，不记录原始密钥、邀请链接、任务正文或终端内容。

区分日志失败与身份状态写入失败。仅审计日志不可用时应提示诊断，不阻止原厂模式切换、批准、拒绝或撤销。仍须核验身份、权限和请求状态。验证范围见 [SEC-10](verification-matrix.md#个人工作台证据与差异)。新增信任无法可靠保存时不宣告配对成功。撤销应立即拒绝旧连接，持久化失败时明确告警并重试，恢复前不得从旧记录自动恢复已撤销的访问。

## 6. 冻结的 WebSocket 应用关闭码契约（`WS_CLOSE_CODES`）

M0 在 `contracts/wire/` 冻结以下关闭码常量并 100% 兼容既有语义：

| 常量名 | 编码 | 语义 | 兼容性 |
| :--- | :--- | :--- | :--- |
| `WS_CLOSE_CODES.REPLACED` | `4000` | 同节点/同主体被新连接顶替 | 保留既有 |
| `WS_CLOSE_CODES.UNAUTHORIZED` | `4001` | 凭据无效、邀请过期（`invite_expired`）或未授权访问 | 保留既有 |
| `WS_CLOSE_CODES.PROTOCOL_ERROR` | `4002` | 帧格式非法、Schema 校验失败或协议版本不匹配 | 保留既有 |
| `WS_CLOSE_CODES.REVOKED` | `4003` | 设备或节点授权被显式撤销或拒绝 | 保留既有 |
| `WS_CLOSE_CODES.LAN_STOPPED` | `4004` | 主机关闭 LAN/远程接入入口（与 `frontend/protocol-client` 一致） | 保留既有 |
| `WS_CLOSE_CODES.HOST_OFFLINE` | `4005` | 目标主机离线或中继不可达（M3 已接入 Hub 路由与前端解析，禁止将 Hub `4001` 合成 `4003`） | M0 冻结 / M3 落地 |
| `WS_CLOSE_CODES.AUTH_FAILED` | `4006` | 显式握手/密码学认证失败（M3 已接入 `hub-connector` 与前端解析，保留配对状态） | M0 冻结 / M3 落地 |

---

## 7. M3 显式连接状态机与断连 Fail-Closed 语义

- 后端与前端统一导出 `HubLinkState`、`PeerLinkState`、`ClientConnectionState` 与 `AutostartState` 判别枚举（保留旧 boolean 字段向后兼容）。
- 未知陌生探测仍统一返回 `4001 Unauthorized`（防止在线探测预言机）；已授权/配对通道因目标节点离线中断返回 `4005 HOST_OFFLINE`；仅当收到目标主机明确下发的 `4003 REVOKED` 吊销帧或 `e2ee.state: 'revoked'` 时前端才清空配对状态。
- `hub/router` 的 `syncNodePolicy` 更新白名单后立即以 `4003` 踢除已被移除的存量客户端连接。
- 对审批和跨机请求，在提交前复核配对是否有效。撤销设备 A 时停止 A 的请求，保留原会话的待审批项，用户可在另一台可信设备继续处理。
- 前端移除断连 1500ms 假绿逻辑，统一以 `canMutateHost = conn.state === 'connected' && (!isRemote || peer.linkState === 'connected')` 执行 fail-closed 写控门禁并即时清空终端 `writable`，同时保留输入草稿、选中会话、滚动位置与本机可编辑性。

---

## 8. M4 配对安全、Hub 防滥用、独立密钥存储与浏览器密钥加固

- **邀请票据类型隔离与双向 SAS**：`InviteTicket` 强制区分 `kind: 'device' | 'node'`；浏览器二维码仅签发 `'device'`，节点握手端点严格拒绝 `'device'` 票据并取消 `#pair` 跳过 SAS 自动配对；同一邀请并发申请原子消费仅允许成功一次；`approve()` 回调内二次校验 `now() <= expiresAtMs`。
- **E2EE v2 Transcript 与无明文 SAS 传输**：`computeE2eeTranscriptHash` 升级为 v2 并绑定 `initiatorKind`、`channelId`、`inviteId`、`canonicalHubKey`；`e2ee.state` 不再经 Hub 明文传递 6 位 SAS 校验码（双方均从已验证 transcript 独立派生）；发起端通过 `node.status.outgoingPairings` 展示 6 位 SAS 供双向核验；拒绝未确认的新外部 Hub（`confirmNewHub`）及公网明文 `ws://`。
- **Hub 防滥用与元数据最小化**：公共模式对未知/无有效授权客户端（含携带过期/未知 `inviteId` 探测）统一返回 `4001 Unauthorized` 消除在线预言机；`remoteIp()` 默认仅信 socket `remoteAddress`，`--trust-proxy` 下解析 `X-Forwarded-For` 右侧可信跳；`/ws` 升级校验浏览器 `Origin`（允许无 `Origin` 原生客户端）；`channelToClientConn` 按 `(nodeId, clientId, channelId)` 隔离防碰撞，`unregister()` 清理 `authorizedNodePairChannels`；握手缓存设容量上限与 TTL；私有 Hub 密钥最小长度提升至 24 字符；`buildAllowedClients()` 按 `canonicalHubKey` 过滤白名单且公网/官方中继默认不发送原始 `os.hostname()`。
- **凭据卫生与独立存储**：`lanSecret` 与 `upstreams[].secret` 拆分至 `data/nodes/secrets.json`（`0o600`），与 `identity.json` 均强制校验父目录 `0o700`/属主 UID/禁软链（`lstat` + `O_NOFOLLOW`）与 `O_EXCL` 原子替换；局域网二维码 URL 移除 `&hs=<lanSecret>`；`hub.status` 与普通 `harbor hub status` 脱敏隐藏 `lanSecret` 与可用邀请凭据；`harbor hub add` 支持 `--secret-stdin` 与 `HARBOR_HUB_SECRET`；`state.db`（及 `-wal`/`-shm`）强制 `0o600`；`workbench.ts` 使用 `timingSafeEqual` 并支持单设备吊销本地浏览器会话；`scripts/compact-tasks.mjs` 通过探测 Unix Socket 存活判定 daemon 状态。
- **浏览器 WebCrypto 不可导出私钥**：安全上下文下使用 `extractable: false` Ed25519 `CryptoKey` 持久化至 IndexedDB，同源检测旧 `localStorage` 时经 PKCS#8 导入迁移并立即删除明文种子；缺少原生 Ed25519 时由不可导出的 AES-GCM 密钥保护兼容签名种子（[存储边界](compatibility-and-migration.md)），无法持久化则停止配对；非安全 `http://` 局域网显式标记 `insecure-lan` 并在 UI 提示。
