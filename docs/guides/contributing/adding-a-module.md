# 开发指南：新增逻辑模块与新增 Agent 适配器

本指南给出在严格分层隔离与单向 DAG 约束下，新增任意逻辑模块或新增一个 AI Agent CLI 适配器的标准操作清单。

---

## 1. 新增任意逻辑模块的标准 Checklist

先区分产品入口和代码模块。增加适配器可以沿用 [Agents](../../design/features/agents.md)，增加设置项可以沿用[设置](../../design/features/settings.md)。涉及新增或调整用户入口时，先按[功能地图](../../design/information-architecture.md)确定归属，再按[维护细则](documentation-rules.md#4-设计文档维护细则)同步设计和验收。

1. **确定归属层级**
   - 先按[模块职责与粒度](../../architecture/module-responsibilities.md)说明谁决定变更、谁保存状态、谁验证结果。已有模块能承担时优先在其内部实现。
   - 对照 [module-boundaries.md](../../architecture/module-boundaries.md) 确认该模块属于哪一个顶层隔离目录（`contracts` / `pty` / `agent-adapters` / `hub` / `core` / `server` / `cli` / `frontend`）。
   - 明确每项决定的归属。具有独立变更规则、生命周期或可替换边界，并能说明对外契约时再拆分。
2. **按标准骨架创建文件夹**
   ```text
   <layer>/<module-name>/
   ├── index.ts          # 唯一对外出口，只导出最小公有 API
   ├── types.ts          # （可选）模块内或对外类型定义
   └── internal/         # 所有私有实现文件

   tests/unit/<layer>/<module-name>/  # 独立单元测试
   ```
3. **严格遵守依赖方向**
   - **禁止**引入被层级矩阵禁止的其他顶层目录；
   - **禁止**引入同层级中的兄弟平铺模块（除非目标模块位于明确更低的内部 Level）；
   - **禁止**穿透其他模块的 `internal/` 目录，只允许从其根 `index.ts` 导入；
   - **禁止**制造任何直接或间接循环依赖。
4. **更新边界规则与文档**
   - 若引入新的命名模式或层级 Level，同步更新 `.dependency-cruiser.cjs`；
   - 同步更新 [module-boundaries.md](../../architecture/module-boundaries.md) 中的模块列表。
5. **检查[模块可测试性](testability.md)**
   - 说明规则如何独立验证、服务如何装配依赖、持有资源如何释放。为异步操作说明完成条件及失败观察入口。
   - 按[行为与测试归属](testability.md#8-按行为确定测试归属)指出状态归属、公开入口、调用方和失败恢复责任，分别选择模块内及跨模块验证。
   - 区分测试环境、前置数据和业务断言，确认生产模块不依赖测试设施。
6. **运行门禁验证**
   - 执行类型检查（`tsc -b`）、依赖边界检查（`dependency-cruiser`）与该模块单元测试。

---

## 2. 新增一个 AI Agent CLI 适配器的标准流程

1. **确认事件契约**。优先复用 [AgentEvent](../../protocol/agent-event-schema.md)。仅为跨引擎通用能力扩展契约。厂商协议转换留在各自的适配器内。
2. **声明插件**。按[插件指南](agent-plugin-system.md)准备 `adapter.json`。有代码的插件提供可加载的 JavaScript 入口并导出 `createAdapter(ctx)`。零代码 ACP 插件依赖目标主机已安装的 ACP 实现。
3. **检查依赖**。仓库内各适配器互相隔离，不直接依赖 PTY。外部插件通过宿主上下文使用能力，禁止导入 `@harbor/*`。终端识别与结构化会话注册分别验证。
4. **安装到目标主机**。用 `harbor agent validate <dir>` 静态检查，再打包安装或显式链接开发目录。编译宿主不会注册插件。通过 `agent.catalog` 确认加载结果，另查原厂 CLI 是否就绪。
5. **验证生命周期**。覆盖空目录、安装、升级、卸载和同 ID 补装。检查旧会话历史可读、在途会话能完成、下一次启动采用已安装版本。用标准事件验证聊天、工具和审批界面。

## 3. 接入内置工作区工具

先按[界面框架设计规范](../../architecture/ui-framework.md)选择标准集合、局部定制或完整定制。功能与对象的声明方式见[插件边界](../../architecture/plugin-boundaries.md)。以下步骤适用于需要接入工作区面板的工具。

参照[内置工作台插件边界](../../architecture/module-boundaries.md#内置工作台插件)和[工作台消息接入](messages-and-diagnostics.md)。

1. 在独立的 `frontend/feature-*/` 模块导出接收绑定资源 ID 的 React 面板。通过对应 `state-*/index.ts` 请求数据。把订阅、请求结果和清理函数放在面板生命周期内。
2. 在 `frontend/main.tsx` 的清单声明稳定的 `WorkbenchPlugin` 对象。`panels` 中每项声明 `id`、`kind`、`commandId`、`menu` 和按需加载函数 `load`。在加载器中把 `PanelContext.resource`、`visible`、`focused` 等映射为业务组件属性。类型为 `workspace` 的面板绑定项目，`structured` 和 `pty` 面板绑定会话。菜单标签使用双语 key。
3. 在插件 `activate(scope)` 中可用 `scope.onFact` 观察本地变更，用 `scope.onDispose` 登记插件清理。每次加载有独立的 `load(scope)` 清理范围，React 组件的副作用使用自身 effect 清理。清理按逆序执行，避免在模块顶层创建计时器和订阅。移除清单条目并重新构建可撤销接入。
4. 在 `tests/unit/frontend/workbench` 核对命令归属、重启和加载失败行为。在 feature 内测试工作区切换与卸载后的迟到结果。按[测试策略](./testing-strategy.md)检查真实入口和后台会话连续性。

### 面板生命周期检查表

[ADR-0007](../../adr/ADR-0007-panel-lifecycle.md) 规定工作台级生命周期。接入时按下表核对。

| 时机 | 插件作者责任 |
| --- | --- |
| 注册 | 在组合根声明定义、命令及入口，按本次启用归属释放资源 |
| 创建 | 仅使用实例绑定的 workspaceId 和 sessionId 请求、输入或审批；处理迟到的回调 |
| 隐藏与移动 | 保留组件和草稿，隐藏或未聚焦时禁止抢焦点，隐藏终端跳过尺寸同步 |
| 关闭与停用 | 清理本实例订阅、计时器和观察器；仅在需要时 detach，禁止主动终止后台 Session |
| 恢复 | 只接受经当前连接核验的资源引用，禁止在挂载中自动创建会话 |

### 界面验收

先按[界面框架设计规范](../../architecture/ui-framework.md)与[工作台](../../design/workbench.md)确认功能导航、资源浏览器、单视图主工作区和返回路径，再用[验收清单](../../design/checklist.md)检查受影响的路径：

- 主工作区始终保持单一内容视图（无顶部多会话标签栏、无内置 Diff 面板、无工作区左右分屏）。在资源浏览器切换会话或返回对象主页时，核对未发送草稿与运行中后台会话均完整保留。
- 桌面宽屏（`> 960px`）拖动资源浏览器分隔条可调宽，双击恢复默认宽度，键盘左右方向键每次微调 `12px`；顶栏左侧用一个侧栏按钮切换专注模式，同时隐藏或恢复前两栏，保持栏宽偏好。窄屏（`≤ 960px`）由顶栏左上角单一按钮呼出「左功能轨 + 右资源浏览器」双列同屏抽屉。
- 切换视图或关闭页面只释放本地前端实例，不终止后台会话。资源浏览器中的会话管理入口按服务端实时能力提供停止、归档和恢复；永久删除仅对已归档项开放并须二次确认（验收时仅使用隔离临时会话）。

## 接入会话运行时

1. 在 Core 的 `SessionTypeDefinition` 声明创建用途允许的运行方式。由 `server/bootstrap` 把类型清单注入 Session Service，调用 `registerRuntime` 绑定 `SessionRuntime`。类型和执行方式集合由 contracts 约束。新增实现须先评估数据库迁移及 v1 兼容。
2. 用 `isLive` 和 `hasPending` 报告实际执行所有权与在途启动。卸载必须检查释放函数返回值，冲突时保留驱动。浏览器不参与注册。前端插件停用只释放其视图。
3. 在执行器发消息、审批与唤醒期间用 `withRuntimeUse` 保护同一 ID。管理命令走服务层独占检查，运行时不得递归发起相同管理命令。未确认成功的休眠保留句柄，旧回调按句柄身份丢弃。
4. 适配器仅声明真正支持的 `supportsResume`、`supportsInterrupt` 和 `supportsConfig`。唤醒必须同时存在外部 ID、会话绑定和续聊能力。配置在休眠时依据清单判断，在线时核对实际句柄。
5. 按[通信协议](../../protocol/wire-protocol.md)校验能力和事件。用临时库验证重启、并发与失败，不能用真实用户会话做破坏性测试。
