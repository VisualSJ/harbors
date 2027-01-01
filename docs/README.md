# Harbors 项目知识库

Harbors 在本机和已连接的主机上管理项目、终端、Bot 与原生 Agent 会话。初次安装见[中文快速开始](../README.zh-CN.md#快速开始)或 [Quick Start](../README.md#quick-start)。

> 设备配对和跨端操作的决策背景见[个人工作台决策](adr/ADR-0021-personal-workbench.md)。安装和用量见 [Agents](design/features/agents.md)，默认值与覆盖规则见[会话配置来源](design/features/settings.md#会话配置的来源)。判断某一版本是否支持时，另查实现和验收记录。

## 从哪里开始

| 我要做什么 | 阅读路径 |
| --- | --- |
| 在电脑和手机上使用 Harbors | [使用与开发指南](guides/README.md) → [手机访问](guides/usage/lan-access.md)或[多机互联](guides/usage/multi-host-nodes.md) |
| 理解产品范围 | [产品概述](design/product.md) → [五个一级模块与四项共用能力](design/README.md) → [功能地图](design/information-architecture.md) |
| 调整功能或评审交互 | [产品设计索引](design/README.md) → 对应功能页 → [通用交互](design/interaction.md) → [验收清单](design/checklist.md) |
| 开始贡献代码 | [仓库规则](../AGENTS.md) → [开发流程](guides/contributing/development-workflow.md) → [架构与模块分工](architecture/README.md) |
| 追踪跨端请求或权限问题 | [通信协议](protocol/README.md) → [安全边界与验证](security/README.md) |
| 提需求或整理文档 | [文档归属与流转规则](guides/contributing/documentation-rules.md) → [路线图与需求池](roadmap/README.md) |

## 使用与运维（`guides/usage/`）

- 首次对话见[安装和使用 Agent](guides/usage/agents.md)。日常操作从[任务看板](guides/usage/tasks.md)或 [Bot 长期记忆与专题笔记](guides/usage/bot-memory.md)开始。维护本机历史数据见[离线精简旧任务](guides/usage/compact-tasks.md)。
- 发布宿主或独立更新 Agent 插件，按[发版规范](../RELEASING.md)操作。插件包约束见[动态 Agent 插件系统](guides/contributing/agent-plugin-system.md)。

## 工程、架构与验证

| 要核对的内容 | 规则归属 | 结合什么验证 |
| --- | --- | --- |
| 模块依赖、状态归属与工作台扩展 | [架构索引](architecture/README.md) | [模块边界](architecture/module-boundaries.md)、[界面框架红线](architecture/ui-framework.md) |
| 消息字段、事件与兼容 | [协议索引](protocol/README.md) | [契约源码](../contracts/)、[双包与兼容链决策](adr/ADR-0020-two-package-protocol-compatibility.md) |
| 信任、权限与迁移 | [安全索引](security/README.md) | [验证与可追溯矩阵](security/verification-matrix.md) |
| 开发、测试和交付步骤 | [指南索引](guides/README.md) | [测试策略](guides/contributing/testing-strategy.md)、[发版规范](../RELEASING.md) |

## 路线图、需求与演进决策

- 查技术取舍从[架构决策索引](adr/README.md)进入，沿替代关系和关联文档核对现行规则。外部参考见 [Orca 与 tmux 调研](research/orca-and-tmux-benchmark.md)。
- 查交付过程从[路线图、在途方案与归档](roadmap/README.md)进入。历史记录保留当时的结论和局限，现行规则见页首回链。
- 新想法进[需求池](roadmap/backlog.md)，存量交互歧义进[待讨论问题](design/open-questions.md)。路线图、未批准方案、历史记录和调研均不能单独授权实施。
