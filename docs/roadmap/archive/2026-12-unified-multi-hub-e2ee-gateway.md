# 独立 `hub/` 前端网关层、多 Hub 并发择优路由与局域网/公网统一端到端加密（E2EE）接入方案

- **状态**：`Done / Archived`（代码已在 `main` 工作区完整落地并通过全量 8 层架构与 169 个测试套件门禁；现行权威规范见 [ADR-0019](../../adr/ADR-0019-unified-multi-hub-e2ee-gateway.md)、[节点与多 Hub 协议](../../protocol/nodes.md)、[线协议](../../protocol/wire-protocol.md)、[模块边界](../../architecture/module-boundaries.md)与[设置中心](../../design/features/settings.md)）
- **日期**：`2026-12-20`
- **关联需求**：[backlog.md](../backlog.md) 中的 `P-014` 与 `T-004`
- **架构决策**：[ADR-0019](../../adr/ADR-0019-unified-multi-hub-e2ee-gateway.md)

---

## 1. 目标与核心减法

### 1.1 统一拓扑与机制合并
将原本割裂的「本机回环」、「局域网手机自签 HTTPS 网关（`ADR-0009`）」、「局域网电脑裸 TCP TLS + mDNS 直连」与新增的「跨公网云服务器远程连接」**彻底合并收敛为全系统唯一的 `Hub` 中心接入拓扑**：

```text
[浏览器工作台 Frontend]  ───►  [ Hub 前端网页与盲交换网关 ]  ◄───  [各台电脑守护进程 Server]
 (本机 / 局域网手机 / 5G 异地网页)     (零数据库 · 零私钥 · 密文盲转)        (支持并发连接 0..N 台外部 Hub)
```

1. **单机离线兜底**：`server` 启动时默认在 `127.0.0.1:4310` 内嵌运行 `@harbor/hub`，离线/断外网时本机 100% 零延迟可用；
2. **纯局域网共享（免装根证书）**：开启「允许局域网设备连入本机」即让本机内嵌 `Hub` 监听局域网端口，同网段手机浏览器与其他电脑守护进程直接连入；依靠应用层端到端加密（E2EE）+ 6 位 SAS 公钥验证码保证链路安全，**彻底砍掉 OpenSSL 动态签发 `Harbors.crt` 根证书与手机装 CA 证书流程**；
3. **跨公网异地连接（独立部署 `@harbor/hub`）**：在任意轻量云服务器独立运行 `@harbor/hub`（既可合体托管构建好的 `frontend/dist` 静态网页，也可将静态 `frontend/dist` 托管于 Cloudflare Pages / Vercel 而云服务器仅跑纯 WebSocket 盲转发管道），家里与公司内网电脑守护进程纯出站（Outbound-Only `ws/wss`）挂入该 Hub，手机 5G 或异地浏览器打开正规 HTTPS 网页链接即可秒连并同屏汇聚多台异地主机；
4. **多 Hub 并发接入与内网/公网自动择优切路**：单台后端可同时连接「局域网 Hub」与「公网云服务器 Hub」；多机间按长期公钥指纹 `nodeId` 全局唯一去重（绝不重复显示同一主机），自动选择实时 RTT 最低的在线 Hub 路径通信（在家自动走 `~1ms` 局域网 Hub 跑满千兆内网，带出门自动毫秒级故障切换至公网 Hub）；
5. **收编旧裸 TCP 传输层，100% 保留上层多机业务资产**：移除独立随机端口裸 TCP TLS 节点监听器、UDP mDNS 组播发现与手工选网卡拼 `harbors://pair/ip/port` 机制；上层 `@<nodeId>/<resourceId>` 寻址、跨机白名单、1 跳 Bot 委派及 `P-010` 对等漫游任务账本 HLC 同步与本机合并回滚 100% 原样保留。

---

## 2. 物理分层与独立顶层包 `hub/` 设计

### 2.1 第 8 个顶层隔离包：`hub/` (`@harbor/hub`)

```text
hub/
├── auth-gate/     # [Level 0] hubSecret HMAC-SHA256 挑战响应、防扫隐身门禁、按 IP 滑动窗口限流与 4 MiB 帧上限
├── router/        # [Level 0] 内存态节点身份验签登记、隐身可见性过滤、成对 E2EE 信封盲转发、心跳与 RTT 测量
├── web-host/      # [Level 0] 可选托管静态 frontend/dist（SPA 回退 + CSP/nosniff）与 /integrity-manifest.json
├── server/        # [Level 1] 组合 HTTP/HTTPS + WebSocket (/ws) 网关实例 createHubServer -> auth-gate, router, web-host
├── cli.ts         # [Level 2] 独立服务器启动与密钥生成入口 harbor-hub (start / keygen / status)
└── index.ts       # 唯一合法对外导出 (createHubServer 等公有接口)
```

- **静态边界铁律（`pnpm check:arch` 强制门禁）**：
  - `hub/` **仅允许静态 `import` `@harbor/contracts`**（外部仅允许轻量 `ws` 与 Node 标准库），严禁导入 `pty/`、`agent-adapters/`、`core/`、`server/`、`cli/`、`frontend/`；
  - `pty/`、`agent-adapters/`、`core/`、`cli/`、`frontend/` 严禁导入 `hub/`；仅唯一组合根 `server/` 允许导入 `@harbor/hub` 以内嵌复用本机与局域网入口。

---

## 3. 安全、密码学契约与多路径路由细节

### 3.1 同构应用层端到端加密（E2EE Envelope）
为保证在公网 `https://`、本机 `http://127.0.0.1` 及纯局域网 `http://192.168.x.x`（浏览器禁用 `crypto.subtle` 的非 HTTPS 局域网环境）下使用 **100% 同一套端到端加密代码**，在 `contracts/`（配合经审计的零子依赖同构密码学原语 `@noble/curves`、`@noble/ciphers`、`@noble/hashes`）实现统一 `E2eeSession`：

1. **长期身份与前向保密密钥协商**：
   - **主机身份**：每台 `server` 在 `$HARBOR_HOME/data/nodes/`（`0o600`）持久化 `Ed25519` 身份签名密钥对，`nodeId = sha256(publicKeyHex)`；
   - **浏览设备身份**：浏览器在本地持久化设备 `Ed25519` 身份密钥对（Web 端优先结合不可导出密钥保护，网络零明文凭据传输）；
   - **会话握手**：每次建立端到端通道（浏览器 ↔ 主机，或 主机 ↔ 主机）均生成全新临时 `X25519` 密钥对完成 ECDH 共享密钥派生（HKDF-SHA256），双方用各自 `Ed25519` 长期私钥对包含双方公钥、随机 Nonce 与目标 `nodeId` 的 `transcriptHash` 双向签名验签，实现完美前向保密（PFS）。
2. **`#pair` 零知识一次性链接 + 6 位 SAS 防中间人核验**：
   - 生成配对链接格式：`http(s)://<hub-host>/#pair=<nodeId>.<inviteId>.<oneTimeSecret>`（若前后端分离部署可附 `&hub=wss://...`；`#` 后锚点永不发往 Hub HTTP 服务器，有效期 2 分钟、单次消费即废）；
   - 握手完成后，申请端与目标主机根据 `transcriptHash` 确定性派生 **6 位数字短验证码（SAS）**；首次绑定必须由人在主机本机界面核对 6 位数字一致并点击「允许（完整工作台 / 仅本机）」后，才将浏览设备公钥指纹写入授信表（若公网或 Hub 发生中间人公钥替换，两端 6 位数字必然不同）；
   - 已配对的浏览设备或已互相授权的主机后续重连（无论经由哪台 Hub）直接凭 `Ed25519` 公钥签名双向自动验签恢复加密通道，免重复扫码；浏览设备支持随时一键撤销与 30 天闲置过期。
3. **逐帧 AEAD 认证加密与资源全密文化**：
   - 通道内所有帧使用 `ChaCha20-Poly1305`（或 `AES-256-GCM`）加密，携带严格单调递增的 64 位 `seq` 作为 Nonce 输入与防重放窗口校验；篡改、乱序或重放帧立即报错断开；
   - **消除明文旁路**：经非本机回环的 E2EE 通道访问时，对话内的本地图片预览不再请求明文 HTTP `/api/local-image?token=...`，统一通过加密通道内的受控分块读取 RPC 拉取并在浏览器端转为 `Blob URL` 渲染，确保 Hub 服务器全程 0 明文接触。
4. **前端构建哈希反向验签（防公网 Hub 服务器失守投毒）**：
   - `pnpm build:frontend` 产物生成 `integrity-manifest.json`（记录入口 HTML 引用资源与静态 chunk 的 SHA-256 哈希）；
   - 浏览器客户端建立 E2EE 通道后可向受信守护进程查询其认可的前端构建指纹摘要（并在 PWA Service Worker 更新静态脚本前校验完整性；若检测到公网 Hub 返回被篡改脚本或非法清单，立即弹出安全告警并拒绝向守护进程签发控制指令）。

### 3.2 多 Hub 并发管理与 Multipath 择优状态机
1. **Hub 连接配置**：
   - 内置 `local` Hub：`127.0.0.1:4310` 常驻；`allowLan: boolean`（默认 `false`）控制是否同时监听局域网接口作为局域网 Hub（自动生成本机局域网 `hubSecret` 供扫码/同网段主机连入）；
   - 外部 `upstreams: HubUpstreamConfig[]`：每项包含 `{ hubId, name, url, secret, enabled, visibility: 'paired_only' | 'discoverable' }`（连接公网 Hub 默认 `paired_only` 隐身，仅对已授信公钥或持有效一次性 `inviteId` 的握手响应在线；局域网 Hub 可选 `discoverable` 方便同网段自家电脑直接点击申请协同）。
2. **多路径去重与故障切换**：
   - `HubConnectionPool` 并发维护所有已启用 Hub 的 WebSocket 连接，每 `10s` 测量各 Hub 链路 RTT；
   - 对任意已发现/已配对的远端 `nodeId`，维护 `routes: Map<hubId, { rttMs, isLan, connectedAt }>`，选出唯一当前主路由 `activeRoute`（局域网可达且健康的路径优先，其次取最低 `rttMs`；为防抖动，新路径 RTT 优于当前路径至少 `15ms` 或 `30%` 才平滑切换）；
   - 当 `activeRoute` 断开或心跳超时时，若备用 Hub 路径在线则 **立即（`<100ms`）切换至备用路径** 建立/复用 E2EE 会话，上层工作台不闪断、订阅按 `afterSeq` 无缝续接、漫游任务按 `VersionVector` 幂等同步。

---

## 4. 用户路径与界面设计（「设置 → 设备与连接」两块极简收口）

将原「设备与连接」的零散区块合并为清晰的上下两块（桌面端、手机端与跨机端遵循既有安全边界：设备配对批准、Hub 增删与本机监听开关限本机认证通道管理，手机与跨机端只读查看连接拓扑与状态）：

1. **① 接入枢纽（Hub 连接）**：
   - **本机守护进程与局域网共享**：展示当前连接状态、「登录系统时自动在后台启动守护进程」开关，以及 **「允许局域网设备连入本机」** 开关（开启后直接在卡片内展开局域网网页二维码、一次性 `#pair` 复制按钮与局域网 Hub 地址，零证书配置提示）；
   - **外部 Hub 服务器列表**：提供 **`[+ 添加 Hub]`**（输入名称、`ws://` 或 `wss://` 地址、准入密钥、可见性 `仅已配对设备可见（公网推荐） / 同 Hub 可发现`）；已添加的每台 Hub 展示状态徽标、实时延迟（如 `已连接 · 1ms` / `已连接 · 36ms` / `重连中…`）、**`[生成远程网页配对码]`**（弹出基于该公网 Hub 的二维码与 `#pair` 链接）、暂停/启用与移除；
   - **待核对的接入申请（有新申请时置顶高亮）**：展示申请方设备/主机名、来源 Hub、**醒目 6 位 SAS 验证码**，以及 `[允许（完整工作台）]`、`[仅允许访问本机]`、`[拒绝]` 按钮。
2. **② 已授权主机与浏览设备**：
   - **协作计算主机**：展示已配对主机及同 Hub 可发现的候选主机（按 `nodeId` 唯一展示，附当前路由标签如 `经 本机局域网 · 1ms` / `经 云端 Hub · 36ms` / `离线`），支持申请协同、独立开关双向控制权（「对方可控制本机 / 本机可控制对方」）、独立开关「共享个人任务账本（`syncTasks`）」及查看本机合并回滚记录、暂停或移除；
   - **已授权手机与远程浏览器**：展示设备名、绑定时间、最近在线时间、「允许跨机操作其他已连主机」开关与一键 `[撤销授权]`。

---

## 5. CLI 与独立部署命令

1. **独立公网/内网 Hub 部署命令（`@harbor/hub` -> `harbor-hub`）**：
   - `harbor-hub keygen`：生成高强度随机 `hubSecret`；
   - `harbor-hub start [--host 0.0.0.0] [--port 8787] [--secret <secret>|--secret-file <path>] [--static-dir <frontend-dist>|--no-web] [--tls-cert <pem> --tls-key <pem>]`：无数据库、零 PTY 依赖一键启动公网/局域网 Hub。
2. **本机 CLI 管理扩展（`harbor`）**：
   - `harbor hub status | lan <on|off> | add <url> --secret <key> [--name ...] | remove <hubId> | invite [--hub <hubId>]`（方便无桌面 Headless Linux 开发机在终端直接连入公网 Hub 并打印远程配对链接/终端二维码！）。

---

## 6. 验证计划与完成定义 (DoD)

- [x] **架构与静态门禁**：`hub/` 作为第 8 个独立顶层包接入 `pnpm-workspace.yaml`、`tsconfig` Project References 与 `.dependency-cruiser.cjs`；`pnpm check:arch` 严格校验 `hub/` 仅依赖 `contracts/` 且零违规；前端零硬编码颜色值、零原生 `<select>`。
- [x] **密码学与安全单测/集成测试**：
  - 验证 E2EE 双向握手、AEAD 逐帧加密解密、篡改 1 比特拒绝、旧 `seq` 重放拒绝；
  - 验证中间人（恶意 Hub）尝试替换握手公钥时两端派生的 6 位 SAS 验证码不一致，未批准前零业务 RPC 可调用；
  - 验证 `hubSecret` 错误或缺失时连接被 `auth-gate` 拒绝，帧超限与高频握手限流生效；
  - 验证经远程 E2EE 通道预览本地图片走加密分块 RPC（Hub 全程看不到明文图片字节与 `daemon.token`），且前端 `integrity-manifest.json` 哈希不匹配时触发篡改告警拦截。
- [x] **多 Hub 去重、择优切路与全业务回归测试**：
  - 启动两台主机守护进程**同时连接**「局域网 Hub A」与「模拟高延迟公网 Hub B」：验证工作台仅出现 1 台对端主机（按 `nodeId` 去重）、默认自动选中低延迟 Hub A 通信；主动关闭 Hub A 后 `<100ms` 自动无感切至 Hub B，跨机会话、终端流、1 跳 Bot 委派与 `P-010` 漫游任务账本 HLC 同步持续正常；恢复 Hub A 后平滑切回低延迟路径；
  - 验证断掉所有外部 Hub 时，本机 `127.0.0.1` 回环工作台与漫游任务看板 100% 正常读写；
  - 验证浏览器端通过 `#pair` 零证书配对链接在局域网 Hub 与远程 Hub 下均可完成 6 位短码批准、刷新免重配秒连与一键撤销即刻断连。
- [x] 全量构建与测试门禁：`pnpm build`、`pnpm build:frontend`、`pnpm check:tests`、`pnpm check:arch`、`pnpm test` 100% 通过。
