# Harbors 项目知识库

> [个人工作台设计决策](adr/ADR-0021-personal-workbench.md)统一了设备配对、跨端操作与原厂 Agent 配置。相关设计、操作指南及协议描述目标行为，实际发布版本的支持情况仍需验收。

Harbors 在本机与已连接的主机上管理项目、终端、持久 Bot 和原生 Agent 会话，并提供可独立插拔的个人任务看板扩展。后台服务托管运行中的会话，工作台提供统一操作入口。

## 从哪里开始

| 目标 | 推荐阅读顺序 |
| --- | --- |
| 了解产品与模块 | [产品与交互设计](design/README.md) → [对象关系与导航](design/information-architecture.md) → [工作台](design/workbench.md) |
| 评审界面改动 | [通用交互](design/interaction.md) → [设计系统](design/design-system.md) → [验收清单](design/checklist.md) → [待讨论问题](design/open-questions.md) |
| 开始开发 | [仓库规则](../AGENTS.md) → [开发流程](guides/contributing/development-workflow.md) → [系统概览](architecture/system-overview.md) → [模块职责、状态与测试](architecture/module-responsibilities.md) → [模块边界](architecture/module-boundaries.md) → [分层决策](adr/ADR-0001-layered-dag-isolation.md) |
| 收集需求或立项 | [需求流转与文档规范](guides/contributing/documentation-rules.md) → [产品与技术需求池](roadmap/backlog.md) → [方案设计模板](roadmap/specs/TEMPLATE.md) |

## 使用与运维（`guides/usage/`）

- 日常工作见[任务看板](guides/usage/tasks.md)、[Bot 长期记忆与专题笔记](guides/usage/bot-memory.md)。
- 跨设备使用见[局域网手机访问](guides/usage/lan-access.md)与[多机节点互联与统一工作台](guides/usage/multi-host-nodes.md)（底层传输协议见[节点互联协议](protocol/nodes.md)）。
- 维护已有环境见[版本发布规范](../RELEASING.md)、[Agent 插件打包与免重启热更决策](adr/ADR-0023-agent-plugin-packaging-and-hot-update.md)与[离线精简本机旧任务](guides/usage/compact-tasks.md)。

## 工程、架构与验证

| 范围 | 入口 |
| --- | --- |
| 守护进程与终端 | [运行时目录](architecture/runtime-layout.md)、[通信协议](protocol/wire-protocol.md)、[后台 PTY 决策](adr/ADR-0002-headless-pty-daemon.md) |
| 安全基线与门禁 | [威胁模型](security/threat-model.md)、[设备信任与操作边界](security/permission-matrix.md)、[兼容与迁移策略](security/compatibility-and-migration.md)、[验证与可追溯矩阵](security/verification-matrix.md) |
| Agent 接入 | [动态插件系统与单文件热更](guides/contributing/agent-plugin-system.md)、[事件定义](protocol/agent-event-schema.md)、[双轨运行时决策](adr/ADR-0003-dual-track-agent-runtime.md)、[插件打包与热更决策](adr/ADR-0023-agent-plugin-packaging-and-hot-update.md) |
| 工作台界面架构 | [界面框架设计规范](architecture/ui-framework.md) · 功能接入、定制范围、状态归属与评审红线 |
| 业务与工作台扩展 | [插件与模块边界](architecture/plugin-boundaries.md)、[业务插件控制协议](protocol/business-plugin-control.md)、[新增模块与适配器](guides/contributing/adding-a-module.md)、[消息与诊断接入](guides/contributing/messages-and-diagnostics.md)、[设置中心](design/features/settings.md)、[统一设置与默认值决策](adr/ADR-0014-settings-center.md) |
| 质量与知识库规范 | [模块可测试性与自动化测试规范](guides/contributing/testability.md)、[测试策略与迭代复查](guides/contributing/testing-strategy.md)、[文档编写与需求归档规范](guides/contributing/documentation-rules.md) |

## 路线图、需求与演进决策

- **技术决策史**：[架构决策索引](adr/README.md) 记录关键技术选型、权衡与取舍；外部对标见 [Orca 和 tmux 调研](research/orca-and-tmux-benchmark.md)。
- **路线与需求管理**：[路线图与方案归档索引](roadmap/README.md) 汇总[阶段里程碑](roadmap/milestones.md)、[产品与技术需求池](roadmap/backlog.md)、[方案设计模板](roadmap/specs/TEMPLATE.md)及已完结的阶段历史归档（如[业务插件化实施归档](roadmap/archive/2026-12-business-plugins.md)）。
