# 架构与模块分工

[知识库](../README.md) → 架构

官方中继的网关、引导页与主机工作台见[系统概览](system-overview.md)和[设计背景 ADR-0024](../adr/ADR-0024-host-workbench.md)。发布步骤见[发版规范](../../RELEASING.md)。

产品层面的入口、用户目标和对象关系见[功能地图](../design/information-architecture.md)。本目录说明实现这些行为的模块职责、依赖和协议边界。

首次阅读从[系统概览](system-overview.md)了解进程和模块如何协作。设计变更时，先确定谁维护状态，再核对允许的依赖方向。

| 问题 | 归属页 | 评审时核对 |
| --- | --- | --- |
| 谁维护项目、Bot、会话或委派的状态 | [模块职责、状态与测试责任](module-responsibilities.md) | 状态由谁写入，失败或重试由哪层验证 |
| 模块能引用哪些包和公开入口 | [八个包的五层隔离与单向依赖](module-boundaries.md) | [依赖门禁](../../.dependency-cruiser.cjs)与 `pnpm check:arch` |
| 数据、配置与本机通信入口放在哪里 | [运行时布局](runtime-layout.md) | [信任与权限边界](../security/README.md) |
| 哪些能力由宿主提供，哪些由插件负责 | [插件与模块边界](plugin-boundaries.md) | [业务插件控制契约](../protocol/business-plugin-control.md) |
| 如何接入工作台功能、导航与布局 | [界面框架设计规范](ui-framework.md) | 八条红线、[产品设计](../design/README.md)和[验收清单](../design/checklist.md) |

实现步骤见[新增模块与适配器](../guides/contributing/adding-a-module.md)。字段定义归[协议](../protocol/README.md)。追溯分层取舍可从 [ADR-0001](../adr/ADR-0001-layered-dag-isolation.md) 读到引入 Hub 的 [ADR-0019](../adr/ADR-0019-unified-multi-hub-e2ee-gateway.md)。
