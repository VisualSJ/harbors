# Harbors 云端 Hub 与本地后端独立升级审核

- **状态**：`Archived`
- **现行文档**：[兼容与迁移策略](../../security/compatibility-and-migration.md)、[线协议](../../protocol/wire-protocol.md)

审核日期 2026-12-20 · 分支 `docs/two-package-protocol-compat` · 基准提交 `f7cf8eb6`（含审核时未提交的实现与测试）

设计依据为 [ADR-0020 双发布包与永久链式协议兼容机制](../../adr/ADR-0020-two-package-protocol-compatibility.md)。本文记录该工作区的阶段性结果。审核时有未提交改动，无法用合入版本精确还原当时的行号。下文源码链接仅用于定位相关文件，历史结论不代表当前实现。

## 结论

**暂不通过双向独立升级验收。** 现有协议基线 V1 的相关测试全部通过。模拟云端先升级时，旧节点能完成既有业务；模拟节点先升级时，浏览器完成配对后，第一条业务请求超时。补入相邻转换器后同一用例通过。

目前项目只有 V1 正式协议。实验中的 V2 由隔离副本注入版本参数模拟，沿用 V1 消息结构。故障揭示了下一次升代前需要补齐的生产接入，不能据此推断当前同协议、不同产品版本必然断连。通过的模拟用例也不能证明真实字段变化后仍可互通。

## 验收目标

包 A 提供 Hub 和前端，包 B 是可独立运行的完整安装包。部署 A 或升级任意一台 B 后，其他基线内的节点应能继续使用共同支持的功能。用户可以刷新旧网页，无需为普通业务协议变化同步升级所有电脑。安全策略明确停止支持的连接应给出升级提示。

## 实验记录

| 云端 Hub / 模拟浏览器 | 本地后端 | 结果 | 能说明什么 |
| --- | --- | --- | --- |
| V1 / V1 | V1 | 通过 | 同代配对、RPC、附件与撤权用例正常 |
| V2 / V2 | V1 | 通过 | 消息结构不变时，旧节点可完成该用例 |
| V1 / V1 | V2 | 失败 | 缺少 V1 → V2 转换，产生未处理的异步异常，客户端约 3 秒后超时 |
| V1 / V1 | V2，注入相邻恒等转换器 | 通过 | 在相同输入下，补齐转换步骤消除了超时 |
| Hub 从 V1 重启到 V2 | V1 | 连接通过 | 原连接器在同一端口重新认证，协商结果为 V1。未验证在途任务或终端状态恢复 |

本机实验使用真实 WebSocket、Hub 与 Daemon，浏览器由测试客户端模拟。未部署公网服务，未使用两套独立发布产物，也未覆盖所有历史版本。

## 审核发现与处理建议

### P0-1　新后端缺少生产转换链，已复现超时

[节点装配入口](../../../server/nodes/internal/nodes.ts) 没有传入正式转换器注册表。[浏览器会话管理器](../../../server/nodes/internal/browser-e2ee.ts) 将缺省值设为空数组，直到[处理第一条 RPC](../../../server/nodes/internal/browser-e2ee.ts) 才调用升代函数。[转换链](../../../contracts/compat/internal/chain.ts) 找不到相邻步骤时抛出异常。

```text
Error: Missing adjacent compat step 1 -> 2
  runCompatUp                 contracts/compat/internal/chain.ts:88
  applyInboundCompat          server/nodes/internal/browser-e2ee.ts:209
  processDecryptedBrowserFrame server/nodes/internal/browser-e2ee.ts:314
```

建议由 contracts 统一注册各代转换器，生产入口自动装配。发布检查应验证从基线到当前代的每一步。若运行时缺少转换，须在接受业务前返回明确错误并隔离受影响通道，避免客户端等待超时。恒等转换只适用于消息语义确实相同的场景。

### P0-2　云端先升级时，尚未证明新前端能读写旧消息

[浏览器连接](../../../frontend/protocol-client/internal/hub-e2ee.ts) 已协商版本，但前端业务收发路径未发现相邻转换链调用。现有[跨代 Peer 测试](../../../tests/e2e/protocol-compat.test.ts) 手工注入转换器，不能验证真实前端或生产装配。

建议在前端请求、响应和事件边界执行转换。Hub 只处理自己的控制信封。使用一次实际字段改名验证高版本发出旧格式、接收旧数据后恢复当前模型，并验证旧端编辑不会覆盖新增字段。

### P1　其余需要补齐的部署行为

| 发现 | 影响与建议 |
| --- | --- |
| [协商版本](../../../contracts/compat/internal/negotiation.ts) 与 [RPC 版本](../../../contracts/wire/internal/rpc-schema.ts) 分别定义为 1 | 当前值一致，以后可能漏改。保留唯一常量来源，让其他入口引用它。 |
| [浏览器握手](../../../frontend/protocol-client/internal/hub-e2ee.ts) 读取了中继能力，但该处未使用 | 明确每种业务能力依赖的中继能力。仅对有依赖的功能检查中继承载条件，并验证旧 Hub 不支持时的反馈。 |
| [同源部署检查](../../../frontend/protocol-client/internal/client.ts) 在 Hub 模式返回 false | 不能用远端 Daemon 的构建号提示刷新。应单独比较网页和提供网页的 Hub，验证发布时注入构建标识、刷新后恢复且不会循环提示。 |

## 如何复核

在独立副本安装依赖、构建后端，先执行以下原有测试。审核时 5 个文件共 21 项通过，未运行全仓测试。

```sh
pnpm build:backend
pnpm exec vitest run \
  tests/e2e/protocol-compat.test.ts \
  tests/e2e/lan-access.test.ts \
  tests/unit/contracts/compat.test.ts \
  tests/unit/frontend/protocol-client/protocol-compat.test.ts \
  tests/unit/frontend/protocol-client/hub-e2ee.test.ts
```

以下为额外实验步骤，未写入仓库测试。只执行上面的命令不会触发模拟 V2 场景。

1. 在副本的 nodes.ts 中，让 createHubServer、createHubConnector、createBrowserE2eeManager 分别使用协议号 1、2、2。保留原有 V1 浏览器测试参数，不注入 compatSteps。
2. 单独运行 [lan-access.test.ts](../../../tests/e2e/lan-access.test.ts)，同时检查客户端超时和 Vitest 未处理异常。
3. 仅为浏览器会话管理器添加从 1 到 2 的测试步骤，up 和 down 原样返回输入。重新运行，确认超时消失。
4. 反向实验将三个入口分别设为 2、1、1，并将测试客户端的 Hub 认证、E2EE 初始化和 RPC hello 声明改为 2。保持消息内容不变，再运行同一测试。
5. 重连实验保留 V1 节点连接器，关闭 V1 Hub，在原端口启动 V2 Hub。等待重新认证，断言 wireVersion 仍为 1。

## 发布验收清单

- [ ] 使用实际发布产物双向测试最新版与上一版、最新版与基线版。确认混合版本节点可同时在线。
- [ ] 生产入口无需测试注入即可完成一次真实消息结构变更的双向转换，覆盖请求、响应、事件和有损写回。
- [ ] 配对和已配对设备重连后，验证项目列表、会话、终端输入输出、附件、Bot 消息、任务编辑与跨主机切换。
- [ ] Hub 滚动升级后，检查连接恢复、任务未重复派发、终端可继续使用，单通道错误不影响其他节点。
- [ ] 旧网页只需刷新，远端节点构建号不同不会触发错误提示。新功能缺失时明确禁用，权限不会扩大。
- [ ] 每次新增协议代只补相邻转换和该代固定样本，CI 自动回放全部历史样本及双向转换链。

**放行条件**为两种升级顺序都能通过真实业务验证，且缺失转换或能力时用户能收到明确反馈。仅握手成功不足以判定版本兼容。

## 附录 · ADR-0020 的阶段实施对照

从决策正文移入。表中分支、路径和行号仅反映记录时的工作区。

下表以 `upstream/main`（`f7cf8eb6`）为基准记录各缺口的落地状态；本地并行分支（`6f360aab`）的相关差异保留标注供后续汇合参考。

| 缺口项 | 当时路径 / 行号 | 状态与说明 |
| :--- | :--- | :--- |
| **`contracts/compat/` 纯数据子域与链式转换引擎** | `contracts/compat/`；`contracts/index.ts`；`.dependency-cruiser.cjs` | **已落地**。含 `COMPAT_PROTOCOL_TAG`、`CompatHelloSchema`、`ProtocolCompatErrorSchema`、`negotiateProtocol`、`computePathEffectiveCapabilities`、`CompatStep` / `runCompatUp` / `runCompatDown` 及 `contracts-compat-isolated` 架构门禁。 |
| **`HelloResult` schema 与能力枚举** | `contracts/wire/internal/rpc-schema.ts`；`contracts/wire/index.ts` | **已落地**。补齐非 `.strict()` 的 `HelloResultSchema`、`SERVER_CAPABILITIES` / `NODE_CAPABILITIES` / `HUB_CAPABILITIES`。 |
| **WS / Unix 传输层协商与同包 `buildId` 检测** | `server/transport-ws/internal/ws-transport.ts`；`server/transport-unix/internal/unix-transport.ts`；`server/transport-common/internal/routing.ts`；`cli/rpc-client/internal/client.ts` | **已落地**。WS 改用 `parseCompatHello` + `negotiateProtocol`（预基线先发结构化 `ProtocolCompatError` 再以短原因 `4002` 关闭）；Unix 保留同包语义并支持可选 `buildId` 偏差提示（“本机 CLI 与 Daemon 构建不一致，请完成更新或重启”）。 |
| **Hub 控制连接全链路协商与路径帧上限** | `contracts/wire/internal/hub.ts`；`hub/auth-gate/`；`hub/router/`；`hub/server/`；`hub/web-host/`；`server/nodes/internal/hub-connector.ts` | **已落地**。`/healthz`、`hub.challenge`、`hub.welcome` 携带基线协商元数据；`hub.auth`/`hub.auth_client` 接入 `negotiateHubAdmission`（缺 `compatTag` 先发 `hub.error` 再 `4002` 短原因关闭）；Router 按连接保存协商结果并校验中继帧 `min(local, remote, relay)`，超限仅拒该帧不断开其他会话。 |
| **E2EE 握手协商与 `harbor-e2ee-v2` 防降级签名绑定** | `contracts/wire/internal/e2ee.ts`；`server/nodes/internal/browser-e2ee.ts`；`server/nodes/internal/peer-e2ee.ts`；`frontend/protocol-client/internal/hub-e2ee.ts` | **已落地**。协商 `compatTag`、`wireVersion` 与排序去重 `effectiveCapabilities` 纳入 `harbor-e2ee-v2` transcript 签名覆盖；双端独立重算校验，防恶意 Hub 篡改降级；挂载可插拔 `CompatStep` 钩子（同代零跳直通）。 |
| **`agent-reducer.ts` 缺 `default` 分支** | `frontend/state-agents/internal/agent-reducer.ts` | **已落地**。补充 `default: return current ?? base`，未知事件不再返回 `undefined` 或推进 `lastSeq`。 |
| **前端结构化错误与同源 `buildId` 检测 UI 状态** | `frontend/protocol-client/internal/client.ts`；`frontend/app-shell/internal/ShellChrome.tsx`；`frontend/design-system/internal/i18n.ts` | **已落地**。绝不凭裸 `4002` 或报错文案正则猜测版本不匹配；仅在 `sameOriginDeployment === true` 时检测 `buildIdMismatch` 并展示刷新条。 |
| **存量 `.strict()` 分类治理** | `contracts/wire/internal/hub.ts`；`contracts/wire/internal/nodes.ts`；`contracts/wire/internal/policies.ts` | **已分类收口**。见下表：安全/鉴权/指令参数保持 `.strict()`；冻结协商消息 `CompatHelloSchema` 与 `HelloParamsSchema`/`HelloResultSchema` 保持非 `.strict()` 以允许同代可选扩展。 |
| **并行分支 `6f360aab` 汇合** | `6f360aab` 的 `version-mismatch.ts`、`canonicalHubKey`、`ws-close-codes.ts`、`pairWebBaseUrl` / `HARBOR_FRONTEND_URL` | **待汇合阶段处理**。合并时须用本分支结构化 `ProtocolCompatError` 替换 `version-mismatch.ts` 的正则匹配，并将 `canonicalHubKey` 并入 `harbor-e2ee-v2` transcript（注意安全字段变更按 §3.5 处理）。 |
| **`server/nodes/` 仍直接依赖并内嵌 `@harbor/hub`** | `server/package.json:19`；`server/nodes/internal/nodes.ts:40-42,945,955` | **按 §3.1 保留**。完整包 B 保留内嵌 LAN Hub 与 `@harbor/hub` 依赖；需在发布打包阶段验收离线安装与资源加载。 |
| **前端根路径与发布/运维事项** | `frontend/public/manifest.webmanifest:4-8`；`contracts/wire/internal/workbench-assets.ts` | **待发布阶段处理**。包括子路径部署、自定义域名 `pairWebBaseUrl` / CSP、本地 HTTP `/api/*` 清单归档、以及跨历史发布产物的 CI 矩阵。 |
