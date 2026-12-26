// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ok,
  type BotRecord,
  type RequestResults,
  type SessionRecord,
  type WorkerDispatch
} from '@harbor/contracts'
import { t, TooltipProvider } from '../../../../frontend/design-system/index.js'
import { BotEmptyState, botPlugin, WorkerDetails } from '../../../../frontend/feature-bot/index.js'
import { botService, useBotsStore } from '../../../../frontend/state-bots/index.js'
import { SettingsResources } from '../../../../frontend/state-settings/index.js'

const SAMPLE_BOT: BotRecord = {
  botId: 'bot_1',
  name: 'Steward',
  purpose: 'Architecture guardian',
  agentKind: 'codex',
  homePath: '/tmp/bots/bot_1',
  createdAtMs: 1,
  updatedAtMs: 1
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

afterEach(() => {
  useBotsStore.getState().reset()
  vi.restoreAllMocks()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('harbor.bot Bot home, permission deduplication & WorkerDetails slot', () => {
  it('omits duplicate safetyMode selector from profile, shows inline empty-name hint & saved status, and opens memory from a saved link', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    useBotsStore.setState({ bots: [SAMPLE_BOT] })

    vi.spyOn(useBotsStore.getState(), 'loadMemory').mockResolvedValue(null)
    const updateSpy = vi.spyOn(useBotsStore.getState(), 'updateBot').mockImplementation(async (p) => ({
      ...SAMPLE_BOT,
      name: p.name,
      purpose: p.purpose,
      updatedAtMs: 2
    }))
    vi.spyOn(botService, 'memory').mockResolvedValue(
      ok<RequestResults['memory.manage']>({
        path: '/tmp/bots/bot_1/MEMORY.md',
        files: ['MEMORY.md'],
        name: 'MEMORY.md',
        text: '- [x] Unified checklist rule\n',
        version: 'a'.repeat(64),
        status: 'manual'
      })
    )
    vi.spyOn(botService, 'evolutionStatus').mockResolvedValue(
      ok<RequestResults['evolution.status']>({
        botId: 'bot_1',
        enabled: true,
        running: false,
        queued: false,
        pendingCount: 0,
        paused: false,
        consecutiveFailures: 0,
        lastScannedAtMs: 0,
        dismissedCount: 0
      })
    )

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <SettingsResources.Provider
              value={{ bots: [SAMPLE_BOT], projects: [], hostLabel: () => 'Local' }}
            >
              <BotEmptyState bot={SAMPLE_BOT} canEdit />
            </SettingsResources.Provider>
          </TooltipProvider>
        )
      })

      const page = () => document.querySelector('.hb-bot-home__editor')!
      expect(page()).toBeNull()
      expect(document.querySelector('.hb-bot-home')?.textContent).toContain(SAMPLE_BOT.purpose)
      await act(async () => {
        expect(document.querySelector('.hb-bot-home__actions')).toBeNull()
        expect(document.querySelector('.hb-bot-home')?.textContent).not.toContain(t('session.resumeRecent'))
        document.querySelector<HTMLButtonElement>('.hb-bot-home header button')!.click()
      })
      // Profile tab must NOT render duplicate safetyMode dropdown
      expect(page().textContent).not.toContain(t('bot.safetyLabel'))

      // Clearing name shows inline validation alert and disables Save
      const nameInput = page().querySelector<HTMLInputElement>('#bot-profile-name')!
      const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      await act(async () => {
        setNativeValue.call(nameInput, '   ')
        nameInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(page().textContent).toContain(t('bot.nameRequired'))

      // Enter valid updated name and save -> omits safetyMode and displays Saved indicator
      await act(async () => {
        setNativeValue.call(nameInput, 'Steward Pro')
        nameInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      const reconnect = async (online: boolean) => {
        await act(async () => {
          root.render(
            <TooltipProvider>
              <SettingsResources.Provider value={{ bots: [SAMPLE_BOT], projects: [], hostLabel: () => 'Local' }}>
                <BotEmptyState bot={SAMPLE_BOT} canEdit={online} hostOffline={!online} />
              </SettingsResources.Provider>
            </TooltipProvider>
          )
        })
      }
      await reconnect(false)
      expect(page().hasAttribute('disabled')).toBe(true)
      expect(page().querySelector<HTMLInputElement>('#bot-profile-name')!.value).toBe('Steward Pro')
      await reconnect(true)
      expect(page().hasAttribute('disabled')).toBe(false)
      expect(page().querySelector<HTMLInputElement>('#bot-profile-name')!.value).toBe('Steward Pro')
      const form = page().querySelector('form')!
      await act(async () => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      })
      await flush()

      expect(updateSpy).toHaveBeenCalledWith({
        botId: 'bot_1',
        name: 'Steward Pro',
        purpose: 'Architecture guardian'
      })
      expect(page().querySelector('.hb-pref-actions span[role="status"]')?.textContent).toBe(
        t('common.saved')
      )

      // Restoring the memory editor bypasses the profile form.
      await act(async () => {
        root.render(
          <TooltipProvider>
            <SettingsResources.Provider
              value={{ bots: [SAMPLE_BOT], projects: [], hostLabel: () => 'Local' }}
            >
              <BotEmptyState bot={SAMPLE_BOT} canEdit initialEditor="memory" />
            </SettingsResources.Provider>
          </TooltipProvider>
        )
      })
      await flush()
      expect(page().textContent).toContain('Unified checklist rule')
    } finally {
      act(() => root.unmount())
    }
  })

  it('mounts WorkerDetails via botPlugin.sessionDetails using state-bots RPCs and respects canMutate', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const dispatches: WorkerDispatch[] = [
      {
        dispatchId: 'disp_1',
        workerSessionId: 'sess_worker_1',
        parentSessionId: 'sess_parent_1',
        botId: 'bot_1',
        previousDispatchId: null,
        requestId: 'req_1',
        source: 'bot',
        title: 'Verify tests',
        status: 'uncertain',
        turnId: null,
        beforeSeq: 0,
        startSeq: 1,
        endSeq: null,
        errorMessage: null,
        createdAtMs: 1_700_000_000_000,
        startedAtMs: 1_700_000_000_100,
        finishedAtMs: null
      }
    ]
    const dispatchesSpy = vi
      .spyOn(botService, 'workerDispatches')
      .mockResolvedValue(ok(dispatches))
    const readSpy = vi
      .spyOn(botService, 'workerRead')
      .mockResolvedValue(ok({ summary: { assistantReply: 'All 42 checks passed' } }))
    const resolveSpy = vi.spyOn(botService, 'workerResolve').mockResolvedValue(ok({}))

    const workerSession: SessionRecord = {
      sessionId: 'sess_worker_1',
      workspaceId: 'ws_1',
      cwd: '/repo',
      title: 'Worker 1',
      agentMode: 'structured',
      agentKind: 'codex',
      status: 'idle',
      activity: 'idle',
      cols: 80,
      rows: 24,
      createdByBotId: 'bot_1',
      createdBySessionId: 'sess_parent_1',
      capabilities: ['send'],
      createdAtMs: 1,
      updatedAtMs: 2
    }

    const detailSlot = botPlugin.sessionDetails[0]!
    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      // Non-worker session renders nothing
      expect(
        detailSlot.render({
          session: { ...workerSession, createdByBotId: undefined },
          canMutate: true
        })
      ).toBeNull()

      // Read-only (canMutate=false) hides Confirm stopped button
      await act(async () => {
        root.render(
          <WorkerDetails session={workerSession} canMutate={false} parentSessionId="sess_parent_1" />
        )
      })
      await flush()
      expect(dispatchesSpy).toHaveBeenCalledWith('sess_worker_1', false)
      expect(document.body.textContent).toContain('Verify tests')
      expect(document.body.textContent).not.toContain(t('worker.details.confirmStopped'))

      // Mutable (canMutate=true) allows viewing result and confirming uncertain worker stopped
      await act(async () => {
        root.render(
          <WorkerDetails session={workerSession} canMutate={true} parentSessionId="sess_parent_1" />
        )
      })
      await flush()

      const viewBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes(t('worker.details.viewResult'))
      )!
      await act(async () => viewBtn.click())
      await flush()
      expect(readSpy).toHaveBeenCalledWith('sess_worker_1', 'disp_1')
      expect(document.body.textContent).toContain('All 42 checks passed')

      const stopBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes(t('worker.details.confirmStopped'))
      )!
      await act(async () => stopBtn.click())
      const confirmDialogBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
        (b) => b.textContent?.includes(t('worker.details.markInterrupted'))
      )!
      await act(async () => confirmDialogBtn.click())
      await flush()
      expect(resolveSpy).toHaveBeenCalledWith('sess_worker_1', 'disp_1')
    } finally {
      act(() => root.unmount())
    }
  })
})
