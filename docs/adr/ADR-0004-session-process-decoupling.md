# ADR-0004: 解耦持久对话会话与临时子进程，支持无感唤醒、闲置休眠与外部会话导入

- **状态**: Accepted（2026-12 演进补充：界面层将闲置回收与唤醒彻底后台无感化，且项目新建对话默认采用免弹窗懒启动）
- **日期**: 2026-12-12
- **相关文档**: [system-overview.md](../architecture/system-overview.md), [agent-event-schema.md](../protocol/agent-event-schema.md), [wire-protocol.md](../protocol/wire-protocol.md)

## 1. 背景与问题 (Context)

在早期实现中，Harbors 将「对话会话（`SessionRecord`）」与「本地运行时子进程（`ChildProcess` / PTY）」强绑定为一对一生命周期：一旦子进程退出或 Harbor 守护进程重启，所有结构化 Agent 会话都被标记为不可逆的 `exited`（已结束），前端锁死输入框禁止继续发送。

这一模型与真实 Agent CLI 的工作机制存在严重冲突：
1. **对话上下文实际持久化在各 CLI 自身存储中**：
   - `Antigravity (agy acp)` 在 `session/new` 时分配持久 `sessionId`，原生支持 `session/resume`、`session/load`、`session/list` 及实时标题推送（`session_info_update`）；
   - `Codex CLI` 在 `codex exec --json` 首包 `thread.started` 中输出 `thread_id`（落盘于 `~/.codex/sessions`），且 `exec` 模式天然每轮结束即退出子进程，依靠 `codex exec resume <thread_id>` 进行下一轮续聊；
   - `Claude Code` 在 `system/init` 中输出 `session_id`（落盘于 `~/.claude/projects`），支持 `claude --resume <session_id>`。
2. **多会话常驻内存压力**：若每个打开过的历史对话都必须保持长驻子进程才能续聊，几十个工作区会话将消耗大量系统内存。
3. **侧栏标题同质化与外部会话孤岛**：未同步语义标题导致侧栏满屏重名 `antigravity agent`，且用户在终端直接用 CLI 聊过的历史会话无法接入 Harbors。

## 2. 备选方案 (Options Considered)

- **方案 A：维持进程即会话（旧方案），仅提供“复制历史新建会话”**
  - *优点*：实现最简单。
  - *缺点*：丢失 CLI 侧完整上下文记忆；Codex 单轮退出模式无法自然多轮对话；每次重启守护进程侧栏产生大量作废会话。
- **方案 B：重启时一律用 ACP `session/load` 全量拉取重放**
  - *优点*：无需区分本地已有会话与外部导入会话。
  - *缺点*：Harbors SQLite `agent_events` 已经持久化了历史事件流，重调 `session/load` 会导致历史消息翻倍重复；且启动时批量唤醒所有会话会造成进程风暴。
- **方案 C（选定）：解耦持久会话与临时进程，引入 `dormant`（休眠可续聊）态、Single-Flight 按需懒唤醒、配置快照回放、闲置自动休眠与外部会话按需导入**
  - *优点*：历史对话随时点开直接发消息无感续聊；零启动风暴；闲置自动释放内存；同时区分内部唤醒（`resume`，不重放旧消息）与外部导入（`load`，回填完整历史）。
  - *缺点*：需要在 `AgentSupervisor` 中处理并发唤醒互斥、配置回放以及外部会话被删后的优雅降级。

## 3. 决策结论 (Decision)

1. **契约与存储解耦**：
   - `SessionRecord`（及 SQLite `sessions` 表）新增 `externalSessionId: string | null` 与 `resumable: boolean`（支持旧库 `ALTER TABLE` 无损平滑迁移）。
   - `AgentStatus` 新增 `'dormant'`（休眠可续聊）：表示当前无活跃子进程占用内存，但持有有效 `externalSessionId`，前端保持输入框、配置栏完全可用。
   - `AgentEvent` 新增 `agent.session_bound`（携带 `externalSessionId`、`resumable`、可选 `title`），由各适配器在握手、首包或收到 `session_info_update` 时上报。
2. **区分内部唤醒（`resume`）与外部导入（`load`）**：
   - `StructuredAgentSpawnOptions` 新增 `resumeExternalSessionId?: string` 与 `resumeMode?: 'resume' | 'load'`。
   - Harbors 已持久化事件流的 `dormant` 会话被唤醒时使用 `resumeMode: 'resume'`（如 `agy acp` 的 `session/resume`、`codex exec resume <thread_id>`、`claude --resume <session_id>`），不重复写入历史轮次。
   - 通过 `agent.listExternal` / `agent.importExternal` 导入外部 CLI 会话时使用 `resumeMode: 'load'`（如 `agy acp` 的 `session/load` 将历史 `user_message_chunk` / `tool_call` / `agent_message_chunk` 重建进 Harbors SQLite）。
3. **五大工程护栏**：
   - **Single-Flight 唤醒锁**：`AgentSupervisor` 对同一 `sessionId` 的并发 `sendTurn` / `setConfigOption` 共享同一个唤醒 Promise，杜绝双进程踩踏同一 `externalSessionId`。
   - **配置快照自动回放**：新进程唤醒后自动从该会话最近一次 `config.updated` 事件恢复用户选定的模型、思考强度与安全审核模式。
   - **外部会话失效优雅降级**：若 CLI 报错外部会话不存在或已过期，自动将该会话降级为 `exited`（`resumable: false`）并返回明确错误提示。
   - **纯 PTY 终端边界**：无 `externalSessionId` 的纯 Shell 终端（`agentMode: 'none'`）在守护进程重启后如实标记为 `exited`，绝不伪造 Shell 内核态。
   - **闲置进程自动休眠（Idle Reaper）、免弹窗懒启动与界面彻底无感化**：
     - 空闲超时的长驻结构化进程由后台自动转入 `dormant` 释放内存，下次发消息时按需无感唤醒；项目或 Bot 下点击「新建对话」均免弹窗直接创建空白 `dormant` 结构化会话（底栏可直接前置切换引擎与模型），在用户发送首条消息时才真正拉起子进程，首轮提问或 `session_info_update` 自动生成语义标题。
     - **界面层隐藏内部进程驻留细节**：前端不暴露手动「休眠」或「保活」按钮，也不区分“进程驻留内存（`idle`）”与“进程已回收（`dormant`）”；用户界面统一呈现为直觉四态：**`待处理`**、**`运行中`**、**`空闲`**、**`已结束（只读）`**。外部会话扫描（`agent.listExternal`）仅在用户主动点开「接续本机 CLI 会话」时按需触发一次，平时切换项目或新建对话保持零后台扫盘。

## 4. 影响与代价 (Consequences)

- **正向收益**：彻底消除结构化 Agent 的“死会话”体验，完美兼容 `Antigravity`、`Codex`、`Claude` 各自会话机制，并显著降低多会话常驻内存。
- **已知代价与风险**：唤醒休眠会话的首轮发送会有约 0.5～2 秒的协议握手延迟。
- **缓解措施 / 门禁**：
  - 单元测试覆盖 SQLite 旧库迁移、Single-Flight 并发唤醒锁、配置回放、失效降级与闲置休眠计时器；
  - 依赖巡航（`pnpm check:arch`）确保各 CLI 恢复细节 100% 隔离在 `agent-adapters/*-adapter/` 内，`core/` 零具体协议耦合。
