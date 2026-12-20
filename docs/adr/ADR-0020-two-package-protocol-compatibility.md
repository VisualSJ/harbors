# ADR-0020: 双发布包与永久链式协议兼容机制

- **状态**: Accepted
- **日期**: 2026-12-20
- **基准提交**: `upstream/main` (`f7cf8eb6`)
- **相关文档**: [ADR-0001](./ADR-0001-layered-dag-isolation.md)、[ADR-0019](./ADR-0019-unified-multi-hub-e2ee-gateway.md)、[module-boundaries.md](../architecture/module-boundaries.md)、[wire-protocol.md](../protocol/wire-protocol.md)、[nodes.md](../protocol/nodes.md)

## 1. 背景与目标

官方或自建 Hub、用户电脑上的 Harbors 以及参与协作的其他主机，通常在不同时间升级。用户应能更新云端服务，同时继续使用较早安装的节点。只安装完整版的用户也应能离线打开工作台、运行任务并使用内嵌局域网 Hub。

本决策规定两个发布包的组成和独立部署之间的通信契约。**从新基线开始，普通协议演进永久兼容所有已发布代际**。历史版本可继续使用双方共同支持的功能。本文描述目标设计，当前代码差异见第 4 节。

## 2. 备选方案

| 方案 | 取舍 |
| --- | --- |
| 所有部署同步升级 | 实现简单，但云端升级会迫使用户同时更新多台电脑。 |
| 业务代码按版本分支、每对版本单独转换 | 版本判断分散，转换关系随协议代数呈平方增长。 |
| **统一协议号、按连接协商、相邻代际双向转换（选定）** | 每升一代只增加一组相邻转换。历史转换器与样本长期保留，跨代越多，转换和验证成本越高。 |

## 3. 决策

### 3.1 两个发布包，完整版包含 Hub 包的全部能力

| 发布包 | 随包交付 | 安装后的能力 |
| --- | --- | --- |
| **A · Hub 包** | `frontend/`、`hub/` 及所需依赖 | 独立部署官方或自建 Hub，提供网页和中继服务。 |
| **B · Harbors 完整包** | A 的全部组件，加上 `server/`、`core/`、`pty/`、`agent-adapters/`、`cli/` 及所需依赖 | 单独安装即可启动本地工作台、离线执行、提供内嵌 LAN Hub，也可连接外部 Hub 和其他主机。 |

两包从同一仓库构建，可独立发布。B 自带与本次构建匹配的前端资源和 Hub 实现，保留 `server` 对 `@harbor/hub` 的依赖。安装或启动 B 无需另装、下载或连接 A。外部 A 升级不会替换 B 内置的组件。

**按部署实例划分兼容边界**。同一次部署内的组件由部署机制保证一致。独立部署的 A ↔ B、B ↔ B 使用统一协议兼容机制，包括 B 自带的前端连接外部 Hub 的场景。

### 3.2 构建标识、协议版本与功能能力

| 标识 | 用途 | 处理规则 |
| --- | --- | --- |
| `buildId` | 识别同一部署的构建产物 | 网页与提供该网页的部署版本不一致时提示刷新。CLI 与本机 Daemon 版本偏差时提示完成更新或重启。同包不挂载历史转换链。 |
| `protocolVersion` | 唯一对外协议版本号，正整数 | 由整个通信契约统一计代。产品发版不必升协议号。Hub、RPC、Peer、事件及 E2EE 的内部版本由本代契约规定，不分别协商版本窗口。 |
| `capabilities` | 描述本次连接可用的可选功能 | 取双方声明的交集，再受通信版本、实际路径及授权策略约束。未声明的能力默认不可用，服务端仍须逐次校验权限。 |

仅在网页连接提供该网页的同源部署时比较 `buildId`；连接外部不同源 Hub 或其他主机 B 时不比较 `buildId`。例如，A 已部署构建 V4，仍在运行该站点 V3 页面的用户应刷新页面。刷新后的前端连接另一台较旧的 B（或 B 内置网页连接外部 A）时，按协议号协商，不能因为两台机器的 `buildId` 不同而要求刷新。

### 3.3 首次发布与逐连接协商

**兼容起点为双包方案首次正式发布的协议 V1**。此前的版本需要一次性升级，不提供旧通信协议转换器。旧代码已有 `PROTOCOL_VERSION = 1`，因此冻结的协商消息必须有可识别的新消息类型，不能仅凭数字 1 把旧端认作新基线。缺少新协商流程时终止建链并提示升级。已有用户数据的迁移与回滚单独验证，仍须保留。

1. 在各连接自己的建链阶段、发送业务消息前，通过冻结的协商消息交换 `protocolVersion`。首版就要能读取高于自身的正整数版本号。常规协商无须交换滚动下限 `minSupported`；若某代因安全例外停用，由高版本端在算出 `wireVersion` 后按本地安全策略表判定拒绝。
2. 双方各自计算 `wireVersion = min(localVersion, remoteVersion)`。在启用业务流量前完成该版本要求的身份验证、安全检查和能力确认；端到端通道协商出的 `protocolVersion` 与 `capabilities` 必须纳入该代握手 transcript 或身份签名覆盖范围，防中继或中间人篡改降级。协商失败不得猜测版本或自动重试更弱的握手。
3. 同代直接通信。跨代时仅高版本方按连接挂载转换链。发送时逐代降至 `wireVersion`，接收时按该代格式校验并逐代升至本端模型。重连后重新协商。
4. Hub 控制连接、浏览器与节点的端到端通道、节点间 Peer 通道各自保存协商结果。Hub 仅处理自身控制消息和转发信封，不解密或转换端到端业务内容。

例如，Hub 支持 V8，两台 B 分别支持 V3 和 V6。两条 Hub 连接分别使用 V3 和 V6，两台 B 之间的 Peer 通道使用 V3。经中继的端到端通道，最终可用能力与帧上限须取 `双方端点交集 ∩ 所在中继连接协商出的转发能力（如 maxFrameBytes）`；若中继路径无法承载某项能力，应禁用该能力或明确拒绝该通道，不能假设端点协商成功就代表中继能够转发。

### 3.4 永久保留相邻转换链

在 `@harbor/contracts` 下新增 `contracts/compat/` 子域，不新增 workspace 包。`primitives/`、`events/`、`wire/` 只表达当前协议。历史格式校验、相邻转换和纯数据协商逻辑集中放在 `compat/`，不依赖 Node、DOM、I/O 或密码学运行状态。

- 每次从 Vn 升至 V(n+1)，只新增这一跳的 `up` 和 `down`。未变的消息直接透传。保留所有历史转换器、协议样本及测试，不按发布次数或时间淘汰。禁止增加跨跳直连转换器。
- 例如 V4 连接 V1，V4 发出时依次执行 V4 → V3 → V2 → V1，接收时执行 V1 → V2 → V3 → V4。V1 仍只处理 V1 消息。
- 业务层只使用当前模型，禁止按协议号分支。新增可选功能优先通过能力协商启用；同代内新增可选字段必须按双方协商出的 `capabilities` 门控发送（未达成能力交集不得发出），否则仍须升代做转换。仅在旧端需要转换才能正确理解既有语义时，才为这类结构变化升代。
- 降代会丢失字段时，旧端写回必须使用显式 patch 并保留未知字段；因 `compat/` 为无状态纯函数、本身不会记忆丢弃的字段，保留未知字段须由协议层 patch 语义配合高版本端存储层合并完成。无法安全合并时禁止编辑。作为纵深防御，未知事件不得让 reducer 返回 `undefined`，影响状态一致性的事件不得静默丢弃。

### 3.5 安全例外与错误反馈

普通版本差异不构成拒连理由。签名、密钥派生、身份验证与授权要求不能通过数据转换模拟，也不能因缺少字段而扩大权限。若某代已无法满足必要安全要求，须明确记录受影响的连接、停用原因和升级目标，拒绝不安全的连接。安全例外不形成常规淘汰窗口。

协商失败时，在允许发送诊断消息的阶段先发结构化错误，包含 `code`、`layer`、双方已知协议号及需升级的端点。B ↔ B 应区分本机和远端主机。仅关闭受影响的连接或逻辑通道，避免中断同一 Hub 上的其他会话。

WebSocket 关闭码 `4002` 也用于其他协议错误，不能单凭它判断版本不匹配。关闭原因仅放简短文本，完整错误不得塞入关闭帧。未收到详情时显示通用连接错误，不猜测需升级的对象。

## 4. 现有实现与目标差异（阶段 1 & 阶段 2 落地状态）

下表以 `upstream/main`（`f7cf8eb6`）为基准记录各缺口的落地状态；本地并行分支（`6f360aab`）的相关差异保留标注供后续汇合参考。

| 缺口项 | 当前路径 / 行号 | 状态与说明 |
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

### 4.1 `contracts/wire/` `.strict()` 分类结论

| 类别 | 涉及 Schema | 策略 |
| :--- | :--- | :--- |
| **安全、鉴权、授权与节点执行操作** | `HubClientMessageSchema`（`hub.auth`/`hub.auth_client`/`hub.sync_policy`/`hub.relay`）、`HubEnvelopePayloadSchema`、`NodeOperation`、`policies.ts` RPC 参数 | **保持 `.strict()`**。仅登记显式协商元数据字段（如 `compatTag`/`protocolVersion`/`capabilities`/`maxFrameBytes`/`compatError`），防止未知安全参数被静默忽略导致越权。 |
| **冻结协商与 `hello` 握手信封** | `CompatHelloSchema`、`HelloParamsSchema`、`HelloResultSchema` | **非 `.strict()`**。允许未来同代叠加非安全可选元数据而不击穿旧解析器；`compatTag` 缺失仍被 `parseCompatHello` 显式拒绝。 |

## 5. 发布验收与长期成本

每次协议升代由开发者补充**新旧相邻两代**的双向转换测试，以及本代的固定消息样本和预期语义。CI 复用历代样本自动验证完整链路，避免每次手写所有版本组合。

| 验收范围 | 必须验证 |
| --- | --- |
| 安装与更新 | A 独立提供网页和中继。仅安装 B、断开公网后可启动工作台和内嵌 LAN Hub。旧网页刷新后恢复，旧 Daemon 有明确更新提示。 |
| 协商边界 | 基线前旧端即使也报数字 1 仍可识别。同代零跳，新旧两端选择相同协议号。重连重新协商，单通道失败不影响其他通道。 |
| 历史数据样本 | 每个历史版本与最新版双向串联，检查默认值幂等、可表达语义保真、有损字段回写保护、未知事件和授权边界。 |
| 真实发布产物 | 最新版与上一版分别充当新旧 A、B，覆盖 A ↔ B 和 B ↔ B。保留基线与最新版互通用例，覆盖旧中继承载新端点、最新中继承载旧端点。 |
| 安全例外 | 禁用不安全的握手时有明确升级提示，不能借兼容转换恢复已撤销权限。 |

转换器数量随协议代数线性增长，单条消息的最坏转换步数等于两端代差。持续记录基线到最新版的耗时、内存开销及前端包体积（`compat/` 历史转换链可按需动态加载，同代连接零额外下载），重点覆盖高频终端输出和大消息。不得以清理旧转换器代替性能优化。

## 6. 实施前仍需确定的细节

1. 各传输如何承载冻结协商消息，如何与 `hub.challenge → hub.auth / hub.auth_client → hub.welcome`、端到端握手和 RPC `hello` 排序，如何验证中继路径的实际帧上限。
2. 本机 HTTP 能力（如 `/api/local-image`、`/api/plugins/*`、`/api/local-browser`）哪些只在本机工作台开放，哪些需要远程替代路径。
3. 自定义域名和子路径部署下，如何统一配对地址、静态资源路径、CSP、缓存刷新和构建标识检查。
4. 历史发布产物与消息样本的归档位置、CI 执行频率，以及首次发布前的用户数据迁移与回滚验证流程。
