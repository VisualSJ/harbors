# 业务插件控制协议规范 (v1)

本文定义本机 `daemon.plugins` 对业务插件（`task`、`bot`）的启停控制契约、本地配置持久化格式与内部执行适配边界（基线实现见 [business-control.ts](../../server/bootstrap/internal/business-control.ts)，架构背景见 [ADR-0017](../adr/ADR-0017-business-plugin-boundaries.md) 与[业务插件阶段实施归档](../roadmap/archive/2026-12-business-plugins.md)）。

---

## 1. 适用范围与入口约束

目标主机在已认证的管理入口协商 `businessVersion: 1`，持久化 `task`、`bot` 的启停选择。首次安装和无选择文件的旧安装默认双开。手机、电脑与人工 CLI 使用相同的版本及冲突校验。受管进程不能自行启停插件。

- `daemon.plugins` 的 `status` 查询内置业务模块（`task`、`bot`）的版本与启用状态（固定 `revision: "builtin"`；详见 [ADR-0023](../adr/ADR-0023-agent-plugin-packaging-and-hot-update.md)）。
- 具备管理权限的完整工作台通过已认证的目标主机 `daemon.plugins` 管理入口提交 `setEnabled`（旧 `/api/plugins` 动态脚本路由与 `scripts/plugins.mjs` 已随 [ADR-0023](../adr/ADR-0023-agent-plugin-packaging-and-hot-update.md) 退役）。
- 本机 CLI 用 `harbor daemon modules status` 查询，`harbor daemon modules enable task` 和 `harbor daemon modules disable task` 切换 Task。降级前用 `harbor daemon modules check-downgrade` 核对。见[命令入口](../../cli/cmd-daemon/internal/daemon-cmd.ts)。
- 切换启停前先读取目标主机 `status`（`businessVersion: 1`），再携带 `revision` 与 `generation` 两个版本标识发起 CAS 写入，保留既有错误码和权限检查。
- 跨机管理由目标主机核验本人身份并执行。隐藏本地页面不改变目标主机运行状态。

---

## 2. `daemon.plugins` 目标主机契约

远程工作台先协商 `workbench-management-v1` 通道能力，再以 `businessVersion: 1` 选择业务请求格式。写入时同时校验内置模块标识 `revision` 与启停选择 `generation`。通道能力不授予管理权限。按[入口能力表](../security/permission-matrix.md#入口能力表)核验身份与入口，官方隔离工作台仅可查询受限状态。写入冲突后重新读取目标状态。

| 方法与操作 | 输入 | 返回与冲突 |
| --- | --- | --- |
| `daemon.plugins` / `status` | 不带 `businessVersion` | 返回兼容旧客户端的 `PluginStatus[]`，历史状态行不提供可切换的业务能力 |
| `daemon.plugins` / `status` | `businessVersion: 1` | 仅 `task`、`bot` 项增加 `business`：`{ version: 1, generation: string, enabled: boolean, execution: 1 \| null }`。只有启用的 `bot` 提供执行能力 |
| `daemon.plugins` / `setEnabled` | `action`、`businessVersion: 1`、`id`（`task` \| `bot`）、`enabled`、`revision`、`generation` 共六项 | 返回协商后的状态列表。`revision` 必须匹配 `builtin`，`generation` 比对本机业务选择。重复设置相同值不重启、不换代；过期写先刷新，不自动重试 |

请求示例（由本人从可信工作台或目标主机 CLI 发起）：

```json
{
  "action": "setEnabled",
  "businessVersion": 1,
  "id": "bot",
  "enabled": false,
  "revision": "builtin",
  "generation": "<上次状态查询返回的 generation>"
}
```

### 兼容性与错误语义

- 不合法字段、未知版本、过期世代或在途变更返回 `INVALID_ARGUMENT`；未经认证或来自受管进程的管理请求由现有白名单或处理器拒绝；业务执行能力缺席返回 `UNAVAILABLE`，新委托不入队；发生超时须先复查状态。
- 新客户端访问旧宿主拿到无 `business` 字段的成功响应时，展示“旧版宿主，状态未知”且不展示切换按钮；仅已认证且明确返回 `enabled: false` 才展示“已停用”；连接失败展示“离线”，过期快照只读。版本无法解析时不接受新的自动委托。
- 远端插件能力只依据目标主机事实，不借当前主机推断。
- 当前宿主管理内置 Bot 和 Task 的状态与启停。旧版签名业务包、版本指针与卸载流程仅见[历史归档](../roadmap/archive/2026-12-business-plugins.md)。Agent 适配器单独管理。

---

## 3. 本地持久化存储与回退保护

每台主机独立的 `config/business-v1.json` 仅包含 `version`、`generation`、`task`、`bot` 四个字段：

- 无该文件的旧安装默认双开；遇到未知 `version` 或文件损坏时**拒绝加载**，不得当成首次安装静默双开。
- 写入前先检查执行占用与交接证据，在同目录创建独占临时文件，先 `fsync` 文件再原子 `rename`，改名后再同步父目录。原子改名前失败保留原所有者；若目录同步失败，内存所有者与已改名文件保持一致并明确报告持久化不确定，禁止将同值重试误报为成功。
- 存在未结派发、待核实回报等无法安全交接的工作时拒绝停用。原有数据和启停选择保持不变。
- 旧版宿主会忽略 `business-v1.json` 并可能意外开启后台作业：存在任一插件停用时阻止直接降级，保留原配置备份并先安排可验证交接。

---

## 4. 内部能力隔离与独立作业边界

- [业务插件组合器](../../server/bootstrap/internal/business-plugins.ts) 将 `task` 与 `bot` 作为源码与生命周期分别隔离的业务能力装配。自动开聊取决于执行主机的能力。
  - `task` 提供 `task.manage` 能力，维护本机个人漫游任务账本、HLC 增量合并及个人定时/循环待办 `scheduler` 作业；即使停用 `bot`，个人任务创建、流转、备注、归档、跨主力机账本同步与回滚以及个人待办的循环提醒仍完整可用。
  - `bot` 提供 `bot.execute` 能力并独占 Worker 结果通知 `reports` 作业；即使远端纯计算服务器停用了 `task` 插件，其 Bot 对话、同机项目 Worker、一跳 Bot 委派与持久终端仍完整可用，且依然支持被主控台上的任务卡跨机绑定为活书签或通过确定性 `reservedSessionId` 跨机指派启动普通原生对话。
- 每次启用 Task 都有独立的同步周期。停用时取消待发同步，旧请求返回后不得写账本、更新时钟偏差、继续分页或向其他节点传播。重新启用后从当前版本向量重新同步。
- 工作台依据本机插件状态清空或重新加载本机 Bot 目录，丢弃旧连接和停用前的迟到结果。远端候选按各自的工作台连接和目录筛选，实际启动仍由目标主机校验。
- Worker 回报按父会话、`dispatchId` 和 `seq` 独立核对去重，与 `task` 插件状态无关。

---

| 运行条件 | 验收结果 |
| --- | --- |
| 本机两项均停用 | 重启后可打开项目、使用已安装且就绪的 Agent、操作终端 |
| 本机仅启用 task | 编辑、账本同步和个人待办调度继续，本机 Bot 自动开聊等待 |
| 本机仅启用 bot | Worker 回报和普通委派可用，任务管理不可用 |
| 来源启用 task，目标仅启用 bot，未共享账本 | 来源预留会话号委派，目标无需任务执行器，响应丢失只查状态 |
| 双方共享账本，定时任务指派给对端 Bot | 来源跳过该 Bot 的定时调度。目标提交合并后，由本机调度器检查计划、依赖和 Bot 可用性。可信主机的新账本默认共享，旧账本保留原选择。同步本身不启动待办。见[任务权限](../security/permission-matrix.md) |

## 5. 验证基线

- [同步竞态](../../tests/unit/server/bootstrap/task-sync.test.ts)、[工作台目录恢复](../../tests/unit/frontend/app-shell/seamless-reconnect.test.tsx)和[双关重启](../../tests/e2e/session-lifecycle.test.ts)分别覆盖旧响应失效、跨主机指派候选与内置会话可用性。
- **存储与进程切换**：[business-selection.test.ts](../../tests/e2e/business-selection.test.ts) 覆盖原子改名前后中断与目录同步失败；[business-plugins.test.ts](../../tests/unit/server/bootstrap/business-plugins.test.ts) 的验收范围应包括旧查询兼容、错误版本、过期写、额外字段、未经认证的管理请求拒绝、四种启停组合独立作业热切换与重建运行时、损坏文件及重新启用后的状态恢复。
- **独立编排与迟到去重**：[standalone-worker.test.ts](../../tests/unit/server/bootstrap/standalone-worker.test.ts) 验证无任务服务安装时 Worker 恢复与回报仍只投递一次且重启不重发。
