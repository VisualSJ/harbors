// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ok, RPC_METHOD, type SessionRecord } from '@harbor/contracts'
import { pickerGroups } from '../../../frontend/app-shell/internal/SessionPicker.js'
import { WorkerMascotPerch } from '../../../frontend/feature-bot/index.js'
import { AgentChatPane } from '../../../frontend/feature-agent-chat/index.js'
import { sharedProtocolClient } from '../../../frontend/protocol-client/index.js'
import { useAgentsStore } from '../../../frontend/state-agents/index.js'

let root: Root
let hostEl: HTMLDivElement

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  hostEl = document.body.appendChild(document.createElement('div'))
  root = createRoot(hostEl)
})

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function makeRow(
  sessionId: string,
  patch: Partial<SessionRecord> = {}
): SessionRecord {
  return {
    sessionId,
    workspaceId: 'ws_demo',
    cwd: '/tmp/demo',
    title: sessionId,
    sessionKind: 'agent',
    runtimeKind: 'structured',
    management: 'active',
    runtimeState: 'dormant',
    agentMode: 'structured',
    agentKind: 'codex',
    status: 'dormant',
    cols: 120,
    rows: 36,
    createdAtMs: 1_000,
    updatedAtMs: 2_000,
    ...patch
  }
}

describe('PR 3 Frontend UX: SessionPicker dormant Worker noise reduction & idle parent Stop Active Subtasks bar', () => {
  it('moves dormant finished child Workers (including past failed dispatches) out of Needs Attention into Completed Delegations', () => {
    const dormantFailedWorker = makeRow('w_dormant_failed', {
      createdByBotId: 'bot_1',
      createdBySessionId: 'p_1',
      status: 'dormant',
      runtimeState: 'dormant',
      dispatchStatus: 'failed',
      pendingApprovalCount: 0
    })
    const liveErrorWorker = makeRow('w_live_error', {
      createdByBotId: 'bot_1',
      createdBySessionId: 'p_1',
      status: 'error',
      runtimeState: 'failed',
      dispatchStatus: 'failed',
      pendingApprovalCount: 0
    })
    const waitingApprovalWorker = makeRow('w_waiting_appr', {
      createdByBotId: 'bot_1',
      createdBySessionId: 'p_1',
      status: 'waiting_approval',
      runtimeState: 'online',
      dispatchStatus: 'waiting_approval',
      pendingApprovalCount: 1
    })

    const grouped = pickerGroups(
      [],
      [dormantFailedWorker, liveErrorWorker, waitingApprovalWorker],
      []
    )
    const waitingIds = grouped.find((g) => g.key === 'tools.waiting')?.rows.map((r) => r.sessionId)
    const completedIds = grouped
      .find((g) => g.key === 'tools.completedDelegations')
      ?.rows.map((r) => r.sessionId)

    expect(waitingIds).toContain('w_live_error')
    expect(waitingIds).toContain('w_waiting_appr')
    expect(waitingIds).not.toContain('w_dormant_failed')
    expect(completedIds).toContain('w_dormant_failed')
  })

  it('renders one-click Stop all subtasks (N) button when parent Bot chat is idle waiting for child callbacks and calls worker.stop --all', async () => {
    const callSpy = vi
      .spyOn(sharedProtocolClient, 'call')
      .mockImplementation(async (method: string) => {
        if (method === RPC_METHOD.WORKER_STOP) {
          return ok({ parentSessionId: 'sess_parent_idle', stoppedCount: 2 }) as never
        }
        if (method === RPC_METHOD.AGENT_COMMANDS) {
          return ok({ commands: [] }) as never
        }
        if (method === RPC_METHOD.AGENT_HISTORY) {
          return ok({
            sessionId: 'sess_parent_idle',
            fromSeq: 0,
            toSeq: 0,
            throughSeq: 0,
            events: [],
            gaps: [],
            hasOlder: false,
            hasNewer: false
          }) as never
        }
        return ok({}) as never
      })

    const idleParentWithActiveChildren = makeRow('sess_parent_idle', {
      workspaceId: '__harbor_bots__',
      botId: 'bot_steward',
      status: 'idle',
      runtimeState: 'online',
      activity: 'idle',
      capabilities: ['rename', 'send', 'configure', 'hibernate'],
      execution: {
        status: 'running',
        sessionId: 'w_child_1',
        pendingApprovalCount: 0,
        activeWorkerCount: 2,
        pendingWork: true,
        needsVerification: false,
        failedWork: false,
        reason: 'worker'
      }
    })

    useAgentsStore.getState().seedFromSession(idleParentWithActiveChildren)

    await act(async () => {
      root.render(
        <>
          <AgentChatPane
            sessionId="sess_parent_idle"
            record={idleParentWithActiveChildren}
            sessionTitle="Steward"
            visible
            focused
          />
        </>
      )
    })

    const bar = document.querySelector('.hb-chat__subtask-bar')
    expect(bar).not.toBeNull()
    const stopBtn = bar?.querySelector<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')
    expect(stopBtn).not.toBeNull()
    expect(stopBtn?.textContent).toMatch(/Stop all subtasks \(2\)|停止全部子任务 \(2\)/)

    await act(async () => {
      stopBtn?.click()
    })

    expect(callSpy.mock.calls.filter(([method]) => method === RPC_METHOD.WORKER_STOP)).toHaveLength(1)
    expect(callSpy).toHaveBeenCalledWith(RPC_METHOD.WORKER_STOP, {
      parentSessionId: 'sess_parent_idle',
      all: true
    })
    callSpy.mockClear()
    await act(async () => {
      root.render(
        <AgentChatPane sessionId="sess_parent_idle" record={idleParentWithActiveChildren}
          sessionTitle="Steward" visible focused composerPerch={
            <WorkerMascotPerch currentSessionId="sess_parent_idle" onOpenSession={() => {}}
              workers={['a', 'b'].map(sessionId => ({
                sessionId, title: sessionId, status: 'running', dispatchStatus: 'running',
                pendingApprovalCount: 0, updatedAtMs: 1, scopeKind: 'project',
                scopeLabel: 'Demo', agentKind: 'codex', relativeTime: '1m'
              }))} />
          } />
      )
    })
    expect(document.querySelector('.hb-chat__subtask-bar')).toBeNull()
    await act(async () => document.querySelector<HTMLButtonElement>('.hb-worker-perch')!.click())
    const action = document.querySelector<HTMLElementTagNameMap['v-button']>('.hb-worker-popover__footer v-button')!
    expect(action.textContent).toBe(stopBtn?.textContent)
    await act(async () => action.click())
    expect(callSpy.mock.calls.filter(([method]) => method === RPC_METHOD.WORKER_STOP)).toHaveLength(1)
    expect(callSpy).toHaveBeenCalledWith(RPC_METHOD.WORKER_STOP, {
      parentSessionId: 'sess_parent_idle',
      all: true
    })
  })
})
