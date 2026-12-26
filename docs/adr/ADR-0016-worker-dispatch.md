# ADR-0016 结构化 Worker 的派发与回收

> 适用范围　派发与回报独立于任务看板，旧任务前提见[后续决策第 3 节](ADR-0021-personal-workbench.md#3-决策)。当前规则见[委派](../design/features/worker.md)。

- **状态**: Accepted（部分条款由 [ADR-0021](./ADR-0021-personal-workbench.md) 取代）
- **日期**: 2026-12-15
- **关联决策**: 延续 [ADR-0008](./ADR-0008-session-lifecycle.md)、[ADR-0012](./ADR-0012-bot-conversations.md)
- **2026-12 修订**: Worker 空闲回收与唤醒对前端界面彻底无感化，移除界面保活开关与休眠倒计时。

## 决策

Worker 复用项目 Session。同一 Bot 的不同会话分别协调自己的 Worker。Bot 派发由本机 CLI 带出原会话，服务端按本地连接、来源、当前任务和运行能力校验。具备本机用户权限的程序仍属于受信任客户端。创建来源只作历史记录，不能代替用户授权。沿用单机 SQLite、事件序号与外部续聊标识。普通 PTY 和没有明确父会话的旧记录不推断派发。

Core Worker 服务管理派发、通知状态及并发名额。Server 装配事件订阅、任务检查和通知发送，Task 通过注入的查询检查交付。详情从 Agent 历史按事件边界读取。新请求在调用适配器之前登记，重试使用原 requestId。服务重启核对已提交事件，不能确认的请求不自动重放。通知也在发送前认领。任务切换时保留历史，不给新目标追加旧指令。

可续聊的空闲 Worker 默认两分钟后由后台自动回收子进程内存，下次续派或对话时无感唤醒（前端界面不暴露手动「休眠」或「保活」开关，空闲态统一呈现为「空闲」）。结束工作在工作台收起，保留原聊天与项目。删除 Worker 清理其派发和通知。父会话及 Bot 删除不级联终止工作。

## 升级和回退

停机备份 state.db 及存在的 WAL、SHM，升级时增量补充 sessions.keep_alive、worker_dispatches 与 worker_dispatch_notifications。旧 worker_notifications 继续读取并自然清空，历史轮次不回填。回退前先核实在途派发、保存新数据库快照，旧版无法协调新派发，不可与新版同时写库。恢复备份会失去备份后的记录。
