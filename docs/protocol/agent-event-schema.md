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

所有服务端推送的 `AgentEvent` 均携带公共信封字段：

```ts
export interface AgentEventEnvelope {
  seq: number            // 会话内严格单调递增序号，用于断线增量重放
  timestampMs: number    // 服务端事件生成时间戳 (Unix ms)
  sessionId: string      // 归属会话 ID
  workspaceId: string    // 归属工作区 ID
  event: AgentEvent
}
```

### 2.1 事件联合类型定义

```ts
export type AgentStatus =
  | 'idle'
  | 'dormant'          // 休眠可续聊：无常驻子进程占用内存，持有有效 externalSessionId，发送即按需唤醒
  | 'running'
  | 'waiting_approval'
  | 'waiting_input'
  | 'error'
  | 'exited'

export type AgentEvent =
  | {
      type: 'agent.detected'
      attachmentCapabilities?: { images: boolean; files: boolean }
      agentKind: string          // 如 'antigravity' | 'codex' | 'claude' | 'acp' | 'generic'
      mode: 'structured' | 'pty'
      confidence: number         // 0.0 ~ 1.0
      detectedBy: 'adapter' | 'process' | 'hook'
    }
  | {
      type: 'agent.session_bound'
      externalSessionId: string  // CLI 侧持久对话线程 ID（如 agy sessionId / codex thread_id / claude session_id）
      resumable: boolean
      title?: string             // 可选语义会话标题（如 ACP session_info_update 推送）
    }
  | {
      type: 'agent.exited'
      agentKind: string
      exitCode: number | null
      confirmed: boolean         // true 表示进程已明确退出；false 表示失联/不可验证
    }
  | {
      type: 'session.status'
      status: AgentStatus
      reason?: string
    }
  | {
      type: 'turn.started'
      attachments?: readonly ChatAttachmentMeta[]
      turnId: string
      userPrompt?: string
    }
  | {
      type: 'message.delta'
      turnId: string
      messageId: string
      role: 'assistant' | 'thinking' | 'system'
      delta: string
    }
  | {
      type: 'tool.started'
      turnId: string
      toolCallId: string
      toolName: string
      toolKind?: string // ACP 原始 kind，旧事件可省略。toolName 仍保留展示标题。
      input: unknown
    }
  | {
      type: 'tool.finished'
      turnId: string
      toolCallId: string
      ok: boolean
      outputSummary: string
      durationMs?: number
    }
  | {
      type: 'approval.requested'
      requestId: string
      turnId?: string
      action: string             // 如 'bash.exec' | 'fs.write' | 'network.fetch'
      title: string
      detail: unknown
    }
  | {
      type: 'approval.resolved'
      requestId: string
      decision: 'allow' | 'deny'
      resolvedBy: 'user' | 'policy' | 'timeout'
    }
  | {
      type: 'turn.finished'
      turnId: string
      outcome: 'completed' | 'interrupted' | 'failed'
      errorMessage?: string
      usage?: {
        inputTokens: number
        outputTokens: number
        cacheReadTokens?: number
      }
    }
  | {
      type: 'quota.updated'          // 瞬态主机级订阅余量快照：由 event-bridge 落库前拦截，不写入 agent_events
      snapshot: AgentQuotaSnapshot
      mergeWindows?: boolean         // true 时按 window.id 与同 agentKind 既有窗口增量合并
    }
```

---

## 3. 存活语义与安全铁律

借鉴 Orca 编排引擎在多 Agent 实战中沉淀的教训，所有适配器与编排逻辑必须遵守：
1. **严格区分“确认退出”与“失联/不可验证”**：只有实际收到子进程 `waitpid` 退出信号才允许将 `agent.exited.confirmed` 设为 `true`；超时、沉默或连接中断只能报告状态不可验证，**严禁自动重发写操作或重复拉起第二个 Agent**。
2. **适配器幂等归一化**：进程探测和 Hook 重复捕获审批或工具事件时，按会话内的请求或工具调用标识识别同一操作。已入库事件按 `sessionId` 和 `seq` 合并回放。连续两次 `message.delta` 的文本可以相同，禁止按正文去重。适配器按字节流增量解码 UTF-8，完整行再解析为事件。

3. **唤醒后的标识隔离**。部分 CLI 会在新进程中重新从 1 计数。Supervisor 给续聊进程的轮次和审批标识加入本次执行的唯一前缀。客户端按原样回传事件中的 `requestId`，由当前句柄映射回适配器的局部标识，避免旧审批作用于新请求。失败的 Turn 保留自身结果，兼容适配器紧接着重复上报的同因错误不会将在线进程标为失败。


### Codex 非交互对话

Bot 会话的专属目录由 Harbors 创建，通常没有 Git 仓库。仅在此类会话首次执行和续聊时附加 `--skip-git-repo-check`。普通项目会话（包括 Bot 调度的项目会话）保留 CLI 目录检查。此选项不改变沙箱和审批设置。

结构化会话从本机 Codex 的 `models_cache.json` 读取可见模型，通过 `config.updated` 提供模型和所选模型支持的推理档位。缓存不可用或指定自定义参数时，不提供动态菜单。空闲时通过 `agent.setConfig` 选择，下一次执行或续聊时传入 `--model` 和 `-c model_reasoning_effort=…`。选择「CLI 默认」会省略对应参数，切换模型时清除不兼容的档位。清单来自本地缓存，实际可用性由 CLI 和账号决定。

结构化 Codex 创建空会话时检查可执行文件，不预先启动等待输入的进程。首次发送使用 `codex exec --json -`，把原始提示词通过标准输入发送一次并结束输入。后续按 `thread.started` 绑定的线程通过 `codex exec resume --json -- <threadId> -` 继续。外部续聊需要本机 CLI 保留相应线程记录。详见 [Codex 非交互模式](https://developers.openai.com/codex/noninteractive/)。

工作台只在用户选择导入历史时请求外部会话列表。Codex 适配器按修改时间选择最近 40 个候选文件，每个文件最多读取前 30 行且不超过 256 KiB。只展示能核对项目目录和线程 UUID 的条目。边界处不完整的行会被忽略。缺失标题时展示线程 UUID 前八位。此限制仅影响本机 CLI 历史发现，已存入 Harbors 的消息仍按会话分页读取。

一次调用对应一个 Turn。适配器保留用户原文，为每轮分配独立 ID，过滤启动提示并合并重复的开始事件。进程关闭后发送一次结束事件，缺失完成标记的异常退出按失败处理。执行中可中断当前轮，不能并发再发一轮。等待输入的系统提示本身不启动 Turn。单轮子进程结束后逻辑会话仍可继续，只有停止或休眠才释放会话句柄。该模式不处理交互式命令行审批，需要交互时使用终端。


## 本地查阅与实时待办

工作台按 [分页协议](./wire-protocol.md#6-历史页与实时流) 读取本地历史。事件保存成功后，授权客户端接收轻量 Session 更新，订阅了相应 Session 的客户端再接收 AgentEvent 正文。列表上的 pendingApprovalCount 仅表示此刻有效的待办。审批按钮由实时订阅快照、后续事件和后台能力共同决定，历史里的 approval.requested 只供查阅。approval.resolved 会消除相应实时待办。恢复时不重放任何操作。

同一轮的大消息、工具及审批可以跨页。客户端按 turnId、messageId、toolCallId 和 requestId 归并，先拼接已保存的片段，再接续实时事件。坏行和缺号只影响覆盖该序号的区间，历史不会覆盖当前运行状态、当前配置或外部绑定。
