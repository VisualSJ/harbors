# ADR-0016 结构化 Worker 的派发与回收

> 适用范围　派发与回报独立于任务看板，旧任务前提见[后续决策第 3 节](ADR-0021-personal-workbench.md#3-决策)。当前规则见[委派](../design/features/worker.md)。

- **状态**: Accepted（部分条款由 [ADR-0021](./ADR-0021-personal-workbench.md) 取代）
- **日期**: 2026-12-15
- **关联决策**: 延续 [ADR-0008](./ADR-0008-session-lifecycle.md)、[ADR-0012](./ADR-0012-bot-conversations.md)
- **2026-12 修订**: Worker 空闲回收与唤醒对前端界面彻底无感化，移除界面保活开关与休眠倒计时。

## 决策

Worker 复用项目 Session。Bot 派发默认按当前父会话隔离视图，同时支持同一 `HARBOR_BOT_ID` 通过 `--scope bot` 跨对话发现并复用/归档当前无在途未结派发单的自有 Worker。Bot 派发由本机 CLI 带出原会话，服务端按本地连接、来源、当前任务和运行能力校验。具备本机用户权限的程序仍属于受信任客户端。父会话绑有 Task 时自动向同机子 Worker 注入 `HARBOR_TASK_ID` 并授予该绑定任务的只读可见性（`harbor task current / get / list`），子 Worker 仍严禁修改任务状态、排期、删除或自验收。沿用单机 SQLite、事件序号与外部续聊标识。普通 PTY 和没有明确父会话的旧记录不推断派发。

Core Worker 服务管理派发、通知状态、超时看门狗及并发名额。Server 装配事件订阅、批量合并唤醒（300ms 窗口，忙碌期积压通知按[事件契约](../protocol/agent-event-schema.md)分批投递）和栅栏等待（`harbor worker wait --dispatch id1,id2 | --all`）。`worker.read` 聚合派发区间内跨轮次回复，默认按 32,768 个 UTF-16 码元保留头尾摘要并支持 `--offset` / `--limit` 分页读取，附带结构化 `failureReason`（`timeout | approval_timeout | daemon_restart | interrupted | execution_error | null`）与可选的读取时工作区快照 `changedFiles`。分页、等待和快照的边界见[Worker 协议](../protocol/wire-protocol.md#worker-与一跳-bot-委派记录)。新请求在调用适配器之前登记，重试使用原 requestId。执行看门狗对连续 15 分钟无输出心跳的运行态子派发单自动中断并收口为 `failed (timeout)`（交互式 `waiting_approval` 期间暂停计时；无人值守自动任务卡审批满 30 分钟收口为 `approval_timeout`）。服务重启时若外部 `process-host` 子进程存活则重连恢复 `running`；一旦确认子进程已死，统一收口为终态 `failed (daemon_restart)` 并写入 `finished_at_ms` 释放槽位、通知父会话（仅 Wire 协议保留 `"uncertain"` 兼容历史记录与远端离线待核实）。

可续聊的空闲 Worker 与跨机受委派子会话统一在两分钟空闲后由后台自动回收子进程内存并转入 `dormant`（含已完结 `error` 态子 Worker），下次续派或对话时无感唤醒；处于 `dormant` 静置满 24 小时的历史已完结受管子 Worker 由后台自动归档（`management: "archived"`）。对父会话执行中断/停止将级联中断名下全部在途子派发单；父会话归档或删除时自动级联归档名下无活跃派发单的子 Worker（保留聊天历史，若绑定了干净且无独有未合入提交的 `--worktree` 临时目录则自动清理）。删除子 Worker 清理其派发和通知。

### 2026-12-26 修订 · 停止范围和工作树归属

父会话身份只限定可操作范围。为避免一次漏参中断并行工作，只有明确指定 `--all` 才能全停。单项和全部互斥，错误请求不触发中断或撤销通知。

[工作树服务](../../core/workspace/internal/workspace-service.ts)可借用已有的 `--branch`。工作树管理权和分支所有权分别记录，创建新分支时持久化 `branchCreated: true`。归档和创建失败回滚共用清理逻辑。只对确由本次创建且仍由该工作树检出的分支尝试 `git branch -d`，保留借用分支和缺少标记的旧记录。`removed` 只表示工作树已移除或不存在。

清理需确认目录属于受管根下的关联工作树，未注册为独立项目且没有其他未归档会话引用。暂存、未暂存、未跟踪或子模块改动阻止清理，忽略文件不阻止清理。工作树提交必须仍等于创建基线，或已是原仓库当前 `HEAD` 的祖先。此判断不查询 PR 状态，压缩合并后可能保留工作树。

## 升级和回退

停机备份 state.db 及存在的 WAL、SHM，升级时增量补充 sessions.keep_alive、worker_dispatches 与 worker_dispatch_notifications。旧 worker_notifications 继续读取并自然清空，历史轮次不回填。回退前先核实在途派发、保存新数据库快照，旧版无法协调新派发，不可与新版同时写库。恢复备份会失去备份后的记录。
