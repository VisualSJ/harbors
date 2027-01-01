# 统一 Agent 事件模型与双轨适配规范 (AgentEvent Schema)

本文定义 Harbors 第 3 层“识别 Agent 并提供原生 Agent App 体验”的统一事件契约（对应源码 `contracts/events/` 与 `agent-adapters/`，背景决策见 [ADR-0003](../adr/ADR-0003-dual-track-agent-runtime.md)）。

---

## 1. 双轨运行模式语义

每个受管会话（`Session`）在协议层都具备明确的 `agentMode`：

| 模式 | `agentMode` 值 | 数据来源 | 前端能力级别 |
| :--- | :--- | :--- | :--- |
| **结构化原生模式** | `structured` | 具体 Agent Adapter 直接对接 CLI 的 `stream-json` / JSONL-RPC / ACP / SDK 与本地 Transcript | **完整原生体验**：流式聊天气泡、Thinking 折叠、Tool Call 卡片、行内审批按钮、Token 用量统计、可从第二栏切换到独立终端 |
| **终端感知模式** | `pty` | `process-detector` 进程探测 + `hook-bridge` Hook 信号 + 轻量静默/状态探测 | **增强终端体验**：完整 `xterm.js` 终端 + 侧边栏 Agent 图标/状态灯（运行中 / 等待审批 / 空闲）+ 桌面通知 |
| **普通 Shell 模式** | `none` | 纯 PTY 终端（未检测到任何已知 Agent） | 单会话终端视图，第二栏可切换终端 |

> 当用户在 `none` 模式的普通终端中手动运行 `claude` 或 `codex` 时，服务端检测到进程/Hook 后自动发出 `agent.detected` 事件，将前端该会话无缝升级为 `pty` 感知态；当该 Agent 退出回到 Shell 时自动回落为 `none`。

---

## 2. 标准 `AgentEvent` 契约定义

已持久化的会话事件使用 `AgentEventEnvelope`，包含会话内递增的 `seq`、Unix 毫秒时间 `timestampMs`、`sessionId`、`workspaceId` 和 `event`。下表由[联合类型](../../contracts/events/internal/agent-events.ts)生成，运行 `node scripts/agent-event-table.mjs --write` 更新。`?` 表示旧记录可以缺少该字段。

<!-- AgentEvent -->
| 事件 | 字段 |
| --- | --- |
| `agent.detected` | `attachmentCapabilities?: SessionAttachmentCapabilities`、`agentKind: AgentKind`、`mode: 'structured' \| 'pty'`、`confidence: number`、`detectedBy: 'adapter' \| 'process' \| 'hook'` |
| `agent.exited` | `agentKind: AgentKind`、`exitCode: number \| null`、`confirmed: boolean` |
| `session.status` | `agentSwitch?: { readonly from: AgentKind; readonly to: AgentKind }`、`status: AgentStatus`、`reason?: string`、`retry?: AgentTurnRetryInfo` |
| `turn.started` | `attachments?: readonly ChatAttachmentMeta[]`、`turnId: TurnId`、`clientMessageId?: string`、`userPrompt?: string`、`workerNotice?: WorkerNotice`、`decisionMessage?: string`、`decisionScope?: readonly string[]` |
| `message.delta` | `card?: AgentQuestionCard`、`answered?: string`、`turnId: TurnId`、`messageId: string`、`role: 'assistant' \| 'thinking' \| 'system'`、`delta: string` |
| `tool.started` | `turnId: TurnId`、`toolCallId: string`、`toolName: string`、`toolKind?: string`、`input: unknown` |
| `tool.finished` | `turnId: TurnId`、`toolCallId: string`、`ok: boolean`、`outputSummary: string`、`subagents?: readonly SubagentUpdate[]`、`durationMs?: number` |
| `approval.requested` | `requestId: RequestId`、`turnId?: TurnId`、`action: string`、`title: string`、`detail: unknown` |
| `approval.resolved` | `requestId: RequestId`、`decision: 'allow' \| 'deny'`、`resolvedBy: 'user' \| 'policy' \| 'timeout'` |
| `turn.finished` | `turnId: TurnId`、`outcome: 'completed' \| 'interrupted' \| 'failed'`、`errorMessage?: string`、`suggestedPrompt?: string`、`usage?: { readonly inputTokens: number, readonly outputTokens: number, readonly cacheReadTokens?: number }` |
| `config.updated` | `options: readonly AgentConfigOption[]` |
| `commands.updated` | `commands: readonly AgentComposerCommand[]` |
| `agent.session_bound` | `externalSessionId: string`、`resumable: boolean`、`title?: string` |
| `quota.updated` | `snapshot: AgentQuotaSnapshot`、`mergeWindows?: boolean` |
<!-- /AgentEvent -->

`turn.started.workerNotice` 兼容单条与批量回报。单条包含 `worker`、`title`、`seq`、`outcome` 与可选 `dispatchId`。[批量发送](../../server/bootstrap/internal/worker-notifications.ts)时，顶层保留第一项供旧客户端读取，`batch` 包含第一项在内的完整列表。新客户端优先遍历非空 `batch`，否则处理顶层一次。例如 A、B 合并后，顶层为 A，列表为 `[A, B]`，只处理两项。[校验和发送](../../contracts/events/internal/event-shape.ts)共用每批最多 32 项的限制，剩余通知等待下一窗口。[回执恢复](../../core/worker/internal/outbox.ts)按 `dispatchId` 和 `seq` 匹配顶层或批内条目。

`quota.updated` 是主机级瞬态快照，在入库前拦截，不进入 `agent_events` 或会话回放。`mergeWindows: true` 按窗口 ID 增量合并。恢复配置和命令时，在同一序号上限内分别取最近有效的 `config.updated` 和 `commands.updated`，无记录时使用空列表。历史校验器拒绝未知类型和损坏记录，客户端按分页游标继续读取并标示缺口，不能据此补发操作。

---

## 3. 存活语义与安全铁律

借鉴 Orca 编排引擎在多 Agent 实战中沉淀的教训，所有适配器与编排逻辑必须遵守：
1. **严格区分“确认退出”与“失联/不可验证”**：只有实际收到子进程 `waitpid` 退出信号才允许将 `agent.exited.confirmed` 设为 `true`；超时、沉默或连接中断只能报告状态不可验证，**严禁自动重发写操作或重复拉起第二个 Agent**。
2. **适配器幂等归一化**：进程探测和 Hook 重复捕获审批或工具事件时，按会话内的请求或工具调用标识识别同一操作。已入库事件按 `sessionId` 和 `seq` 合并回放。连续两次 `message.delta` 的文本可以相同，禁止按正文去重。适配器按字节流增量解码 UTF-8，完整行再解析为事件。

3. **唤醒后的标识隔离与限流退避重试**。部分 CLI 会在新进程中重新从 1 计数。Supervisor 给续聊进程的轮次和审批标识加入本次执行的唯一前缀。客户端按原样回传事件中的 `requestId`，由当前句柄映射回适配器的局部标识，避免旧审批作用于新请求。结构化会话遇到瞬态 `429` / 速率限流 / 服务过载（且非账单硬限额或 `> 3 min` 长周期耗尽）导致 `turn.finished(failed)` 时，Supervisor 拦截中间失败事件并在原轮次内按官方重置时间（`+ 1.5s` 余量）或递增抖动阶梯最多自动退避重试 4 次，通过 `session.status`（`status: 'running'`，附带可选 `retry` 倒计时信息）通知工作台，等待期随时响应中断取消；重试在无实质进展时重发原始输入，已有工具调用或助手输出时发送续跑指令并将事件归并回原 `turnId`，不生成重复用户气泡。当轮次最终以 `failed` 落定时，会话进入 `status: 'error'`（侧栏亮红点提示待处理，同时保留在线或可恢复会话的 `send` / `configure` / `archive` 能力，发下一轮时自动唤醒恢复）。


### Codex 分代对话驱动（`app-server` 常驻双向协议与 `legacy-exec` 向下兼容）

Codex 适配器按本机 CLI 版本将协议驱动物理拆分为两套独立实现：
- **现代主力驱动（`>=0.110.0`，[`drivers/app-server/session.ts`](../../agent-adapters/codex-adapter/internal/drivers/app-server/session.ts)）**：启动常驻 `codex app-server --listen stdio://` 双向 JSON-RPC 连接，不再拼接已弃用的 `-c` 命令行覆盖参数。握手后通过 `model/list` 动态拉取模型与推理档位（合并本地 `models_cache.json` 兜底），通过 `thread/start` 或 `thread/resume` 绑定线程，按轮调用 `turn/start` 并在运行期支持 `setConfigOption` 动态调整 `model / thought_level / mode`、`turn/interrupt` 精确中断当前轮次、原厂交互式权限审批（`item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval`）及原厂交互提问（`item/tool/requestUserInput` → `waiting_input`）。[后台记忆抽取](../../server/bootstrap/internal/evolution-runner.ts)的 `replyOnly` 路径使用 `ephemeral: true` 与只读 `readOnly` 沙箱策略，禁止任何工具与审批调用。
- **旧版兼容驱动（`<0.110.0` 或 `app-server` 子命令不可用时自动降级，[`drivers/legacy-exec/exec-session.ts`](../../agent-adapters/codex-adapter/internal/drivers/legacy-exec/exec-session.ts)）**：保留按轮 `codex exec --json -` 与 `codex exec resume --json -- <threadId> -` 单轮子进程模式。Bot 专属无 Git 目录仅在首次执行和续聊时附加 `--skip-git-repo-check`，`replyOnly` 路径同样采用临时只读执行并关闭 shell 工具、插件和记忆。详见 [Codex 非交互模式](https://developers.openai.com/codex/noninteractive/)。

工作台只在用户选择导入历史时请求外部会话列表。Codex 适配器按修改时间选择最近 40 个候选文件，每个文件最多读取前 30 行且不超过 256 KiB。只展示能核对项目目录和线程 UUID 的条目。边界处不完整的行会被忽略。缺失标题时展示线程 UUID 前八位。此限制仅影响本机 CLI 历史发现，已存入 Harbors 的消息仍按会话分页读取。


## 本地查阅与实时待办

工作台按 [分页协议](./wire-protocol.md#6-历史页与实时流) 读取本地历史。事件保存成功后，授权客户端接收轻量 Session 更新，订阅了相应 Session 的客户端再接收 AgentEvent 正文。列表上的 pendingApprovalCount 仅表示此刻有效的待办。审批按钮由实时订阅快照、后续事件和后台能力共同决定，历史里的 approval.requested 只供查阅。approval.resolved 会消除相应实时待办。恢复时不重放任何操作。

同一轮的大消息、工具及审批可以跨页。客户端按 turnId、messageId、toolCallId 和 requestId 归并，先拼接已保存的片段，再接续实时事件。坏行和缺号只影响覆盖该序号的区间，历史不会覆盖当前运行状态、当前配置或外部绑定。
