# Harbors 威胁模型与安全边界（Threat Model）

> 状态：M0 安全基线冻结。本文定义 Harbors 的核心安全原则、三种部署模式的信任边界、受管 Agent OS 级隔离边界、默认零外连与主动联网边界，以及安全审计失败分流规则。与现状实现存在阶段差异的条目均标注当前状态与目标里程碑。

---

## 1. 八大安全领域设计原则

Harbors 安全架构按 8 个正交领域组织，并服从仓库 8 层单向 DAG 物理边界（`.dependency-cruiser.cjs`）：

| 编号 | 安全领域 | 核心设计原则 |
| :--- | :--- | :--- |
| **D1** | **默认零外连与最小暴露面** | 后台守护进程默认仅监听回环地址与私有 Unix Socket（`0o700`/`0o600`），默认不建立任何外部网络出站连接；远程与多 Hub 入口均为显式 Opt-in。 |
| **D2** | **强身份与端到端加密（E2EE）** | 每台主机与客户端均持有持久 Ed25519 身份密钥；所有跨设备与跨节点会话均通过 X25519 + HKDF-SHA256 + AES-256-GCM 端到端加密并绑定握手抄本（transcript）签名，中继节点不可解密业务明文。 |
| **D3** | **显式声明式授权（Default-Deny）** | 所有 RPC、复合入口与非 RPC 通道均遵循默认拒绝原则；每个方法必须在统一策略表中显式声明权限与边界，禁止隐式放行或凭版本差异扩权。 |
| **D4** | **最小权限与多维交集裁决** | 远程设备能力细分为 11 项原子能力 + `syncTasks` + `bypass` 显式策略；跨主机代理请求必须受来源主机、目标主机与设备策略的四层交集约束，且受限于绝对生命周期上限。 |
| **D5** | **工作现场与进程隔离边界** | 明确区分代码工作树隔离（Git Worktree）与操作系统权限隔离；受管 Agent 仅继承当前 OS UID，不伪称容器沙箱；进程控制面与凭据存储严格避免暴露到不受信任环境。 |
| **D6** | **凭据最小留存与分层存储** | `daemon.token` 绝不进入浏览器、启动链接或日志；敏感密钥（节点身份私钥、Hub 准入密钥）与普通运行状态解耦存储并强制 `0o600` 权限；浏览器侧优先使用不可导出 WebCrypto 密钥材料。 |
| **D7** | **可审计、防篡改与失败安全分流** | 所有关键授权变更、配对决策、撤销、高危审批与策略拒绝均产生结构化安全审计记录；审计写入失败时按「增权拒绝、撤销降权立即内存生效」严格分流。 |
| **D8** | **防漏跑自动化验证门禁** | 安全承诺与自动化测试及 CI 门禁建立 1:1 可追溯映射；门禁强制校验必跑套件完整性、非零执行用例数及零跳过（`skipped = 0`、`todo = 0`），防止静默漏跑。 |

---

## 2. 三种部署模式信任边界

### 模式 A：本机工作台（Local Workbench，默认）

- **拓扑**：`CLI / 本机浏览器 (127.0.0.1:4310)` ↔ `CLI 反向代理` ↔ `本机 Daemon (daemon.sock / 127.0.0.1:<wsPort>)`。
- **信任边界**：
  - 本机 Daemon 仅在用户私有目录 `~/.harbor/run/`（`0o700`）发布 `daemon.sock`、`process-host.sock`、`hook.sock` 与 `daemon.token`（`0o600`）。
  - `harbor start` 通过单次有效（60 秒 TTL）随机路径或系统 6 位数字确认弹窗向同源浏览器签发基于 HMAC-SHA256 派生的浏览器续期密钥；`daemon.token` 仅停留在 CLI 与 Daemon 之间，绝不下发至浏览器。
  - 仅接受严格匹配的 `Host` 与同源 `Origin`；图片、附件与插件请求均受工作台授权保护。
- **不在信任边界内**：同机其他浏览器标签页中的恶意网站（靠 Host/Origin + 同源隔离阻断）；同机其他 OS 用户（靠 `0o700`/`0o600` 文件系统属主校验阻断）。

### 模式 B：局域网内嵌 LAN Hub（Embedded LAN Hub，显式开启）

- **拓扑**：`局域网移动/桌面浏览器` ↔ `Daemon 内嵌 HTTPS/WSS LAN Hub` ↔ `本机 Daemon (BrowserE2eeManager)`。
- **信任边界**：
  - 默认关闭（`allowLan = false`）；开启后由 Daemon 在指定私网接口显式传入 `staticDir` 提供静态前端与 Hub 盲交换服务（零回归）。
  - **可选本地 TLS（M5）**：支持 `lanTlsCertPath` / `lanTlsKeyPath`（或 `HARBOR_LAN_TLS_CERT` / `HARBOR_LAN_TLS_KEY`）。加载前强制校验属主 UID、拒绝软链（`lstat` + `O_NOFOLLOW`）、私钥权限严格 `0o600` 与 `createSecureContext` PEM 校验；显式配置 TLS 但文件缺失、无效或权限不安全时严格 **fail-closed 启动失败**，严禁静默降级回明文 HTTP。自连通道通过 pinned `tlsCa` 验证证书，绝不禁用 TLS 校验。
  - 配对必须经由短期邀请（`INVITE_TTL_MS = 120_000`）与 6 位 SAS 校验码确认，授权绑定设备 Ed25519 公钥（零明文密码/Cookie 凭据）。
  - 传输层与 E2EE 层解耦：即使局域网存在中间人嗅探或伪造证书，未通过 SAS 公钥指纹绑定的通道无法完成会话密钥派生。
  - 关闭 LAN 入口时以 `WS_CLOSE_CODES.LAN_STOPPED`（`4004`）立即断开已连接远程会话，撤销设备时以 `WS_CLOSE_CODES.REVOKED`（`4003`）立即断开。

### 模式 C：公网单服务托管 Hub（默认）与可选 `--no-web` 纯转发拆分演进（Standalone Web + Blind Relay）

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
  - **主机侧自主裁决**：设备身份验证、11 项原子能力授权、跨主机 `multiHost` 转发与高危审批均由目标主机 Daemon 本地最终裁决。

---

## 3. 受管 Agent 同 OS UID 隔离边界

Harbors 通过 `pty/`（`process-host`）与 `agent-adapters/` 托管 Claude Code、Codex、Antigravity、ACP 及通用终端进程。其 OS 隔离边界必须如实界定：

1. **进程权限事实**：受管 Agent 与终端子进程均运行在**与 Daemon 相同的当前操作系统用户（OS UID）**下，继承当前用户的环境变量、文件系统读写权限与本机工具链权限。
2. **Git Worktree 边界**：Git Worktree 仅提供**代码分支与工作目录层面的工作空间隔离**，**不构成** Linux Namespace/cgroups 容器、macOS Sandbox 或虚拟机级安全沙箱。
3. **凭据与运行面防护**：
   - Daemon 与 CLI 在向子进程派生环境时不主动注入 `daemon.token` 或节点私钥；但处于同一 OS UID 下的恶意进程理论上仍受宿主 OS 权限模型支配，因此高敏/不可信代码库执行必须由用户结合容器、VM、低权账号或独立远程主机隔离。
   - **协议层身份绑定（M2.6）**：全部 4 条受管会话创建/恢复路径（结构化 Agent、休眠唤醒重签、外部会话导入、PTY Agent）由纯内存 `ManagedTokenRegistry` 签发高熵会话级令牌 `HARBOR_MANAGED_TOKEN`（`hmt_<base64url>`，≥32B 熵，仅存 SHA-256 哈希，Daemon 重启即全量失效），服务端权威绑定 `managedAgent` / `managedSessionId` / `botId` / `workerOwner` / `delegatedBy` 并忽略客户端伪造 HELLO 字段；受管 CLI 环境严禁回退读取 `daemon.token`。该令牌承担**协议层身份绑定**职责，**不构成**同 OS UID 进程间文件系统隔离（后者仍需后续 OS 沙箱 / 容器 / VM 配合）。
   - `resource.read` 等读取接口对凭证文件名模式（如 `credentials`/`secrets`/`private-key`/`auth.json`/`id_rsa`）执行默认拦截，防止通过工作台只读预览意外外泄敏感文件。
4. **审批与安全档位**：结构化 Agent 的工具调用受 `safetyMode`（`plan` / `default` / `accept-edits` / `auto` / `bypass`）及显式人工审批（`agent.approve`）约束；`bypass` 属于显式高危授权，详见 [权限矩阵](./permission-matrix.md)。

---

## 4. 默认零外连与用户主动联网服务边界

| 类别 | 默认行为 | 允许联网的前提条件 | 说明 |
| :--- | :--- | :--- | :--- |
| **Harbors 核心守护进程** | **严格零外连** | 仅用户显式启用后开放 | 启动时 `allowOfficial = false`、`allowLan = false`、`upstreams = []`；不静默连接官方 Relay（`relay.itharbors.com`）、不静默上报遥测、不自动下载远程插件或更新包。 |
| **远端 Hub / 多机互联** | 关闭 | 用户主动执行 `hub.manage` / `node.manage` 开启官方 Relay、自托管 Hub 或 LAN 入口 | 连接目标严格限定为用户显式配置的 Hub URL 或已配对局域网节点。 |
| **用户主动使用的 Agent / 模型 API** | 随用户发起的 Agent 会话 | 用户主动启动 Claude Code / Codex / Antigravity / ACP 或主动调用 `agent.quota` | 第三方 CLI 进程自身访问其配置的 LLM API 端点属于**用户主动触发的业务联网**，不由 Harbors 后台在无操作时静默发起。 |
| **前端静态资源** | 零第三方 CDN 外链 | 仅连接当前工作台同源或用户显式配对的 Hub WSS | 生产构建内联打包字体与脚本，不加载外部统计脚本或第三方 CDN 资源（M1 将通过 `pnpm test:zero-egress` 实施三层自动化验证）。 |

---

## 5. 审计写入失败分流规则（Fail-Closed vs Fail-Safe Revocation）

安全审计日志（M2.2 已落地基础设施、统一脱敏与失败分流契约；见 [`tests/security/audit-logging.test.ts`](../../tests/security/audit-logging.test.ts)，M2.2 计划 `SEC-01` / 验证矩阵 `SEC-10`）写入 `$HARBOR_HOME/data/logs/security-audit.jsonl`（父目录 `0o700`、文件 `0o600`、拒软链 + `O_NOFOLLOW`、10MB×5 备份及 90 天清理、串行锁写入），并在写入前执行统一深度脱敏与控制字符/ANSI 转义。当底层持久化存储（如磁盘满 `ENOSPC`、无权限 `EACCES`、只读文件系统）导致审计写入失败时，禁止采用「一刀切忽略」或「一刀切阻断」，必须严格按操作语义分流：

1. **增权 / 放行类操作 → Fail-Closed（必须拒绝）**：
   - 适用范围：批准新设备/新节点配对、授予或扩大设备能力（含 `multiHost`、`approvalHighRisk`、`terminalControl`、`adminSettings`、`bypass`）、开启 LAN/官方中继/新增或扩权 Hub、创建 `TaskExecutionGrant`、批准高危工具执行（`agent.approve` allow）及切换 `bypass`。
   - 规则：**审计记录持久化成功前不得生效**；若审计写入失败，直接返回错误且不产生任何业务副作用，绝不允许产生「无审计记录的权限扩张」。
2. **撤销 / 降权 / 止损类操作 → 立即内存生效（Fail-Safe Revocation）**：
   - 适用范围：撤销设备（`revokeDevice` / `lan.revoke`）、暂停或移除协作主机、收紧设备能力、关闭 LAN/官方/Hub 入口、拒绝配对或拒绝高危审批、强制终止会话/终端。
   - 规则：**内存态权限撤销与活动连接断开（`4003 REVOKED` / `4004 LAN_STOPPED`）必须立即执行，并写入内存 revocation guard（阻断旧授权重新接入），绝不因审计磁盘写入失败而被阻塞或回滚**；同时标记 `securityPersistenceDegraded = true`，返回 `{ ok: true, auditDegraded: true, warning }` 并输出脱敏后的本地 stderr 告警。
3. **信息性事件 → 告警不崩溃**：
   - 适用范围：普通认证成败（Unix/WS hello）、`/api/local-image` 拒绝、普通设置变更与只读事件。
   - 规则：写入失败时标记 `securityPersistenceDegraded = true` 与 `auditDegraded = true` 并输出脱敏告警，不阻塞或崩溃守护进程。

---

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
- 异步受限请求（如 `agent.approve` 与 `node-workbench`）在提交副作用前二次复核调用方实时有效权限（`SEC-02`）；撤销单设备 A 仅移除 A 的审批资格，原会话 pending approval 队列保持完好供其他已授权设备与本机管理员审批（`SEC-11`）。
- 前端移除断连 1500ms 假绿逻辑，统一以 `canMutateHost = conn.state === 'connected' && (!isRemote || peer.linkState === 'connected')` 执行 fail-closed 写控门禁并即时清空终端 `writable`，同时保留输入草稿、选中会话、滚动位置与本机可编辑性。

---

## 8. M4 配对安全、Hub 防滥用、独立密钥存储与浏览器密钥加固

- **邀请票据类型隔离与双向 SAS**：`InviteTicket` 强制区分 `kind: 'device' | 'node'`；浏览器二维码仅签发 `'device'`，节点握手端点严格拒绝 `'device'` 票据并取消 `#pair` 跳过 SAS 自动配对；同一邀请并发申请原子消费仅允许成功一次；`approve()` 回调内二次校验 `now() <= expiresAtMs`。
- **E2EE v2 Transcript 与无明文 SAS 传输**：`computeE2eeTranscriptHash` 升级为 v2 并绑定 `initiatorKind`、`channelId`、`inviteId`、`canonicalHubKey`；`e2ee.state` 不再经 Hub 明文传递 6 位 SAS 校验码（双方均从已验证 transcript 独立派生）；发起端通过 `node.status.outgoingPairings` 展示 6 位 SAS 供双向核验；拒绝未确认的新外部 Hub（`confirmNewHub`）及公网明文 `ws://`。
- **Hub 防滥用与元数据最小化**：公共模式对未知/无有效授权客户端（含携带过期/未知 `inviteId` 探测）统一返回 `4001 Unauthorized` 消除在线预言机；`remoteIp()` 默认仅信 socket `remoteAddress`，`--trust-proxy` 下解析 `X-Forwarded-For` 右侧可信跳；`/ws` 升级校验浏览器 `Origin`（允许无 `Origin` 原生客户端）；`channelToClientConn` 按 `(nodeId, clientId, channelId)` 隔离防碰撞，`unregister()` 清理 `authorizedNodePairChannels`；握手缓存设容量上限与 TTL；私有 Hub 密钥最小长度提升至 24 字符；`buildAllowedClients()` 按 `canonicalHubKey` 过滤白名单且公网/官方中继默认不发送原始 `os.hostname()`。
- **凭据卫生与独立存储**：`lanSecret` 与 `upstreams[].secret` 拆分至 `data/nodes/secrets.json`（`0o600`），与 `identity.json` 均强制校验父目录 `0o700`/属主 UID/禁软链（`lstat` + `O_NOFOLLOW`）与 `O_EXCL` 原子替换；局域网二维码 URL 移除 `&hs=<lanSecret>`；`hub.status` 与普通 `harbor hub status` 脱敏隐藏 `lanSecret` 与可用邀请凭据；`harbor hub add` 支持 `--secret-stdin` 与 `HARBOR_HUB_SECRET`；`state.db`（及 `-wal`/`-shm`）强制 `0o600`；`workbench.ts` 使用 `timingSafeEqual` 并支持单设备吊销本地浏览器会话；`scripts/compact-tasks.mjs` 通过探测 Unix Socket 存活判定 daemon 状态。
- **浏览器 WebCrypto 不可导出私钥**：安全上下文下使用 `extractable: false` Ed25519 `CryptoKey` 持久化至 IndexedDB，同源检测旧 `localStorage` 时经 PKCS#8 导入迁移并立即删除明文种子；非安全 `http://` 局域网显式标记 `insecure-lan` 并在 UI 提示。
