# 本机业务插件控制 v1 兼容性评审

2026-12-16 · 已批准本机范围 · 基线 `2b08a467a720f95c8686cb573dee81bd2d1a8a7a`

## 评审结论与决策

已批准**在原有本机管理入口上协商 v1，持久化 task、bot 的启停选择**。仅扩展已授权调用方的参数和返回值。没有新增 RPC 路由、WebSocket 管理权、签名包权限或自动迁移。另一方案是只在内部装配时选择插件，保留现有发行协议，但用户无法自行切换，重启也不会记住选择。

[管理实现](../../server/bootstrap/internal/business-control.ts)已接入本机启动路径。首次安装和无选择文件的旧安装默认双开。远端控制、人员身份目录和命名负责人持久化不在此批准范围。

## 现有入口和复用限制

- [daemon.plugins](../../server/rpc-dispatcher/internal/handlers-system.ts)只接受认证的 Unix CLI，保留这个限制。现有 status 查询的是发行版本。restart、rollback、uninstall 均可能切换代码，不能表示停用。
- [本地工作台代理](../../cli/cmd-daemon/internal/plugin-assets.ts)已有 Bearer 校验的 GET /api/plugins。可由本地代理在既有查询中协商 v1。浏览器现有 POST 只保留重启和回滚，不能转发新的写动作。脚本 URL 仍只用于资产，不透露运行状态。
- [本地插件命令](../../scripts/plugins.mjs)已有严格动作名单。新增 enable 和 disable，先取目标主机状态，再带两个版本标识写入。保留现有错误码和权限检查。
- [节点操作](../../contracts/wire/internal/nodes.ts)和 Agent catalog 都没有业务插件管理能力。前者保持原授权和动作限制，后者只能说明 Agent 适配器可见。客户端隐藏页面不改变主机状态。

## 本机契约

| 方法与操作 | 输入 | 返回与冲突 |
| --- | --- | --- |
| daemon.plugins / status | 不带 businessVersion | 原有 PluginStatus[] 原样返回，旧包与旧工具无需更新 |
| daemon.plugins / status | businessVersion 为数字 1 | 仅 task、bot 项增加 business。包含 version=1、generation 字符串、enabled 布尔值、execution 为 1 或 null。只有启用的 bot 提供执行能力 |
| daemon.plugins / setEnabled | action、businessVersion=1、id 为 task 或 bot、enabled 布尔值、revision、generation 共六项 | 返回协商后的状态列表。revision 比对所选包，generation 比对本机业务选择。重复设置相同值不重启、不换代。过期写先刷新，不自动重试 |

示例请求只用于隔离测试。

```json
{
  "action": "setEnabled",
  "businessVersion": 1,
  "id": "bot",
  "enabled": false,
  "revision": "builtin",
  "generation": "<上次状态查询返回的值>"
}
```

- 不合法字段、未知版本、过期或在途变更按现有管理处理器返回 INVALID_ARGUMENT。非本机管理请求由现有白名单或处理器拒绝。业务执行缺席返回 UNAVAILABLE，新委托不入队。发生超时先复查状态。
- 新客户端访问旧宿主时可能拿到没有 business 的成功响应。显示“旧版宿主，状态未知”，不显示切换按钮。已认证且明确返回 enabled=false 才显示“已停用”。连接失败显示“离线”，过期快照只读。版本无法解析时不接受新的自动委托。旧客户端仍可发原请求，服务端按实际能力拒绝失效动作。
- 远端能力只依据目标主机事实，不借本机能力推断。v1 不向远程新增管理动作。后续需要远端预先发现时，可评审在已授权 node list 的 NodeSnapshot 增加可选 business 字段，只投影版本和有效布尔值，不传管理 generation 或 revision。本次未发布该字段。
- SDK 1、bot protocol 1、task protocol 2 及原签名原文保持。拒绝旧的不兼容 task protocol 1。已安装的 Bot 包仍只替换原 Bot 服务。作业、启动入口和能力租约由可信宿主管理。

## 停用、存储和回退

每主机独立的 config/business-v1.json 只含 version、generation、task、bot。无文件的旧安装默认双开。未知版本或损坏拒绝加载，不能当成首次安装。设置先检查占用与交接证据，再在同目录创建独占临时文件并原子改名。原子改名前失败保留原所有者。文件先同步再改名，改名后同步目录。如果目录同步失败，内存所有者与已改名文件保持一致，明确报告持久化不确定，禁止将同值重试误报为成功。签名包的版本指针和业务选择分开，禁用时卸载仍保持禁用。当前没有长期执行的可验证接管者，统一拒绝不安全停用。

[子进程测试](../../tests/e2e/business-selection.test.ts)覆盖改名前后中断和目录同步失败。实际掉电与文件系统损坏修复尚未实测。旧宿主忽略新文件，可能意外开启作业。有任一项停用时阻止直接降级，保留原配置备份并先安排可验证的交接。恢复旧签名包不回滚主机选择。暂不修改 SQLite 架构或历史任务。

## 执行和人工工作

[内部执行适配器](../../server/bootstrap/internal/execution-port.ts)仅接收会话创建、受限发送、历史及状态核对、会话释放。任务验收留在任务服务，项目操作由 Worker 执行。调用方仍在发送前保存原游标、提示摘要和绑定。任务服务用持久序号确认新轮次，适配器再按会话、轮次 ID 和先后顺序匹配结果，按结束序号读取摘要。并发重复发送被拒绝，超时不重发。完成执行只提供事实，验收仍需人对正确交付版本确认。Worker 回报另按父会话、dispatchId 和 seq 核对。缺失任务授权时保留有绑定的待回报，独立工作仍可完成。

现有 take 是领取证据，bot 是执行者。未领取时显示未分配，有领取记录只显示已人工领取，不能推断当前浏览者就是领取者。命名负责人如需跨设备展示，应使用可选的独立人员标识，旧记录缺失时视为未分配。现有通用 user 作者无法反查人员，不从 Bot、设备名或备注猜测。此候选不写自定义标签或私有资料。

## 验证范围

- [运行时与管理测试](../../tests/unit/server/bootstrap/business-plugins.test.ts)覆盖旧查询兼容、错误版本、过期写、额外字段、真实分派器拒绝 WebSocket、四种组合先热切换再重建运行时、损坏文件、改名失败、挂起发送和 SDK 1 包切换。
- [执行测试](../../tests/unit/server/bootstrap/execution-port.test.ts)覆盖迟到 E1 在 E2 完成前后均不篡改结果、执行占用、重复请求、拒绝派发和不确定结果。[独立协作测试](../../tests/unit/server/bootstrap/standalone-worker.test.ts)使用临时 SQLite 重开服务，验证未挂任务的 Worker 只汇报一次且旧绑定不丢失。
- 仍需完整进程重启、真实授权节点、网络断连、浏览器交互和升级降级测试。运行时重建不等同于重启守护进程。
