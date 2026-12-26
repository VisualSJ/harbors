# ADR-0019: 采用独立 `hub/` 前端网关层、多 Hub 并发择优路由与全场景应用层端到端加密（合并局域网与公网接入）

- **状态**: Accepted（部分条款由 [ADR-0021](./ADR-0021-personal-workbench.md) 取代）
- **关联决策**: 替代 [ADR-0009](./ADR-0009-lan-access.md) 的自签 IP 根证书局域网网关机制，并将 [ADR-0001](./ADR-0001-layered-dag-isolation.md) 顶层物理隔离包扩展为 8 层。
- **日期**: 2026-12-20
- **相关文档**: [module-boundaries.md](../architecture/module-boundaries.md)、[nodes.md](../protocol/nodes.md)、[wire-protocol.md](../protocol/wire-protocol.md)、[settings.md](../design/features/settings.md)、[multi-host.md](../design/features/multi-host.md)

## 1. 背景与问题 (Context)

在引入跨公网异地连接诉求前，Harbors 内部已累积三套彼此割裂的连接机制：
1. **本机回环连接**：浏览器连 `127.0.0.1` WebSocket（`daemon.token`）；
2. **局域网手机访问（ADR-0009）**：在 `server/transport-ws` 单独绑定私有 IPv4 `:4310` HTTPS 端口，依赖宿主系统 `openssl` 动态签发 IP 根证书 `Harbors.crt`，要求用户跨设备传输证书并在 iOS/Android 深层系统设置中手动信任 CA 根证书，且电脑 DHCP IP 一旦变化证书即失效；
3. **电脑 ↔ 电脑节点互联**：在 `server/nodes` 另起一套随机端口裸 TCP TLS 1.3 监听器与 UDP mDNS 组播发现，要求添加方能直接 TCP 连入分享方 `<ip>:<port>`，无法穿透家庭/公司 NAT 与防火墙。

若为支持跨公网远程访问而继续叠加第 4 套“公网中继机制”，将导致传输代码、证书体系与设置界面严重膨胀；同时，公网服务器若持有明文或与重型本地 `server/`（含 SQLite、PTY、Agent 适配器）耦合，既难以在轻量云主机独立部署，也会带来公网劫持与服务器失守越权风险。

## 2. 备选方案 (Options Considered)

- **方案 A：保留现有局域网自签 HTTPS 与裸 TCP 节点直连，额外在 `server/` 内叠加第四套公网中继客户端/服务端**
  - 优点：存量局域网与裸 TCP 代码改动最小。
  - 缺点：4 套连接机制并存、3 套证书/凭据体系割裂；云服务器部署被迫携带 `better-sqlite3`、`pty` 等本地重依赖；手机局域网仍受困于繁琐的 `Harbors.crt` 根证书安装。
- **方案 B：把云服务器当作普通 Harbors 中心节点，允许会话与控制命令跨节点多跳转发**
  - 优点：无需单独网关包。
  - 缺点：云服务器必须解密所有流量并持有内网全部电脑控制权，一旦公网服务器失守则所有内网机器 Shell 权限沦陷，违背零信任原则。
- **方案 C（最终选择）：新增独立顶层零业务包 `hub/`（`@harbor/hub`），全场景统一为「`浏览器 ──► Hub ◄── 各台电脑后端`」单向汇聚拓扑 + 多 Hub 并发择优路由 + 应用层端到端加密（E2EE）**
  - 优点：
    1. **物理隔离与轻量部署**：`hub/` 仅依赖 `contracts/`（零 SQLite、零 PTY、零 Agent 适配器），既可一行命令独立部署在公网轻量云服务器托管静态 `frontend/dist` 与盲转密文，也可被本地 `server/` 直接内嵌复用为本机回环（`127.0.0.1`）与局域网免证书 Hub（也可以把纯静态 `frontend/dist` 托管在外部 CDN/Pages，云服务器仅运行纯 WebSocket 盲转发 `hub`）；
    2. **机制大减法**：一套 WebSocket + 应用层 E2EE 协议同时取代“OpenSSL 自签 `Harbors.crt` 局域网手机网关”与“独立裸 TCP TLS 节点监听 + UDP mDNS 组播”，手机无论在纯局域网还是 5G 公网均免装任何自签根证书；
    3. **多 Hub 并发接入与内网/公网无感漫游**：一台后端可同时连接本机内置 Hub、局域网主 Hub 与公网云服务器 Hub；多机之间按长期公钥指纹 `nodeId` 全局唯一去重，自动择优走最低 RTT 路径（在家自动走 `~1ms` 局域网 Hub 跑满千兆带宽，出门自动无缝切公网 Hub）。

## 3. 决策结论 (Decision)

采用 **方案 C**，核心架构约束如下：

1. **第 8 个顶层物理隔离包 `hub/`（`@harbor/hub`）**：
   - `hub/` 仅允许静态依赖 `contracts/`，由 `pnpm check:arch` 强制阻断其引用 `pty/`、`agent-adapters/`、`core/`、`server/`、`cli/`、`frontend/`；仅组合根 `server/` 允许静态引用 `hub/` 以内嵌提供本机及局域网入口。
   - `hub/` 不包含数据库、不存储会话或代码明文、不具备任何命令执行能力，仅负责：① **默认单服务托管内置 `frontend/dist` 与 WebSocket E2EE 盲转发**（扫码零 404，HTTPS 保护传输，业务数据全程 E2EE；**信任边界说明**：浏览器访问由某个 Hub 托管的网页即意味着信任该 Hub 的首次静态资源分发；本机/局域网直连为零第三方）。同时保留 `--no-web` / `HARBOR_HUB_NO_WEB=1`（优先级始终高于 `--web` / `HARBOR_HUB_WEB=1` / `--static-dir`）切为纯 WebSocket 盲转发模式（非 `/healthz` HTTP 请求返回 `404`），作为未来独立签名客户端 / 双服务拆分演进路径；拆分部署时可通过 `scripts/serve-standalone-frontend.mjs`（动态精确 `connect-src 'self' wss://<relay>`）或静态 HTTPS 托管（`scripts/standalone-static-headers.template`，`connect-src 'self' wss:;` + 前端白名单拦截器）独立部署前端；② 显式区分**私有准入模式（`--secret`，校验 `hubSecret` HMAC-SHA256 挑战）**与**多租户公共中继模式（`--public`，免共享 `hubSecret`，强制校验 `Ed25519` 随机挑战签名 `nodeId === sha256(publicKey)` 防冒充、服务端强制全隐身 `paired_only` 防节点枚举，并执行单 IP 连接数、单 `nodeId` 通道数与滑动窗口速率配额限流）**，在已连接节点/浏览器通道之间按路由信封盲转发密文帧。
   - **可选本地 LAN TLS（M5）**：内嵌 LAN Hub 保持托管前端零回归，同时支持通过 `lanTlsCertPath` / `lanTlsKeyPath`（或 `HARBOR_LAN_TLS_CERT` / `HARBOR_LAN_TLS_KEY`）配置本地 TLS；加载前强制校验私钥 `0o600`、属主 UID、拒软链（`lstat` + `O_NOFOLLOW`）与 `createSecureContext` 证书密钥匹配，任何异常严格 fail-closed 拒绝启动（严禁静默降级回明文 HTTP）。
2. **全场景同构应用层端到端加密（E2EE）与 `#pair` + 6 位 SAS 配对**：
   - 每台电脑守护进程持有持久身份密钥对（公钥 SHA-256 指纹即 `nodeId`）；每个浏览设备在本地持久化设备身份密钥对（Web 端私钥不可导出或受本地密钥槽保护）。
   - 配对链接统一使用 URL `#hash` 锚点携带一次性握手参数（`#pair=<nodeId>.<inviteId>.<oneTimeSecret>`，`#` 后内容绝不经 HTTP 发送至 Hub 服务器，2 分钟单次有效）；双方经临时 `X25519` 协商前向保密会话密钥并对握手转录哈希双向签名，屏幕同步展示由公钥握手派生的 **6 位数字验证码（SAS）**，经本机人工核对点击「允许」后绑定公钥。
   - 业务帧（含 JSON-RPC、`AgentEvent`、二进制 `PTY_DATA / PTY_WRITE`、分块附件以及远程会话图片分块预览）统一封装在带严格单调递增 64 位 `seq` 的 AEAD（`ChaCha20-Poly1305` / `AES-256-GCM`）密文帧中，防窃听、防篡改、防重放。
   - **安全边界说明**：Web 浏览器从远程 Hub 加载前端静态资源本质上依赖所访问的受信任 HTTPS 源站/自托管 Hub 自身可信，不在前端执行同源 `integrity-manifest.json` 自检阻断（避免跨版本滚动升级误拦截及无真实可信根的伪安全自检）。
3. **多 Hub 并发上行（含默认关闭的内置官方云端中继 `relay.itharbors.com`）、按 `nodeId` 去重与 RTT 择优切路**：
   - 守护进程始终保底开启 `127.0.0.1` 本机内置入口（离线 100% 可用），支持一键开启「允许局域网设备连入本机」、**默认关闭（Opt-in）的免部署一键「官方云端中继（`https://relay.itharbors.com` / `wss://relay.itharbors.com/ws`，`hubId = 'official'`）」**，并支持并发维护 `0..N` 条自建私有或公共外部 Hub 出站长连接（指数退避安静重连）。
   - 同一远端 `nodeId` 经多个 Hub 同时可达时，按 `nodeId` 归并为唯一主机并单活择优最低 RTT 路径通信，主路径断开自动故障切换至次优在线 Hub；设备信任与授权绑定 `nodeId` / 浏览设备公钥，跨 Hub 相遇无需重复配对，且在外部 Hub 默认处于隐身模式（仅已配对身份或有效一次性配对码可见）。
4. **淘汰旧冗余传输层，保留全部上层多机业务语义**：
   - 移除 `ADR-0009` OpenSSL 动态 IP 根证书签发流程与独立裸 TCP TLS 节点监听器 / UDP mDNS 组播；
   - 完整保留 `@<nodeId>/<resourceId>` 远端资源寻址、跨机控制白名单、1 跳 Bot 委派及 `ADR-0018` 对等漫游任务账本 HLC 增量同步与本机合并回滚日志。

## 4. 影响与代价 (Consequences)

- **正向收益**：
  - 手机与异地电脑无论在纯局域网还是 5G 跨公网，均只需打开普通网页链接/扫码核对一次 6 位短码即可零证书安装秒连，且支持多台异地主机在同一工作台侧栏混排与后台跨城协同；
  - 公网 `hub/` 极度轻量且满足零信任端到端加密，即使公网云服务器失守也无法解密流量或越权控制内网主机；
  - 网络连接层与「设置 → 设备与连接」心智大幅收敛简化。
- **已知代价与风险**：
  - 需在协议层提供跨 Node.js 与浏览器（含纯局域网 `http://192.168.x.x` 非 HTTPS 上下文）一致工作的轻量同构 AEAD / X25519 / Ed25519 加密封装。
- **缓解措施 / 门禁**：
  - 选用零外部子依赖、经广泛密码学审计的轻量同构实现并在 `tests/` 中覆盖篡改拒绝、重放拒绝、SAS 中间人公钥替换检测、多 Hub 同 `nodeId` 去重与断线毫秒级切路 E2E 测试；通过 `pnpm check:arch` 锁死 `hub/` 的零业务依赖边界。
