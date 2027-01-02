# Harbors 路线图、需求池与方案归档

[知识库](../README.md) → 路线图与归档

从[需求池](backlog.md)查编号与去向，从[里程碑](milestones.md)查阶段目标。历史结论和当时的测试结果保留在归档页，现行规则由各归属页维护。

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

### 实施中

- [2026-12-28 · T-018 主机分发工作台与中继独立发布](./specs/2026-12-host-workbench.md)
- [2027-01-02 · P-019 从委托到验收](./specs/2027-01-task-progression.md)

### 已归档历史记录（`archive/`）

下列记录按日期倒序排列。归档只表示过程记录已封存，核对现行规则请沿页首回链查阅。

- [2026-12-24 · P-017 任务中心界面与多会话导航](./archive/2026-12-task-ui.md)
- [2026-12-21 · T-016 测试完整性与变更评审](./archive/2026-12-test-gates.md)
- [2026-12-21 · T-015 跨机续派恢复与模块协作验收](./archive/2026-12-dispatch-recovery.md)
- [2026-12-21 · T-014 自动化测试规范与 Worker 配置继承试点](./archive/2026-12-automated-testing.md)
- [2026-12-20 · Hub 与本地后端独立升级审核（含未通过项）](./archive/2026-12-20-hub-daemon-compatibility-review.md)
- [2026-12-20 · 官方云端中继与公共 Hub 模式](./archive/2026-12-official-cloud-relay-and-public-hub.md)
- [2026-12-20 · 独立 Hub 网关、多 Hub 路由与统一端到端加密](./archive/2026-12-unified-multi-hub-e2ee-gateway.md)
- [2026-12-19 · Bot 记忆候选与人工确认](./archive/2026-12-memory-checkbox-evolution.md)
- [2026-12-19 · 自定义 Agent 适配器包、版本兼容与热发现](./archive/2026-12-custom-agent-adapters.md)
- [2026-12-19 · 循环任务、停机补跑与守护进程自启](./archive/2026-12-recurring-tasks-and-autostart.md)
- [2026-12-19 · 对等漫游任务账本与本机合并回滚](./archive/2026-12-roaming-task-ledger.md)
- [2026-12-17 · 设置中心插件化设计与验收](./archive/2026-12-settings-plugins.md)
- [2026-12-16 · 业务插件化过渡方案与阶段记录](./archive/2026-12-business-plugins.md)
- [2026-12-16 · Bot、Session、Agent 与 Worker 的职责边界](./archive/2026-12-bot-session-worker.md)
- [2026-12-13 · 迭代后的架构与测试复查](./archive/2026-12-iteration-review.md)

历史素材保留[旧版 Bot 工作台截图](../design/images/bot.png)（模拟数据，`99d96810` 前的布局）。当前布局见[工作台](../design/workbench.md)。

---

## 需求流转简表

1. **收集**：零散产品点子或技术痛点 → 追加一行到 [backlog.md](./backlog.md)（编号只增不删）；存量界面行为歧义需先复现的 → 记入[待讨论交互问题](../design/open-questions.md)。
2. **立项**：简单且已确认的任务直接通过 `harbor task` 执行；跨模块或涉及契约/用户路径变更的需求 → 复制 [specs/TEMPLATE.md](./specs/TEMPLATE.md) 建立 `specs/YYYY-MM-<topic>.md`，对齐后标为 `Approved`。
3. **消解与归档**：开发合入时，将定稿规则**回填**到 `design/`、`architecture/`、`protocol/`、`security/`、`guides/` 或新建 `adr/`；整份方案收官后移入 `archive/` 并在 [backlog.md](./backlog.md) 更新最终去向。
