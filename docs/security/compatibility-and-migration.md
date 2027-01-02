# Harbors 安全兼容与平滑迁移策略（Compatibility & Migration）

> 目标是保留有效身份、用户数据与已设置的信任边界。升级不能默默扩大旧设备的访问范围。

---

## 1. 设备信任迁移

- 保留主机和设备身份、配对来源、最后活跃时间和撤销记录。设备库仅当前系统用户可读写。已过期或已撤销的身份不得恢复。
- 历史遗留的未确认半信任记录（`devices.db` 中 `fullTrust != 1` 或缺失有效公钥，以及 `data/nodes/state.json` 中 `fullTrust !== true` 的旧节点）在启动加载与鉴权时直接失效清理，**绝不静默提权为完整信任**，需由本人通过 6 位 SAS 重新配对确认。通过 SAS 配对批准的本人设备与本人主机统一享有完整个人工作台权限，不再维护 11 维业务能力矩阵或四层跨机求交。
- 设备有效期由本人可选设置（未设置则长期有效直至撤销）。已有到期日继续有效，升级和重启不得静默延长。到期后重新配对。

## 2. 主机与自动化

保留已确认完整信任的主机身份和暂停状态；历史上 `fullTrust !== true` 的半信任节点记录不静默提权，需重新经双向 6 位 SAS 配对建立本人主机互联。升级保留既有账本的同步设置，新增连接逐台确认。新建账本默认在可信工作台间同步，任一端关闭或缺少任务推进能力时禁止交换账本。保留任务、循环计划和会话关联，避免迁移触发重复派发。旧目标无法表达用户明确选择的启动模式时提示处理。

回滚前核对备份和撤销记录，不让已撤销的身份重新获得访问。协议代际与转换策略仍由 [ADR-0020](../adr/ADR-0020-two-package-protocol-compatibility.md) 定义。

## 3. `canonicalHubKey` 跨主机统一标识

在多主机与多 Hub 环境下，同一 Hub 在不同主机上的用户自定义 `hubId`（如 `upstream_1` vs `office-hub`）或不同 URL 写法（大小写、默认端口 `:443`、尾部 `/`）可能不一致，容易导致设备归属混淆、重复配对或撤销遗漏。

为此冻结 `canonicalHubKey` 归一化规则，用于在跨主机路由、设备绑定与撤销同步中唯一标识同一 Hub 实例：

1. **内置/官方保留键**：
   - 本机内嵌 LAN Hub：固定规范键 `lan:<hostNodeId>`（严格绑定所属主机 `nodeId`，避免不同主机的 LAN Hub 碰撞）；
   - 官方中继 Hub：按标准 URL 归一化（与自定义公网 Hub 规则一致，且可映射到固定规范源 `wss://relay.itharbors.com/ws`）。
2. **通用 WSS/WS URL 规范化算法**：
   - 协议（scheme）转小写（`ws:` / `wss:`）；
   - 主机名（hostname）转小写并去除尾部多余点号，IPv6 保持标准方括号格式；
   - 省略默认端口（`wss:` 的 `443`、`ws:` 的 `80`），保留非默认端口；
   - 规范化路径（合并重复 `/`、去除无意义尾部 `/`；空路径统一为 `/ws` 或按显式路径保留原语义且不含 query/fragment/userinfo）；
   - 输出格式：`<scheme>//<host>[:<port>]<canonicalPath>`（严禁包含任何 `secret`、token 或查询参数，确保 `canonicalHubKey` 可安全落盘与记录在日志中）。
3. **向后兼容**：既有 `hubId` 字段在 API/存储中继续保留供 UI 展示与旧版读写，`canonicalHubKey` 作为规范匹配主键逐步补齐；旧数据读取时可由 `url`（或 `hubId === 'lan'` + 本地 `nodeId`）确定性派生。

---

## 4. `secrets.json` 拆分与崩溃恢复策略

### 4.1 拆分目标

当前 `~/.harbor/data/nodes/state.json` 同时存放普通拓扑配置（`allowLan`、`allowOfficial`、`upstreams[].url/name/visibility`、协作节点公钥列表）与敏感凭据（`lanSecret`、`upstreams[].secret`）。拆分后：

- `~/.harbor/data/nodes/state.json`（`0o600`，`version: 2`）：仅保存非密态配置与拓扑元数据（可安全导出诊断摘要、不含任何明文 Hub Secret，记录 `canonicalHubKey` 与 `requiresSecret` 标记）。
- `~/.harbor/data/nodes/secrets.json`（`0o600`，`{ version: 1, lanSecret, upstreamSecrets }`）：独立保存 `lanSecret` 及以 `hubId` / `canonicalHubKey` 索引的 `upstreams` 准入密钥，严格禁止写入诊断快照、日志或错误回报；读写前强制校验父目录 `0o700`、属主 UID、禁软链（`lstat` + `O_NOFOLLOW`），并使用 `O_EXCL` 临时文件 + `fsync` + `chmod 0o600` 原子替换。

### 4.2 原子迁移与崩溃恢复策略

1. **原子写入**：每次更新均写入同目录临时文件（`0o600`）→ `fsync` → 原子 `rename` 替换目标文件，防止掉电或进程崩溃产生半截 JSON。
2. **首次升级平滑拆分**：
   - 启动加载时，若 `secrets.json` 不存在而 `state.json` 中仍含旧内联 `lanSecret` / `upstreams[].secret`：
     1. 先原子写出完整的 `secrets.json`（`0o600`）；
     2. 确认 `secrets.json` 落盘可读后，再原子重写剥离了密钥字段的 `state.json`；
     3. 若步骤 1 与步骤 2 之间发生崩溃，下次启动检测到两者同时存在时，以 `secrets.json` 优先并合并缺失项，随后完成清理——保证**幂等且零密钥丢失**。
3. **损坏与缺失恢复（Fail-Safe）**：
   - 若 `secrets.json` 缺失或 JSON 损坏，**绝不静默降级为无密钥的 `--public` 公开模式**，也绝不自动回退生成弱口令。
   - 处理方式：标记受影响的上游/LAN Hub 为需人工修复状态（返回明确 `restoreError` 并在设置中心告警），阻断携带空密钥的外部 Hub 连接；允许用户重新录入上游 Secret 或显式重置本机 `lanSecret`（重置后旧邀请立即失效）。

---

## 5. 浏览器同源 WebCrypto 无感迁移与跨域重授权边界

### 5.1 同源无感迁移（Same-Origin WebCrypto Upgrade，M4 已落地）

- 在同一浏览器 Origin（如 `https://app.itharbors.com` 等安全上下文）下，`BrowserDeviceSigner`（`storage: 'webcrypto-idb' | 'insecure-lan' | 'memory'`）在 `isSecureContext` + WebCrypto Ed25519 + IndexedDB 可用时使用 `extractable: false` 不可导出私钥存入 IndexedDB：
  1. 若检测到旧 `localStorage['harbor.hub.deviceIdentity.v1']` 明文 Ed25519 种子，同源首次加载时以 16B PKCS#8 前缀（`302e020100300506032b657004220420` + 32B seed）调用 `crypto.subtle.importKey(..., false, ['sign'])` 导入为不可导出 `CryptoKey` 并写入 IndexedDB（保持原 `deviceId` 不变），随后**立即删除**明文 `localStorage`；
  2. 在明文 `http://<lan-ip>` 非安全上下文下显式标记 `storage: 'insecure-lan'` 并在 `LanGate` 清晰提示仅建议可信私网使用；
  3. 同页共享初始化，同源跨页在 IndexedDB 读写事务内复查并仅用 `add` 首次插入，提交后读回并签名验签。读取错误、损坏、写入失败或不支持安全存储时暂停配对。仅在验证持久身份与旧种子匹配后删除该种子。`memory` 只表示缺少能力，不再签发临时身份；
  4. 仅在新建或迁移时遇到原生 Ed25519 的 NotSupportedError，使用不可导出的 AES-256-GCM CryptoKey 加密 32 字节种子，随机 96 位 IV，附加认证数据绑定版本、来源与公钥。IndexedDB 只存保护密钥、密文及公开参数。兼容签名沿用现有 Ed25519 实现，签名时种子短暂进入 JS 内存，同源恶意脚本也能调用解密，保护范围限于静态存储。已有原生密钥不降级，浏览器升级后继续复用原身份；
  5. `sessionStorage['harbor.hub.activePair.v1']` 在 `denied` / `expired` 时立即清理。

### 5.2 跨域重授权边界（Cross-Origin Isolation）

- 浏览器同源策略（SOP）决定 `localStorage` 与 `IndexedDB` 严格按 `scheme + host + port` 隔离。以下场景**必须**触发显式重新配对授权，**严禁**通过 URL Query/Hash、跨站 `postMessage` 广播或 Cookie 跨 Origin 搬运私钥或设备令牌：
  1. 从局域网内嵌 LAN Hub Origin（如 `https://192.168.1.10:8787`）切换到公网独立前端 Origin（如 `https://app.itharbors.com`）；
  2. 本机工作台端口/主机变更导致 Origin 改变；
  3. 独立前端更换托管域名或用户主动清除站点数据。
- **原则**：每个 Origin 对应一个独立的浏览器设备身份（独立 `deviceId` / 公钥指纹），须分别配对，分别撤销。保持同一网页来源、仅切换中继路径时，继续使用原设备身份。

---

## 6. M5 公网 Hub 解耦与部署模式迁移

1. **独立 `harbor-hub` 默认切换为纯转发（`--no-web`）**：
   - 未传 `--web` / `HARBOR_HUB_WEB=1` / `--static-dir <dir>` 时，`harbor-hub start` 默认 `staticDir = null`，仅开放 `/healthz`（`200`）与 `/ws` 盲转发，所有其他 HTTP 路径返回 `404`。
   - 需要兼容旧版一体化托管行为的自建部署必须显式添加 `--web`、`HARBOR_HUB_WEB=1` 或 `--static-dir <dir>`；同时传 `--no-web` 时以 `--no-web` 为最高优先级关闭静态托管。
   - 本地 `server/` 内嵌 LAN Hub 继续显式传入 `staticDir`，保持局域网开箱即用零回归。
2. **独立可信前端（`standalone-relay`）部署与 CSP 边界**：
   - 通过 `<meta name="harbor-mode" content="standalone-relay">` 或 `?mode=standalone-relay` 启用严格 Relay 白名单拦截器（未授权 Relay 建连前直接阻断并引导确认；公网明文 `ws://` 拒绝）。
   - 自托管推荐 `scripts/serve-standalone-frontend.mjs`（下发精确 `connect-src 'self' wss://<relay>`，配合受控重载更新响应头）；纯静态 CDN/Pages 使用 `scripts/standalone-static-headers.template`（`connect-src 'self' wss:;` + 前端白名单强制确认）。
3. **可选本地 LAN TLS（Fail-Closed）**：
   - 通过 `lanTlsCertPath` / `lanTlsKeyPath` 或环境变量 `HARBOR_LAN_TLS_CERT` / `HARBOR_LAN_TLS_KEY` 启用；私钥权限非 `0o600`、属主不符、软链或 PEM 无效时立即报错拒绝启动，绝不静默降级回明文 HTTP。

## 兼容性验收边界

[双包决策](../adr/ADR-0020-two-package-protocol-compatibility.md)已接受。`0a7e9d90` 的静态核查确认有独立 Hub 入口、完整工作台、[协商与模拟转换测试](../../tests/unit/contracts/compat.test.ts)及[真实连接上的兼容用例](../../tests/e2e/protocol-compat.test.ts)。这些证据覆盖部分协商、拒绝降级、缺转换与模拟升级重连场景。

签名清单冒烟、源码构建和模拟跨代测试不能证明 A/B 发布包已独立发布。正式新旧产物互通与历史版本矩阵仍需按决策验收。[旧基线审核](../roadmap/archive/2026-12-20-hub-daemon-compatibility-review.md)只说明当时结果。
