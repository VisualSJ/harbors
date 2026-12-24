# Harbors 路线图、需求池与方案归档

本目录统一承载项目的**演进态文档**（未决想法、阶段路线、在途跨模块方案与已完成的历史过程稿），从而保证 `design/`、`architecture/`、`protocol/`、`security/`、`guides/` 五个终态目录**永远只反映当前已确认或已实现的系统真相**。

> [!IMPORTANT]
> 本目录下的候选需求、路线图和未批准草稿（`Draft`）**不构成直接修改代码的授权**。实施前须遵循 [AGENTS.md](../../AGENTS.md) 与[文档与需求流转规范](../guides/contributing/documentation-rules.md)先对齐确认方案。

---

## 目录分工与导航

| 位置 | 作用 | 当前入口 |
| :--- | :--- | :--- |
| **[milestones.md](./milestones.md)** | 宏观分阶段交付目标与完成定义（Phase 0 – Phase 3） | [演进路线与里程碑](./milestones.md) |
| **[backlog.md](./backlog.md)** | 日常收集的**零散产品需求（`P-xxx`）与技术需求（`T-xxx`）**统一入口与分流账本 | [产品与技术需求池](./backlog.md) |
| **`specs/`** | 跨模块、改协议或改状态机的**在途方案设计稿** | [方案模板](./specs/TEMPLATE.md) |
| **`archive/`** | 已完成方案、历史讨论与阶段审核（含未通过的审核） | 见下方归档列表 |

### 已归档历史记录（`archive/`）

以下文档保留各阶段的设计背景、迁移过程与测试证据；核对**当前系统行为**时请查阅各自顶部指向的终态设计页或架构文档：

- [2026-12-24 · P-017 任务中心界面与多会话导航](./archive/2026-12-task-ui.md)
- [2026-12-21 · 测试完整性与变更评审](./archive/2026-12-test-gates.md)
- [2026-12-21 · 跨机续派恢复与模块协作验收](./archive/2026-12-dispatch-recovery.md)
- [2026-12-21 · 自动化测试规范与 Worker 配置继承试点](./archive/2026-12-automated-testing.md)（现行规则见[模块可测试性与自动化测试规范](../guides/contributing/testability.md)）
- [2026-12-20 · Hub 与本地后端独立升级审核](./archive/2026-12-20-hub-daemon-compatibility-review.md)（历史基线，含未通过项）
- [2026-12-19 · Bot 记忆候选与人工确认](./archive/2026-12-memory-checkbox-evolution.md)（[记忆指南](../guides/usage/bot-memory.md)）
- [2026-12-20 · 内置官方云端中继 `relay.itharbors.com` 与 `@harbor/hub --public` 公共中继模式方案](./archive/2026-12-official-cloud-relay-and-public-hub.md)（现行规则见 [ADR-0019](../adr/ADR-0019-unified-multi-hub-e2ee-gateway.md)、[节点协议](../protocol/nodes.md)、[线协议](../protocol/wire-protocol.md)、[设置中心](../design/features/settings.md)与[多主机节点指南](../guides/usage/multi-host-nodes.md)）
- [2026-12-20 · 独立 `hub/` 前端网关层、多 Hub 并发择优路由与局域网/公网统一 E2EE 接入方案](./archive/2026-12-unified-multi-hub-e2ee-gateway.md)（现行规则见 [ADR-0019](../adr/ADR-0019-unified-multi-hub-e2ee-gateway.md)、[节点协议](../protocol/nodes.md)、[线协议](../protocol/wire-protocol.md)、[模块边界](../architecture/module-boundaries.md)与[设置中心](../design/features/settings.md)）
- [2026-12-19 · 自定义 Agent Adapter 文件夹包规范、双向版本兼容门禁与免重启热发现方案](./archive/2026-12-custom-agent-adapters.md)（现行规则见[动态 Agent 插件系统规范](../guides/contributing/agent-plugin-system.md)、[设置中心](../design/features/settings.md)、[Agent 对话](../design/features/agent-chat.md)、[线协议](../protocol/wire-protocol.md)与[运行时布局](../architecture/runtime-layout.md)）
- [2026-12-19 · 循环任务日历化重塑、停机错过补跑护栏与守护进程开机自启方案](./archive/2026-12-recurring-tasks-and-autostart.md)（现行规则见[个人任务看板](../design/features/task.md)、[设置中心](../design/features/settings.md)、[线协议](../protocol/wire-protocol.md)与[运行时布局](../architecture/runtime-layout.md)）
- [2026-12-19 · 多主力机对等漫游任务账本与本机合并回滚方案](./archive/2026-12-roaming-task-ledger.md)（现行规则见[个人任务看板](../design/features/task.md)、[节点协议](../protocol/nodes.md)与 [ADR-0018](../adr/ADR-0018-roaming-task-ledger-and-local-merge-reflog.md)）
- [2026-12-17 · 设置中心插件化设计与验收](./archive/2026-12-settings-plugins.md)（现行规则见[设置中心设计](../design/features/settings.md)与 [ADR-0014](../adr/ADR-0014-settings-center.md)）
- [2026-12-16 · 业务插件化过渡方案与阶段实施记录](./archive/2026-12-business-plugins.md)（已被任务彻底剥离方案收官，现行规则见[个人任务看板](../design/features/task.md)与[业务插件控制协议](../protocol/business-plugin-control.md)）
- [2026-12-16 · Bot、Session、Agent 与 Worker 的职责边界讨论](./archive/2026-12-bot-session-worker.md)（现行规则见[系统概览](../architecture/system-overview.md)、[Bot 与会话](../design/features/bot.md)及 [Worker](../design/features/worker.md)）
- [2026-12-13 · 迭代后的架构与测试复查](./archive/2026-12-iteration-review.md)（通用复查步骤已沉淀入[测试规范](../guides/contributing/testing-strategy.md)）

---

## 需求流转简表

1. **收集**：零散产品点子或技术痛点 → 追加一行到 [backlog.md](./backlog.md)（编号只增不删）；存量界面行为歧义需先复现的 → 记入[待讨论交互问题](../design/open-questions.md)。
2. **立项**：简单且已确认的任务直接通过 `harbor task` 执行；跨模块或涉及契约/用户路径变更的需求 → 复制 [specs/TEMPLATE.md](./specs/TEMPLATE.md) 建立 `specs/YYYY-MM-<topic>.md`，对齐后标为 `Approved`。
3. **消解与归档**：开发合入时，将定稿规则**回填**到 `design/`、`architecture/`、`protocol/`、`guides/` 或新建 `adr/`；整份方案收官后移入 `archive/` 并在 [backlog.md](./backlog.md) 更新最终去向。
