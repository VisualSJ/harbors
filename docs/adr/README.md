# 架构决策记录索引 (Architecture Decision Records)

[知识库](../README.md) → 架构决策

按编号查看当时的背景、选项、取舍与代价。表中状态指决策的评审结果，不能单独证明已实现或发布。核对当前约束时，沿记录页首的关联文档和替代链接查阅。

新增时复制[模板](TEMPLATE.md)，按[决策维护规则](../guides/contributing/documentation-rules.md#决策记录)顺延编号，同步本表的编号、状态、日期和替代关系。保留原决策、文件名和链接。

## 决策列表

| 编号 | 标题 | 状态 | 日期 |
| :--- | :--- | :--- | :--- |
| [ADR-0001](./ADR-0001-layered-dag-isolation.md) | 采用 7 层物理目录隔离、单向模块 DAG 与机器门禁 | Accepted（部分条款由 [ADR-0019](./ADR-0019-unified-multi-hub-e2ee-gateway.md) 取代） | 2026-12-12 |
| [ADR-0002](./ADR-0002-headless-pty-daemon.md) | 自建类 tmux 后台守护服务器并内置 Headless VT 快照 | Accepted | 2026-12-12 |
| [ADR-0003](./ADR-0003-dual-track-agent-runtime.md) | 采用双轨 Agent 接入机制驱动原生 Agent App 体验 | Accepted | 2026-12-12 |
| [ADR-0004](./ADR-0004-session-process-decoupling.md) | 解耦持久对话会话与临时子进程，支持无感唤醒、闲置休眠与外部会话导入 | Accepted | 2026-12-12 |
| [ADR-0005](./ADR-0005-multi-bot-memory-and-session-orchestration.md) | 采用「会话即视图」极简交互与多 Bot（文件级长期记忆 + CLI 跨项目会话编排）机制 | Accepted（部分条款由 [ADR-0012](./ADR-0012-bot-conversations.md) 取代） | 2026-12-12 |
| [ADR-0006](./ADR-0006-workbench-plugins.md) | 在工作台按需装配内置业务插件 | Accepted（部分条款由 [ADR-0007](./ADR-0007-panel-lifecycle.md) 取代） | 2026-12-12 |
| [ADR-0007](./ADR-0007-panel-lifecycle.md) | 分离工作台布局、面板实例与插件生命周期 | Accepted | 2026-12-12 |
| [ADR-0008](./ADR-0008-session-lifecycle.md) | 持久会话、运行时所有权与归档 | Accepted（部分条款由 [ADR-0012](./ADR-0012-bot-conversations.md) 取代） | 2026-12-13 |
| [ADR-0009](./ADR-0009-lan-access.md) | 本机批准的局域网浏览器访问 | Superseded by [ADR-0019](./ADR-0019-unified-multi-hub-e2ee-gateway.md) | 2026-12-13 |
| [ADR-0010](./ADR-0010-agent-history.md) | 工作历史按需读取和恢复 | Accepted | 2026-12-13 |
| [ADR-0011](./ADR-0011-messages-and-diagnostics.md) | 定向调用、事实通知和可观测性 | Accepted（部分条款由 [ADR-0021](./ADR-0021-personal-workbench.md) 取代） | 2026-12-13 |
| [ADR-0012](./ADR-0012-bot-conversations.md) | Bot 多会话和项目 Worker 的归属 | Accepted | 2026-12-13 |
| [ADR-0013](./ADR-0013-bot-instruction-assembly-and-memory-sync.md) | Bot 分层提示词拼装、差异化规则文件与记忆同步机制 | Accepted | 2026-12-13 |
| [ADR-0014](./ADR-0014-settings-center.md) | 统一设置入口与新会话默认值 | Accepted（部分条款由 [ADR-0021](./ADR-0021-personal-workbench.md) 取代） | 2026-12-13 |
| [ADR-0015](./ADR-0015-detached-process-host-handover.md) | 独立 process-host Sidecar、热交接与重启中断 UX | Accepted | 2026-12-14 |
| [ADR-0016](./ADR-0016-worker-dispatch.md) | Worker 派发、结果回传与资源回收 | Accepted（部分条款由 [ADR-0021](./ADR-0021-personal-workbench.md) 取代） | 2026-12-15 |
| [ADR-0017](./ADR-0017-business-plugin-boundaries.md) | 隔离任务管理与 Agent 编排 | Proposed（部分条款由 [ADR-0021](./ADR-0021-personal-workbench.md) 取代） | 2026-12-16 |
| [ADR-0018](./ADR-0018-roaming-task-ledger-and-local-merge-reflog.md) | 采用基于 SQLite HLC 的显式对等漫游任务账本与本机独立合并回滚日志 | Accepted | 2026-12-19 |
| [ADR-0019](./ADR-0019-unified-multi-hub-e2ee-gateway.md) | 采用独立 `hub/` 前端网关层、多 Hub 并发择优路由与全场景应用层端到端加密（合并局域网与公网接入） | Accepted（部分条款由 [ADR-0021](./ADR-0021-personal-workbench.md) 取代） | 2026-12-20 |
| [ADR-0020](./ADR-0020-two-package-protocol-compatibility.md) | 双发布包与永久链式协议兼容机制 | Accepted | 2026-12-20 |
| [ADR-0021](./ADR-0021-personal-workbench.md) | 个人工作台的设备信任与原厂 Agent 配置 | Accepted | 2026-12-21 |
| [ADR-0022](./ADR-0022-local-ipc.md) | 本机 Unix Socket 的信任边界与网络凭据分离 | Proposed（已实现，补录待评审） | 2026-12-24 |
| [ADR-0023](./ADR-0023-agent-plugin-packaging-and-hot-update.md) | Agent 插件 `.harbor-agent` 单文件打包与免重启在线/本地热更机制 | Accepted | 2026-12-25 |
| [ADR-0024](./ADR-0024-host-workbench.md) | 分离官方中继、可信引导与主机工作台 | Proposed | 2026-12-28 |
