# 通信与控制协议

协议兼容范围见 [ADR-0020](../adr/ADR-0020-two-package-protocol-compatibility.md)。官方网关与可信引导页的部署边界见[系统概览](../architecture/system-overview.md)及[发布流程](../../RELEASING.md)。

[知识库](../README.md) → 协议

从调用入口选择契约页。变更时同时核对[契约定义](../../contracts/)、发送与接收两端、失败响应和兼容样本。

| 要追踪的调用 | 归属页 | 相关约束 |
| --- | --- | --- |
| 客户端与守护进程的握手、RPC、事件和数据帧 | [双平面通信协议](wire-protocol.md) | [本机运行时布局](../architecture/runtime-layout.md) |
| 主机配对、Hub 路由和跨主机 RPC | [节点互联协议](nodes.md) | [设备信任与操作边界](../security/permission-matrix.md) |
| Agent 适配器如何上报事件 | [统一 Agent 事件模型](agent-event-schema.md) | [插件接入指南](../guides/contributing/agent-plugin-system.md) |
| 如何查询、启停业务插件并持久化选择 | [业务插件控制协议](business-plugin-control.md) | [插件与模块边界](../architecture/plugin-boundaries.md) |

跨版本变更按 [ADR-0020](../adr/ADR-0020-two-package-protocol-compatibility.md) 检查双发布包与永久兼容链。权限判定归[安全规范](../security/README.md)，操作步骤归[使用指南](../guides/README.md)。
