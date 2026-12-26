# T-015 跨机续派恢复与模块协作验收

- **状态**：`Archived` · 2026-12-21 · 基线 `b5ff81ef` · [需求池](../backlog.md)
- **现行文档**：[模块职责与测试](../../architecture/module-responsibilities.md)、[Worker 委派](../../design/features/worker.md)

## 范围

复用[已有模块职责](../../architecture/module-responsibilities.md)。同一子会话可接受多次独立委派。若目标已经执行续派而回执丢失，父侧必须能识别这一轮。保留现有操作入口和 Worker 名称。本机与跨机针对同一目标配置采用相同决策。其余路径补行为验证，不做目录重排。

## 验收条件

| 操作与故障 | 需要观察的结果 |
| --- | --- |
| 首次派发已结束，同一子会话续派，目标执行后回执丢失 | 本轮与上一轮可区分。重连先核实，改变 RPC 编号重试同一业务请求，远端只执行一次，本轮结果只送达原父会话 |
| 本机与跨机委派使用相同的目标 Bot 和主机默认输入 | 选用相同运行配置，核对实际启动参数。已有会话续派保留人工修改 |
| 重复启动同一任务、停用任务扩展 | 核对实际首条指令次数和独立的 Worker 回报送达 |
| 撤销已信任的任务创建端 | 下一期仍按计划执行，另查旧受限关系的迁移边界 |
| 页面关闭、重新连接及视图卸载 | 核对后台继续、草稿和队列分别恢复、视图资源释放与持久会话保留 |

按[测试规范](../../guides/contributing/testability.md)分别记录自动化、模拟与未覆盖范围。通过标准以最终副作用为准，返回相同编号不足以证明只执行一次。

## 验收结果

实现提交 `f3a3ea7d`，协议见[Worker 与一跳 Bot 委派](../../protocol/wire-protocol.md)。续派发送前增加一次只读查询，使用已有游标与派发记录，无新增协议字段或数据库迁移。

- 两个隔离 Daemon 真实配对，在远端执行后丢弃回执。同请求重试，模拟 Agent 的执行次数从修复前的两次降为一次。另验并发重复、重启保留、旧结果和配置事件不结清本轮、原父会话收到一次回报。
- 本机与跨机复用目标 Bot 配置决策，对照实际启动参数。重复任务启动只执行一次，停用 Task 后仍能回报。直接触发任务授权撤销处理后，推进时钟，下一期创建会话并调用模拟 Agent。设备管理入口由独立安全测试覆盖。
- happy-dom 卸载视图并断开真实 WebSocket，隔离 Daemon 继续工作。重连后原会话保留，草稿和服务端队列分别恢复。
- RD 报告架构检查、前端构建和全量门禁通过（990 条回归、5 条零外发、145 条安全测试）。在实现提交上独立复跑 7 个文件、35 条定向测试全部通过。未覆盖新旧版本混合部署、原厂模型、实体手机与真实浏览器。

复现使用 pnpm 10.34.5，在仓库根目录执行。

```bash
pnpm build:backend
pnpm exec vitest run tests/e2e/bot-delegation.test.ts session-reconnect personal-automation roaming-tasks worker-config-isolation node-resources tests/unit/core/worker/recovery.test.ts --maxWorkers=1
```
