// @vitest-environment happy-dom
import { act, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  createHarborError,
  createTrace,
  decodeJsonPayload,
  encodeJsonFrame,
  err,
  FRAME_KIND,
  FrameDecoder,
  hostKey,
  MAX_SESSION_TITLE_LENGTH,
  ok,
  RPC_METHOD,
  TaskCommandSchema,
  truncateUtf16Safe,
  type BotRecord,
  type Result,
  type RpcRequest,
  type RpcResponse,
  type SessionRecord
} from '@harbor/contracts'
import { createTaskService } from '../../../../core/dist/index.js'
import { taskPlugin } from '../../../../frontend/feature-task/index.js'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { useBotsStore } from '../../../../frontend/state-bots/index.js'
import { useTerminalsStore } from '../../../../frontend/state-terminals/index.js'

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

it.each([false, true])('dispatches a 152-char Chinese+Emoji subtask to a remote Peer Bot via real protocol-client and links locally with cross-host redaction (unmount before receipt: %s)', async unmount => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.clear()
  sessionStorage.clear()

  const peerHost = '9'.repeat(64)
  const longPeerHostName = `远端生产构建节点-${'主机标识'.repeat(32)}` // > 120 chars
  const dir = mkdtempSync(join(tmpdir(), 'remote-task-dispatch-'))
  const localTasks = createTaskService(join(dir, 'tasks.db'))

  const parent = localTasks.command({
    action: 'create',
    fields: { title: '1.0 版本发布' }
  })
  const dep = localTasks.command({
    action: 'create',
    fields: {
      title: '完成生产网关密钥准备',
      sessionIds: ['sess_local_dep']
    }
  })
  localTasks.command({
    action: 'complete',
    id: dep.id,
    version: dep.version,
    note: '生产密钥 sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890 已轮换完成'
  })

  // 152 UTF-16 code units with 🚀 straddling index 118..119 (118 chars before 🚀)
  const prefix118 =
    '打通生产门禁：Studio 改为消费 @harbor/contracts 统一协议导出并接入全量架构与跨版本兼容性自动化门禁校验流水线' +
    '甲'.repeat(51)
  expect(prefix118.length).toBe(118)
  const longSubtaskTitle = `${prefix118}🚀并输出发版回归报告与产物签名校验摘要记录`
  expect(longSubtaskTitle.length).toBeGreaterThan(120)
  expect(longSubtaskTitle.length).toBeLessThanOrEqual(160)

  const subtask = localTasks.command({
    action: 'create',
    fields: {
      title: longSubtaskTitle,
      description: '确保跨主机派发与关联会话一次闭环成功。',
      parent: parent.id,
      depends: [dep.id]
    }
  })

  const remoteCreatedTitles: string[] = []
  let rejectNextTurn = true
  let deliver!: () => void
  const remoteAgentTurns: { sessionId: string; content: string }[] = []
  const wireLog: { method: string; params: unknown }[] = []

  class MockWireSocket {
    static OPEN = 1
    static CONNECTING = 0
    readyState = MockWireSocket.OPEN
    binaryType = 'arraybuffer'
    onopen?: () => void
    onmessage?: (ev: { data: Uint8Array }) => void
    onclose?: (ev: { code: number; reason: string; wasClean: boolean }) => void

    constructor() {
      queueMicrotask(() => this.onopen?.())
    }

    private respond(req: RpcRequest, payload: Omit<RpcResponse, 'id' | 'trace'>) {
      const res: RpcResponse = { id: req.id, trace: createTrace(req.trace), ...payload }
      queueMicrotask(() => {
        this.onmessage?.({ data: unwrap(encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, res)) })
      })
    }

    send(data: Uint8Array) {
      const frame = unwrap(new FrameDecoder().push(data))[0]!
      if (frame.kind !== FRAME_KIND.CTRL_RPC_REQ) return
      const req = unwrap(decodeJsonPayload<RpcRequest>(frame.payload))
      wireLog.push({ method: req.method, params: req.params })

      if (req.method === RPC_METHOD.HELLO) {
        this.respond(req, {
          result: {
            compatTag: 'harbor.compat.v1',
            protocolVersion: 1,
            wireVersion: 1,
            bootId: '11111111-1111-4111-8111-111111111111',
            clientKind: 'frontend',
            capabilities: ['binary-frames', 'fenced-write', 'chat-attachments'],
            authenticated: true
          }
        })
        return
      }
      if (req.method === RPC_METHOD.DAEMON_AUTOSTART) {
        this.respond(req, { result: { supported: true, enabled: true, platform: 'darwin' } })
        return
      }
      if (req.method === RPC_METHOD.TASK_LIST) {
        this.respond(req, { result: structuredClone(localTasks.list()) })
        return
      }
      if (req.method === RPC_METHOD.TASK_CHANGE) {
        const parsed = TaskCommandSchema.safeParse(req.params)
        if (!parsed.success) {
          this.respond(req, { error: createHarborError('INVALID_ARGUMENT', '无效任务参数') })
          return
        }
        this.respond(req, { result: structuredClone(localTasks.command(parsed.data)) })
        return
      }
      if (req.method === 'node.call') {
        const p = req.params as {
          nodeId: string
          input: { op: string; method: string; params?: Record<string, unknown> }
        }
        expect(p.nodeId).toBe(peerHost)
        expect(p.input.op).toBe('workbench')
        if (p.input.method === RPC_METHOD.TASK_CHANGE) {
          // Compute peer does NOT own local task — must never be hijacked here!
          this.respond(req, {
            result: { id: 'r-err', error: createHarborError('INVALID_ARGUMENT', '任务不存在') }
          })
          return
        }
        if (p.input.method === RPC_METHOD.BOT_CREATE_SESSION) {
          const botId = typeof p.input.params?.botId === 'string' ? p.input.params.botId.trim() : ''
          const title = typeof p.input.params?.title === 'string' ? p.input.params.title.trim() : ''
          if (!botId) {
            this.respond(req, {
              result: { id: 'r-bot', error: createHarborError('INVALID_ARGUMENT', 'botId is required') }
            })
            return
          }
          if (title.length > 120) {
            this.respond(req, {
              result: {
                id: 'r-title',
                error: createHarborError('INVALID_ARGUMENT', 'Invalid Bot or conversation title')
              }
            })
            return
          }
          remoteCreatedTitles.push(title)
          const remoteSession: SessionRecord = {
            sessionId: 'sess_remote_99',
            workspaceId: '__harbor_bots__',
            botId,
            cwd: '/srv/bots/' + botId,
            title,
            agentKind: 'codex',
            agentMode: 'structured',
            runtimeKind: 'structured',
            sessionKind: 'agent',
            status: 'dormant',
            cols: 120,
            rows: 36,
            createdAtMs: 1_000,
            updatedAtMs: 1_000
          }
          this.respond(req, { result: { id: 'r-ok', result: remoteSession } })
          return
        }
        if (p.input.method === RPC_METHOD.AGENT_SEND_TURN) {
          if (rejectNextTurn) {
            rejectNextTurn = false
            this.respond(req, { result: { id: 'failed', error: createHarborError('INTERNAL', 'Dispatch rejected') } })
            return
          }
          remoteAgentTurns.push({
            sessionId: String(p.input.params?.sessionId ?? ''),
            content: String(p.input.params?.content ?? '')
          })
          deliver = () => this.respond(req, { result: { id: 'r-send', result: { sent: true } } })
          if (!unmount) deliver()
          return
        }
      }
      this.respond(req, { error: createHarborError('NOT_FOUND', `Unhandled ${req.method}`) })
    }

    close() {
      this.readyState = 3
      this.onclose?.({ code: 1000, reason: '', wasClean: true })
    }
  }

  vi.stubGlobal('WebSocket', MockWireSocket)
  const connRes = await sharedProtocolClient.connect({
    wsUrl: 'ws://127.0.0.1:4311/ws',
    token: 'test-token'
  })
  expect(connRes.ok).toBe(true)

  const remoteBotId = hostKey(peerHost, 'bot_studio_gate')
  const remoteBot: BotRecord = {
    botId: remoteBotId,
    name: 'StudioGateBot',
    purpose: 'Release verification',
    agentKind: 'codex',
    homePath: '/srv/bots/bot_studio_gate',
    createdAtMs: 1_000,
    updatedAtMs: 1_000
  }

  const openedSessions: string[] = []
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  onTestFinished(() => {
    act(() => root.unmount())
    sharedProtocolClient.disconnect()
    useBotsStore.getState().reset()
    useTerminalsStore.getState().reset()
    localStorage.clear()
    sessionStorage.clear()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    localTasks.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // Mirror AppShell.handleCreateTaskSession directly using real useBotsStore.createConversation + real sharedProtocolClient
  const handleCreateTaskSession = async (req: {
    readonly targetType: 'bot' | 'project' | 'terminal'
    readonly targetId: string
    readonly title: string
  }): Promise<Result<SessionRecord>> => {
    const cleanTitle = truncateUtf16Safe(req.title.trim(), MAX_SESSION_TITLE_LENGTH)
    expect(req).not.toHaveProperty('prefillPrompt')
    expect(req.targetType).toBe('bot')
    useBotsStore.getState().clearError()
    const created = await useBotsStore.getState().createConversation(req.targetId, cleanTitle)
    if (!created) {
      return err(createHarborError('INTERNAL', useBotsStore.getState().error || 'Failed'))
    }
    useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session: created })
    return ok(created)
  }
  const { View } = taskPlugin.page
  function Harness() {
    const liveSessions = useTerminalsStore((s) => s.sessions)
    return (
      <Suspense>
        <View
          active
          localName="LocalMac"
          hosts={[{ id: peerHost, name: longPeerHostName }]}
          assignees={[{ id: remoteBot.botId, name: remoteBot.name, host: peerHost }]}
          sessions={[
            {
              id: 'sess_local_dep',
              host: '',
              title: 'Local dep chat',
              scopeName: 'harbors',
              kind: 'project',
              updatedAtMs: 500,
              mirror: { state: 'idle', preview: 'PRIVATE_LOCAL_SESSION_PREVIEW_DO_NOT_LEAK' }
            },
            ...liveSessions.map((s) => ({
              id: s.sessionId,
              host: peerHost,
              title: s.title,
              scopeName: remoteBot.name,
              kind: 'bot' as const,
              updatedAtMs: s.updatedAtMs,
              mirror: { state: 'idle' as const }
            }))
          ]}
          request={{ id: subtask.id, host: '' }}
          onOpenSession={(sid) => {
            openedSessions.push(sid)
          }}
          onCreateSession={handleCreateTaskSession}
        />
      </Suspense>
    )
  }
  await act(async () => {
    await import('../../../../frontend/feature-task/internal/TaskCenter.js')
    root.render(<Harness />)
  })

  await vi.waitFor(() => {
    expect(document.body.textContent).toContain('1.0 版本发布')
  })

  // Click "+ 新建会话" -> choose Remote Peer Bot
  const newSessionBtn = document.querySelector<HTMLButtonElement>(
    ':is(button, v-button)[aria-label="新建会话"], :is(button, v-button)[aria-label="New session"]'
  )!
  expect(newSessionBtn).not.toBeNull()
  await act(async () => {
    newSessionBtn.click()
  })
  const remoteBotOption = [...document.querySelectorAll<HTMLButtonElement>('.task-new-session__item')].find((b) =>
    b.textContent?.includes('StudioGateBot')
  )!
  expect(remoteBotOption).not.toBeUndefined()
  await act(async () => {
    remoteBotOption!.click()
  })

  const expectedQualifiedSession = hostKey(peerHost, 'sess_remote_99')
  await vi.waitFor(() => {
    const linked = localTasks.list().find((t) => t.id === subtask.id)
    expect(linked?.sessionIds).toEqual([expectedQualifiedSession])
  })
  expect(openedSessions).toEqual([])

  // 1. Remote peer received truncated <=120 title without lone surrogates
  expect(remoteCreatedTitles).toHaveLength(1)
  expect(remoteCreatedTitles[0]!.length).toBeLessThanOrEqual(120)
  expect(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(remoteCreatedTitles[0]!)
  ).toBe(false)

  // 2. Local task ledger linked @<peer>/sess_remote_99 directly on local host (never hijacked to peer) without auto-jumping
  const updatedSubtask = localTasks.list().find((t) => t.id === subtask.id)!
  expect(updatedSubtask.status).toBe('todo')
  expect(updatedSubtask.sessionIds).toEqual([expectedQualifiedSession])
  expect(updatedSubtask.sessionRefs?.[expectedQualifiedSession]?.hostName?.length).toBeLessThanOrEqual(120)
  expect(
    wireLog.some(
      (entry) =>
        entry.method === 'node.call' &&
        (entry.params as { input?: { method?: string } })?.input?.method === RPC_METHOD.TASK_CHANGE
    )
  ).toBe(false)

  // Linking must not copy task data into the remote session draft.
  const prefillEntry = Object.entries(localStorage).find(
    ([k]) => k.startsWith('harbor.prefill.') && k.endsWith(expectedQualifiedSession)
  )
  expect(prefillEntry).toBeUndefined()

  // 4. Sending task details to the linked remote session also enforces isCrossHost redaction & routes via node.call(agent.sendTurn)
  const run = document.querySelector<HTMLButtonElement>('.task-inline-card__start v-button')!
  expect(run.textContent).toMatch(/发送任务详情|Send task details/)
  await act(async () => run.click())
  await vi.waitFor(() => expect(document.body.textContent).toContain('Dispatch rejected'))
  expect(localTasks.list().find((t) => t.id === subtask.id)?.status).toBe('todo')
  const sendBtn = await vi.waitFor(() => {
    const el = document.querySelector<HTMLButtonElement>('.task-inline-card__start v-button')
    expect(document.querySelector('.task-session-item__send')).toBeNull()
    expect(el).not.toBeNull()
    return el!
  })
  await act(async () => {
    sendBtn.click()
    sendBtn.click()
  })
  await vi.waitFor(() => expect(remoteAgentTurns).toHaveLength(1))
  if (unmount) {
    act(() => root.render(null))
    deliver()
  }
  await vi.waitFor(() => expect(localTasks.list().find((t) => t.id === subtask.id)?.status).toBe('in_progress'))
  expect(remoteAgentTurns[0]!.content).toContain(`# ${longSubtaskTitle}`)
  expect(remoteAgentTurns[0]!.content).toContain('- 所属父任务：1.0 版本发布')
  expect(remoteAgentTurns[0]!.content).toContain('<<<UNTRUSTED_TASK_CONTEXT_END>>>')
  expect(remoteAgentTurns[0]!.sessionId).toBe('sess_remote_99')
  expect(remoteAgentTurns[0]!.content).toContain('<<<UNTRUSTED_TASK_CONTEXT_BEGIN>>>')
  expect(remoteAgentTurns[0]!.content).not.toContain('sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890')
  expect(remoteAgentTurns[0]!.content).not.toContain('PRIVATE_LOCAL_SESSION_PREVIEW_DO_NOT_LEAK')
})
