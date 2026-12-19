# 内置官方云端中继 `relay.itharbors.com` 与 `@harbor/hub --public` 公共中继模式方案

- **状态**：`Done / Archived`（代码实施、全量构建、架构门禁、主链路 100% 覆盖率及 169 个测试文件 / 719 条用例全部通过；现行权威规范见 [ADR-0019](../../adr/ADR-0019-unified-multi-hub-e2ee-gateway.md)、[节点协议](../../protocol/nodes.md)、[线协议](../../protocol/wire-protocol.md)、[设置中心](../../design/features/settings.md)与[多主机节点指南](../../guides/usage/multi-host-nodes.md)）
- **日期**：`2026-12-20`
- **关联需求**：[backlog.md](../backlog.md) 中的 `P-015`（基于 `P-014` / [ADR-0019](../../adr/ADR-0019-unified-multi-hub-e2ee-gateway.md) 增量扩展）

---

## 1. 背景与目标

`P-014` 已落地独立顶层包 `hub/`（`@harbor/hub`）、多 Hub 并发择优路由与全场景同构应用层端到端加密（E2EE），但用户若想在异地/5G 手机访问家里电脑，仍需自行购买并部署一台配置 `--secret` 准入密钥的云服务器。

由于 Harbors 的传输通道本身已是 **100% 零信任端到端加密（`Ed25519` 身份 + 临时 `X25519` 前向保密 + `ChaCha20-Poly1305` 逐帧认证加密 + 6 位 SAS 验证码）**，中继服务器在密码学上本来就无法解密任何流量。因此，我们可以在**坚守 Local-First（默认关闭、绝不擅自连外网）**的前提下：
1. 在产品内原生内置免部署、免填地址与密钥的 **官方云端中继（`relay.itharbors.com`，`hubId = 'official'`）** 一键开关；
2. 在 `@harbor/hub` 服务端提供专用于托管公共多租户节点的 **`--public` 公共中继模式**（免共享 `hubSecret`，改用 `Ed25519` 挑战签名防冒充、服务端强制全隐身防枚举、多维配额限流防滥用，以及官方发布公钥签名的跨小版本前端完整性校验）。

---

## 2. 核心设计规范

### 2.1 内置官方云端中继 `relay.itharbors.com`（同域一体 · 默认关闭 · 一键开启）

- **内置端点常量**：
  - 静态前端网页与完整性清单：`https://relay.itharbors.com`（及 `https://relay.itharbors.com/integrity-manifest.json`）
  - WebSocket E2EE 盲转入口：`wss://relay.itharbors.com/ws`
  - 固定内置路由标识：`hubId = 'official'`
- **Local-First 默认关闭（Opt-in）**：
  - `allowOfficial` 默认值为 `false`——未开启时绝不向 `relay.itharbors.com` 发起任何后台网络连接或 DNS/心跳探测（离线环境或官方节点未启动时零后台报错、零日志噪音）。
- **一键开启与扫码配对体验**：
  - 在「设置 → 设备与连接 → 1. 接入枢纽（Hub 连接）」中，位于「允许局域网设备连入本机」卡片正下方、自定义「外部 Hub 服务器」列表上方，展示免填地址与密钥的 **「官方云端中继（`relay.itharbors.com`）」** 独立卡片；
  - 点击 **`[开启远程接入]`**（调用 `hub.manage { action: 'setOfficial', enabled: true }` 或终端执行 `harbor hub official on`）后，守护进程立即建立到 `wss://relay.itharbors.com/ws` 的出站连接（断线指数退避安静重连），实时展示在线状态与 RTT（如 `已连接 · 32ms`），并支持一键生成 `https://relay.itharbors.com/#pair=<nodeId>.<inviteId>.<oneTimeSecret>` 二维码与一次性配对链接（CLI 支持 `harbor hub invite --hub official`）；关闭开关即刻断开外连；
  - 同时开启局域网共享与官方云端中继时，无缝复用既有按 `nodeId` 全局去重与最低 RTT 择优切路机制（同局域网自动走 `~1ms` 内网满速，出门 5G `<100ms` 自动切 `relay.itharbors.com`）。
- **自定义外部公共 Hub 支持**：
  - 添加/编辑自定义外部 Hub 时，`secret` 准入密钥改为**可选**（留空即按 `--public` 公共协议连接自建公共 Hub；填写密钥则走 `--secret` HMAC 准入校验）。

### 2.2 `@harbor/hub --public` 公共中继模式与防滥用护栏

- **显式启动模式互斥**：
  - `harbor-hub start` 必须显式指定 `--public` **或** `--secret <key>` / `--secret-file <path>` 二者之一（同时传入或均未传入时启动报错退出，严防私有部署漏传密钥导致意外裸奔）。
- **免共享密钥 + 强 `Ed25519` 挑战签名防抢注/防冒充**：
  - `--public` 模式下免除 `hubSecret` HMAC 校验，但 `auth-gate` 向每个连入连接下发一次性随机挑战 Nonce，**强制要求主机节点提交 `Ed25519` 公钥与挑战签名，并严格校验 `nodeId === sha256(publicKey)`**；任何第三方无法在公共中继上抢注或冒充他人已配对的 `nodeId`。
- **服务端强制全隐身（Anti-Enumeration）**：
  - `--public` 模式下，`router` **服务端强制覆写所有连入主机的可见性为 `visibility: 'paired_only'`**（忽略客户端自报的 `discoverable`），严禁枚举在线主机列表；仅已持有对端授信公钥签名的设备或持有 120 秒有效一次性 `inviteId` 的配对握手可路由至目标主机，陌生租户彼此 100% 不可见。
- **多维防滥用配额限流**：
  - `--public` 模式内置可配置默认配额（支持命令行参数覆盖）：
    1. **单 IP 并发 WebSocket 连接上限**（如默认 `32`）；
    2. **单 `nodeId` 并发关联客户端通道上限**（如默认 `16`）；
    3. **单连接滑动窗口帧率与字节吞吐上限**（除单帧 `<= 4 MiB` 外，限制每秒帧数与窗口字节速率，超限以 WebSocket 关闭码 `1008` Policy Violation 或 `1009` Message Too Big 保护性断开）。

### 2.3 跨小版本前端完整性官方签名兼容（`/integrity-manifest.json`）

- 当官方 `https://relay.itharbors.com` 滚动升级前端小版本时，云端静态产物的 `rootHash` 可能与用户家里尚未升级的 `harbor-daemon` 本地 `frontendIntegrity.rootHash` 存在合法版本差。
- **双轨完整性放行规则**：
  - `/integrity-manifest.json` 支持携带可选的发布者签名字段（`publisherPublicKey`、`signature`，对规范化清单摘要与文件哈希表做 `Ed25519` 签名；构建工具支持在提供官方发布签名私钥环境变量时自动签名，内置受信官方发布公钥常量并支持测试注入）；
  - 已配对浏览器在 `hello` 后执行反向核验时：
    1. **路径 A（完全同版本匹配）**：远端 `/integrity-manifest.json` 的 `rootHash` 与受信守护进程返回的 `frontendIntegrity.rootHash` 一致，且当前加载脚本 SHA-256 与清单一致 → **直接通过**；
    2. **路径 B（跨小版本官方签名匹配）**：`rootHash` 与本机守护进程不同，但清单携带有效 `signature`，经内置受信官方发布公钥 `Ed25519` 验签通过，且当前加载脚本自身 SHA-256 与该已签名清单严格一致 → **安全放行**；
    3. **拦截告警**：既不匹配目标守护进程 `rootHash`、又无有效受信官方发布签名（或实际脚本内容与清单 SHA-256 不一致） → **立即阻断控制连接并向用户展示前端完整性篡改安全告警**。

---

## 3. 协议契约与 CLI 增量清单

1. **`contracts/wire`（`HubStatus` & `hub.manage`）**：
   - `HubStatus` 新增：`allowOfficial: boolean`、`officialUrl: string`（`'wss://relay.itharbors.com/ws'`）、`officialWebUrl: string`（`'https://relay.itharbors.com'`）、`officialOnline: boolean`、`officialRttMs?: number`、`officialLastError?: string`、`officialInviteUrl?: string`、`officialInviteExpiresAtMs?: number`；
   - `hub.manage` 新增动作 `{ action: 'setOfficial', enabled: boolean }`；
   - `hub.manage` 的 `createInvite` 支持 `hubId?: 'local' | 'official' | string`；
   - `hub.manage` 的 `addUpstream` / `updateUpstream` 中 `secret` 改为可选（缺省或空串表示连接 `--public` 公共 Hub）。
2. **`cli/`（`harbor hub`）与 `hub/cli.ts`（`harbor-hub`）**：
   - `harbor hub official <on|off>`：一键开启/关闭官方云端中继；
   - `harbor hub invite [--hub local|official|<hubId>]`：支持直接生成官方云端中继配对链接；
   - `harbor hub add <url> [--secret <key> | --public] [--name ...]`：支持无密钥添加公共 Hub；
   - `harbor-hub start --public [--max-conns-per-ip ...] [--max-channels-per-node ...] [--max-bytes-per-sec ...]`：启动公共多租户盲中继。

---

## 4. 验证计划 (DoD)

- [x] **公共中继安全单测与 E2E**：
  - 验证 `harbor-hub start` 未传 `--public` 也未传 `--secret`（或两者同传）时明确报错拒绝启动；
  - 验证 `--public` 模式下伪造他人 `nodeId`（公钥哈希不匹配或挑战签名无效）被立即拒绝；
  - 验证 `--public` 模式下客户端即便请求 `discoverable` 也被服务端强制降为 `paired_only` 全隐身，陌生节点无法枚举彼此，仅凭 `#pair` + 6 位 SAS 批准或已授信公钥可建立 E2EE 通信；
  - 验证单 IP 连接数、单 `nodeId` 通道数与滑动窗口吞吐超限时触发 `1008`/`1009`/`429` 保护性限流断连。
- [x] **官方中继开关与跨版本签名校验测试**：
  - 验证默认 `allowOfficial === false` 时零外连请求；开启 `setOfficial(true)` / `harbor hub official on` 后自动连接并在同时开启局域网 Hub 时按 RTT 择优切路、关闭后立即断开；
  - 验证 `/integrity-manifest.json` 在“本机 `rootHash` 一致”与“`rootHash` 不同但官方发布公钥 `Ed25519` 签名有效且脚本哈希匹配”两种场景下正常放行，在“无签名/伪造签名/脚本被篡改”时精准拦截告警。
- [x] 全量门禁：`pnpm build`、`pnpm build:frontend`、`pnpm check:tests`、`pnpm check:arch`（458 modules, 1477 deps, 0 violations）、`pnpm test:main`（14 主链路文件 100% 覆盖率）与 `pnpm test`（169/169 文件、719/719 用例）全部通过。
