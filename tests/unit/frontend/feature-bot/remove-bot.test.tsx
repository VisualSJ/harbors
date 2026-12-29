// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { BotRecord, SessionRecord } from '@harbor/contracts'
import { RemoveBotModal } from '../../../../frontend/feature-bot/internal/BotModals.js'

function setup() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  onTestFinished(() => {
    act(() => root.unmount())
    el.remove()
    vi.unstubAllGlobals()
  })
  const archive = vi.fn(async (_ids: readonly string[]): Promise<string[]> => [])
  const remove = vi.fn(async () => {})
  const inspect = vi.fn()
  const render = (rows: SessionRecord[], writable = true, busy = false) => act(async () => {
    root.render(<RemoveBotModal bot={{ botId: 'bot', name: 'Demo' } as BotRecord}
      conversations={rows} writable={writable} busy={busy} onClose={() => {}}
      error={null} onArchive={archive} onConfirm={remove} onInspectSession={inspect} />)
  })
  const button = (variant: string) => document.querySelector<HTMLElement>('.hb-modal .hb-btn--' + variant)
  return { archive, remove, inspect, render, button }
}

function chat(sessionId: string, status: SessionRecord['status'] = 'idle'): SessionRecord {
  return {
    sessionId, title: sessionId, status, capabilities: status === 'idle' ? ['archive'] : [],
    workspaceId: 'workspace', cwd: '/', agentMode: 'structured', agentKind: 'codex',
    cols: 80, rows: 24, createdAtMs: 1, updatedAtMs: 1
  }
}

it('archives eligible conversations together, retries failures and requires separate removal', async () => {
  const { archive, remove, render, button } = setup()
  archive.mockResolvedValueOnce(['second'])
  await render([chat('first'), chat('second')])
  await act(async () => button('primary')!.click())
  expect(archive).toHaveBeenCalledWith(['first', 'second'])
  await render([chat('second')])
  expect(document.body.textContent).toMatch(/归档失败|Archive failed/)
  await act(async () => button('primary')!.click())
  expect(archive).toHaveBeenLastCalledWith(['second'])
  await render([])
  expect(remove).not.toHaveBeenCalled()
  await act(async () => button('danger')!.click())
  expect(remove).toHaveBeenCalledOnce()
})

it('lists blocked conversations and opens the selected details without archiving blocked rows', async () => {
  const { archive, inspect, render, button } = setup()
  const blocked = [chat('busy', 'running'), chat('approval', 'waiting_approval')]
  await render([chat('ready'), ...blocked])
  await act(async () => button('primary')!.click())
  expect(archive).toHaveBeenCalledWith(['ready'])
  await render(blocked)
  expect(button('primary')).toBeNull()
  expect(button('danger')).toBeNull()
  expect(document.body.textContent).toMatch(/等待授权|Waiting for approval/)
  const details = document.querySelectorAll<HTMLElement>('.hb-bot-archive-list v-button')
  await act(async () => details[1]!.click())
  expect(inspect).toHaveBeenCalledWith('approval')
  await render([chat('ready')], false)
  expect(button('primary')).toBeNull()
})
