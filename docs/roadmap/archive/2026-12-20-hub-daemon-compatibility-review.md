# Harbors 云端 Hub 与本地后端独立升级审核

审核日期 2026-12-20 · 分支 `docs/two-package-protocol-compat` · 基准提交 `f7cf8eb6`（含审核时未提交的实现与测试）

设计依据为 [ADR-0020 双发布包与永久链式协议兼容机制](../../adr/ADR-0020-two-package-protocol-compatibility.md)。本文记录该工作区的阶段性结果。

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

[节点装配入口](../../../server/nodes/internal/nodes.ts#L652) 没有传入正式转换器注册表。[浏览器会话管理器](../../../server/nodes/internal/browser-e2ee.ts#L200) 将缺省值设为空数组，直到[处理第一条 RPC](../../../server/nodes/internal/browser-e2ee.ts#L314) 才调用升代函数。[转换链](../../../contracts/compat/internal/chain.ts#L88) 找不到相邻步骤时抛出异常。

```text
Error: Missing adjacent compat step 1 -> 2
  runCompatUp                 contracts/compat/internal/chain.ts:88
  applyInboundCompat          server/nodes/internal/browser-e2ee.ts:209
  processDecryptedBrowserFrame server/nodes/internal/browser-e2ee.ts:314
```

建议由 contracts 统一注册各代转换器，生产入口自动装配。发布检查应验证从基线到当前代的每一步。若运行时缺少转换，须在接受业务前返回明确错误并隔离受影响通道，避免客户端等待超时。恒等转换只适用于消息语义确实相同的场景。

### P0-2　云端先升级时，尚未证明新前端能读写旧消息

[浏览器连接](../../../frontend/protocol-client/internal/hub-e2ee.ts#L821) 已协商版本，但前端业务收发路径未发现相邻转换链调用。现有[跨代 Peer 测试](../../../tests/e2e/protocol-compat.test.ts#L410) 手工注入转换器，不能验证真实前端或生产装配。

建议在前端请求、响应和事件边界执行转换。Hub 只处理自己的控制信封。使用一次实际字段改名验证高版本发出旧格式、接收旧数据后恢复当前模型，并验证旧端编辑不会覆盖新增字段。

### P1　其余需要补齐的部署行为

| 发现 | 影响与建议 |
| --- | --- |
| [协商版本](../../../contracts/compat/internal/negotiation.ts#L14) 与 [RPC 版本](../../../contracts/wire/internal/rpc-schema.ts#L4) 分别定义为 1 | 当前值一致，以后可能漏改。保留唯一常量来源，让其他入口引用它。 |
| [浏览器握手](../../../frontend/protocol-client/internal/hub-e2ee.ts#L846) 读取了中继能力，但该处未使用 | 明确每种业务能力依赖的中继能力。仅对有依赖的功能检查中继承载条件，并验证旧 Hub 不支持时的反馈。 |
| [同源部署检查](../../../frontend/protocol-client/internal/client.ts#L119) 在 Hub 模式返回 false | 不能用远端 Daemon 的构建号提示刷新。应单独比较网页和提供网页的 Hub，验证发布时注入构建标识、刷新后恢复且不会循环提示。 |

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
