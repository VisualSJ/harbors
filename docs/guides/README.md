# 使用、运维与开发指南

[知识库](../README.md) → 指南

首次开聊见[安装和使用 Agent](usage/agents.md)。初次安装见[快速开始](../../README.zh-CN.md#快速开始)。这里按要完成的操作查找步骤。

## 使用与运维

| 目标 | 阅读路径 |
| --- | --- |
| 用手机或异地浏览器访问工作台 | [局域网与远程接入](usage/lan-access.md) → [设备信任与撤销](../security/permission-matrix.md) |
| 连接多台主机并切换工作现场 | [多机节点互联](usage/multi-host-nodes.md) → [节点协议](../protocol/nodes.md) |
| 管理任务、关联会话或维护旧数据 | [任务看板](usage/tasks.md) → [离线精简本机旧任务](usage/compact-tasks.md) |
| 管理 Bot 的长期资料 | [长期记忆与专题笔记](usage/bot-memory.md) |
| 发布宿主或官方 Agent 插件 | [发版规范](../../RELEASING.md) → [插件打包与热更决策](../adr/ADR-0023-agent-plugin-packaging-and-hot-update.md) |

## 参与开发

| 目标 | 阅读路径 |
| --- | --- |
| 确认范围、准备工作树和提交流程 | [仓库规则](../../AGENTS.md) → [标准开发流程](contributing/development-workflow.md) |
| 变更用户可见行为 | [功能地图](../design/information-architecture.md) → [设计索引](../design/README.md) → [产品验收](../design/checklist.md) |
| 新增代码模块或接入 Agent | [架构边界](../architecture/README.md) → [新增模块与适配器](contributing/adding-a-module.md) → [动态 Agent 插件系统](contributing/agent-plugin-system.md) |
| 接入工作台消息和诊断 | [消息与开发者工具](contributing/messages-and-diagnostics.md) → [通信契约](../protocol/README.md) |
| 设计回归与选择验证命令 | [模块可测试性](contributing/testability.md) → [测试策略与迭代复查](contributing/testing-strategy.md) |
| 提需求、写文档或归档方案 | [编写与归档规范](contributing/documentation-rules.md) → [路线图与需求池](../roadmap/README.md)或[决策索引](../adr/README.md) |
