# 工作台消息和开发者工具接入指南

## 选择调用范围

| 需要完成的动作 | 入口 | 范围 |
| --- | --- | --- |
| 打开、移动或关闭视图 | 面板实例的宿主命令 | 当前 Workbench 的本地布局 |
| 让其他插件完成一个动作 | 清单声明的 messages.request | 一个有权处理请求的插件 |
| 观察已发生的视图变化 | messages.subscribe 或宿主布局事实 | 当前插件或面板生命周期，按绑定资源过滤 |
| 查工作区、操作会话、审批 | 公开状态层的定向 RPC | Workspace 或 Session，回复原连接 |
| 观察领域状态 | 领域服务提交后发布，分发器按权限投递 | 工作区、会话等授权范围，正文需单独订阅 |
| 设备申请、批准、撤销 | 局域网管理接口 | 管理事件发送给订阅该目标的可信工作台，配对结果只给对应申请设备 |
| 查脱敏诊断 | 可信工作台的开发者工具插件 | 当前浏览器与所选主机的守护进程 |

## 在 Chat 中打开 Diff

1. 在 `frontend/plugin-api/internal/messages.ts` 声明输入、输出、允许的主题、所有者和运行时校验。内置清单在 `frontend/main.tsx` 装配。插件 ID、面板定义、菜单和命令不得冲突。同名请求只能由一个插件处理。
2. Chat 清单声明 `requests: ['diff.open']`。组合入口向 Chat 注入回调，调用 `messages.request('diff.open', { workspaceId: resource.workspaceId })`。宿主从实例取得真实身份及项目。禁止透传额外 caller 或改用当前侧栏选中的项目。
3. Diff 清单声明 handlers、allowedCallers 和 publishes。处理函数 await open 后发布 diff.opened 并返回 instanceId。宿主校验目标实例、归属和工作区。面板按需加载，已存在时直接激活并刷新。只有当前工作台布局变化。打开面板和 Agent 回合结束不会触发文件修改广播。
4. 面板调用公开的 loadDiff，传入本次 trace 和 AbortSignal。仅当前仍有效的请求更新当前视图，失效后丢弃。feature 不能直接导入其他 feature、workbench、app-shell 或 protocol-client。
5. 新订阅者清单声明 `subscribes: ['diff.opened']`，在 activate、面板 load 或当前实例中调用 `messages.subscribe('diff.opened', listener)`。返回函数可提前解绑。不要缓存其他实例的接口。停用、关闭或切换主机时清理，异步处理须检查 signal。工作台请求超时 15 秒，超时停止等待并阻止迟到操作，不撤销已打开的视图。

## 增加 RPC

在 contracts 定义方法、参数 schema、结果类型、权限及读写策略。通过协议客户端的 request 绑定参数和结果类型，保留既有 call 入口。后台先校验身份，再校验参数，由一个处理者执行。Core 内部使用明确的服务接口。只在提交后发布领域事实。加入诊断时只传方法、阶段和必要的关联字段，不得传 params、事件正文、凭据、配对码、Cookie、工具参数、终端字节或原始异常。高频流使用聚合，不为每次输出追加 RPC。

## 排查问题

- 在可信工作台打开目标主机的「开发者工具」。手机使用同一入口查看脱敏诊断，桌面可按住 Shift 在旁边打开。
- 在“消息”里按方法、关联标识或错误码筛选。点击某行进入调用链，展开任意阶段查看关联标识。同一毫秒内的跨端顺序以父子跨度和业务序号为准。未出现的步骤保持未知。
- 审批先看 approval.requested，再按 approvalId 核对 agent.approve 和 approval.resolved。快照恢复或其他设备作答时可能跨 trace。结果待确认时核对当前会话和待办，不重新发送。工具执行结果另看 tool.finished。
- 在“运行时”查看当前连接、会话、后台订阅及本地插件和面板的消息订阅。耗时统计基于仍保留的已计时阶段，不代表模型处理速度。暂停或隐藏面板停止增量读取。清空只作用于当前视图，历史数据和其他客户端不受影响。
- 验证时使用隔离目录、模拟适配器和回环端口。运行 `pnpm check` 及 `pnpm build:frontend`，核对旧客户端兼容、越权拒绝、停用和断连后的迟到回调、审批竞争以及诊断不追踪自身。

[消息协议](../../protocol/wire-protocol.md#7-消息语义和只读诊断v1-增量) · [面板生命周期](../../adr/ADR-0007-panel-lifecycle.md) · [架构边界](../../architecture/module-boundaries.md)
