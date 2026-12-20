# Harbors 安全兼容与平滑迁移策略（Compatibility & Migration）

> 状态：M2.3 已落地存量设备 11 项能力持久化迁移、`devices.db` `0o600` 权限收敛、90 天绝对上限及仅限存量有效设备的一次性 7 天宽限期（宽限期内自动收紧 6 项扩展权限）。本文同时定义跨机标识统一、密钥拆分恢复及浏览器密钥迁移边界。

---

## 1. 存量设备收敛、90 天绝对上限与一次性 7 天宽限期

### 1.1 当前基线与安全问题

- 当前 `server/auth/internal/devices.ts` 采用滑动续期（`lifetimeMs = 30d`，活跃设备每 24h 刷新 `expiresAtMs = now + 30d`），缺少绝对生命周期上限（`maxExpiresAtMs`），且老记录仅含 `multiHost` 布尔位、未包含细粒度 11 项能力矩阵。

### 1.2 90 天绝对上限（Absolute Lifetime Cap）

- 所有新配对设备在批准时刻 `approvedAtMs` 即冻结绝对上限：
  - 滑动空闲有效期：仍为 30 天（活跃续期不可突破绝对上限）；
  - **绝对最大有效期**：`absoluteExpiresAtMs = approvedAtMs + 90 天`；
  - 实际生效过期时间：`effectiveExpiresAtMs = min(slidingExpiresAtMs, absoluteExpiresAtMs)`。
- 到达 90 天绝对上限后，设备不得再静默滑动续期，必须重新通过本机确认（SAS / 新邀请）完成重新配对，从而周期性轮换长期信任边界。

### 1.3 仅限存量有效设备的一次性 7 天宽限期

升级至强制 90 天绝对上限的版本时，可能存在大量 `approvedAtMs` 已超过 90 天但当前仍未过期的存量活跃设备（`expiresAtMs > now`）。为避免升级瞬间造成大规模“一夜断连”，同时防止无限延期，采用以下严格规则：

1. **适用对象**：**仅限**升级迁移时刻在 `devices.db` 中**仍处于有效状态**（`expiresAtMs > migrationNow` 且未被撤销）的存量设备。已过期或已撤销设备不享有宽限期。
2. **宽限计算**：
   - 若存量设备的 `approvedAtMs + 90d > migrationNow`：直接设置 `absoluteExpiresAtMs = approvedAtMs + 90d`（无需宽限）。
   - 若存量设备的 `approvedAtMs + 90d <= migrationNow`：赋予**一次性 7 天宽限期**，设置 `absoluteExpiresAtMs = migrationNow + 7 天`，并记录持久化标记（如 `graceGrantedAtMs`）。
3. **一次性与不可重置不变量**：宽限期在全生命周期内至多授予一次，重启 Daemon 或后续迁移绝不可重复延长；工作台 UI 在宽限期内展示清晰倒计时与重新配对引导，7 天到期后强制断开（`4001 UNAUTHORIZED`）并要求重新配对。
4. **存量能力收敛**：存量有效设备在迁移时默认按既有行为做最小必要映射（保留 `multiHost` 既有位，关闭新增高危默认关闭项如 `adminSettings`、`bypass`），并在设备管理页提示用户审阅与收紧权限。

---

## 2. Peer v2 / v3 兼容策略（严禁版本差异扩权）

> 状态：**M2.5 已落地**。节点互联协议已升级为 `pairingVersion: 3`，交换 `{ name, pairingVersion: 3, grant: 'none' | 'read' | 'write', workbench, taskRead, taskWrite, taskExecute, syncTasks, delegatedCapCeiling }`，同时向后兼容接收 `pairingVersion: 2`。

混合集群严格遵循以下兼容铁律：

1. **版本降级兼容（双向互通）**：
   - v3 节点与 v2 节点仍共用既有 E2EE 握手（X25519 + Ed25519 抄本签名），在加密通道内的 `hello` / `changed` 帧中通过 `pairingVersion` 与可选扩展能力字段协商。
   - v3 节点向 v2 节点发送的 `hello` / `changed` 保留 `workbench` 与 `syncTasks` 兼容字段，确保未升级节点可正常解析。
2. **严禁利用版本差异扩权（No Version-Downgrade Privilege Escalation）**：
   - **目标主机为 v3、对端声称为 v2 时**：v3 目标主机绝不可因为对端不携带细粒度能力声明或未携带 `viaPhone` 细分上下文，就将其当作高权限可信通道放行。相反，对 v2 对端进入的所有请求必须严格钳制在**v2 最小安全子集**内（禁止 `adminSettings`、禁止 `bypass`、禁止未经本地显式策略放行的 `approvalHighRisk` 与 `terminalControl`）。
   - **能力交集单调性**：对于任意操作 $op$，v2 兼容路径允许的权限集合必须始终是 v3 显式最小授权集合的子集：$P_{\text{v2-compat}} \subseteq P_{\text{v3-explicit}}$，任何客户端或中间节点不得通过伪造 `pairingVersion: 2` 绕过 v3 权限策略或四层交集裁决。
3. **废弃路径**：v2 兼容窗口期内记录对端版本诊断信息，提醒用户升级旧节点；待全网完成升级后再通过独立变更窗口关闭 v2 兼容。

---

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

- `~/.harbor/data/nodes/state.json`（`0o600`）：仅保存非密态配置与拓扑元数据（可安全导出诊断摘要、不含任何明文 Hub Secret）。
- `~/.harbor/data/nodes/secrets.json`（`0o600`）：独立保存 `lanSecret` 及以 `hubId` / `canonicalHubKey` 索引的 `upstreams` 准入密钥，严格禁止写入诊断快照、日志或错误回报。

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

### 5.1 同源无感迁移（Same-Origin WebCrypto Upgrade）

- 在同一浏览器 Origin（例如同一 LAN Hub 地址或同一独立托管前端域名）下，设备身份从旧本地存储格式升级到 **IndexedDB + 不可导出 `CryptoKey`（`extractable: false`）** 时：
  1. 若旧存储仍存在有效 Ed25519 私钥，同源首次加载时可导入为 WebCrypto 密钥或沿用既有公钥完成当前会话，并在后台发起一次由旧密钥签名的**同源密钥轮换/平滑迁移**，完成后立即清除旧明文私钥存储；
  2. 若运行环境不支持非对称 Ed25519 WebCrypto（旧版浏览器），记录降级诊断并维持受限兼容或提示升级，绝不静默跳过签名校验；
  3. 同源多标签页共享同一 IndexedDB 密钥句柄，避免标签页之间互相覆盖身份。

### 5.2 跨域重授权边界（Cross-Origin Isolation）

- 浏览器同源策略（SOP）决定 `localStorage` 与 `IndexedDB` 严格按 `scheme + host + port` 隔离。以下场景**必须**触发显式重新配对授权，**严禁**通过 URL Query/Hash、跨站 `postMessage` 广播或 Cookie 跨 Origin 搬运私钥或设备令牌：
  1. 从局域网内嵌 LAN Hub Origin（如 `https://192.168.1.10:4310`）切换到公网独立前端 Origin（如 `https://app.itharbors.com`）；
  2. 本机工作台端口/主机变更导致 Origin 改变；
  3. 独立前端更换托管域名或用户主动清除站点数据。
- **原则**：每个 Origin 对应一个独立的浏览器设备身份（独立 `deviceId` / 公钥指纹），可独立授予权限、独立撤销，互不连带泄露。
