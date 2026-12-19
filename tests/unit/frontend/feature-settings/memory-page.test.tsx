// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computeMemoryLineAnchor, ok, type RequestResults } from '@harbor/contracts'
import { MemoryPage } from '../../../../frontend/feature-settings/index.js'
import { SettingsResources, settings } from '../../../../frontend/state-settings/index.js'

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

describe('MemoryPage checklist & evolution interactions', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  })

  it('toggles replacement checkbox with CAS save, opens source session, and dismisses candidates', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

    const oldRule = '- [x] Old build command'
    const anchor = computeMemoryLineAnchor(oldRule, 2)
    let text = [
      '## Rules',
      oldRule,
      `- [ ] [替换上条] Use pnpm check before commit <!-- ev:sess_worker_1#18 replaces:${anchor} -->`,
      '- [ ] Avoid noisy candidate <!-- ev:sess_worker_2#9 -->'
    ].join('\n') + '\n'
    let version = 'a'.repeat(64)

    const memorySpy = vi.spyOn(settings, 'memory').mockImplementation(async (input) => {
      if (input.action === 'save' && input.text !== undefined) {
        text = input.text
        version = 'b'.repeat(64)
      }
      return ok<RequestResults['memory.manage']>({
        path: '/tmp/bot/MEMORY.md',
        files: ['MEMORY.md'],
        name: 'MEMORY.md',
        text,
        version,
        status: 'manual'
      })
    })
    const statusSpy = vi.spyOn(settings, 'evolutionStatus').mockResolvedValue(
      ok<RequestResults['evolution.status']>({
        botId: 'bot_1',
        enabled: true,
        running: false,
        queued: false,
        pendingCount: 2,
        paused: false,
        consecutiveFailures: 0,
        lastScannedAtMs: 0,
        dismissedCount: 0
      })
    )
    const dismissSpy = vi.spyOn(settings, 'evolutionDismiss').mockResolvedValue(
      ok<RequestResults['evolution.status']>({
        botId: 'bot_1',
        enabled: true,
        running: false,
        queued: false,
        pendingCount: 0,
        paused: false,
        consecutiveFailures: 0,
        lastScannedAtMs: 0,
        dismissedCount: 1
      })
    )

    const openSession = vi.fn()
    const close = vi.fn()
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)

    try {
      await act(async () => {
        root.render(
          <SettingsResources.Provider
            value={{ bots: [], projects: [], hostLabel: () => 'local', openSession }}
          >
            <MemoryPage target="bot_1" close={close} status={() => {}} bot />
          </SettingsResources.Provider>
        )
      })
      await flush()

      expect(statusSpy).toHaveBeenCalledWith('bot_1')
      const checkboxes = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
      expect(checkboxes).toHaveLength(3)
      expect(checkboxes[1]!.checked).toBe(false)

      // Click source session link on the replacement candidate
      const sourceButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).filter((b) =>
        b.textContent?.includes('来源会话') || b.textContent?.includes('Source session')
      )
      expect(sourceButtons.length).toBeGreaterThanOrEqual(2)
      await act(async () => {
        sourceButtons[0]!.click()
      })
      expect(close).toHaveBeenCalledTimes(1)
      expect(openSession).toHaveBeenCalledWith('sess_worker_1')

      // Check the replacement candidate -> removes old rule and saves via CAS
      await act(async () => {
        checkboxes[1]!.click()
      })
      await flush()
      expect(memorySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          bot: 'bot_1',
          action: 'save',
          name: 'MEMORY.md'
        })
      )
      expect(text).not.toContain('Old build command')
      expect(text).toContain('- [x] Use pnpm check before commit <!-- ev:sess_worker_1#18 -->')

      // Dismiss remaining pending candidate
      const dismissButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).filter(
        (b) => b.textContent?.trim() === '✕'
      )
      expect(dismissButtons).toHaveLength(1)
      await act(async () => {
        dismissButtons[0]!.click()
      })
      await flush()
      expect(dismissSpy).toHaveBeenCalledWith({
        bot: 'bot_1',
        text: 'Avoid noisy candidate'
      })
      expect(text).not.toContain('Avoid noisy candidate')
    } finally {
      act(() => root.unmount())
    }
  })
})
