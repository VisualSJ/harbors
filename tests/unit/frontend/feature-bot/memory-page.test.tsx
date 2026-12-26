// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computeMemoryLineAnchor, ok, type RequestResults } from '@harbor/contracts'
import { t } from '../../../../frontend/design-system/index.js'
import { MemoryPage } from '../../../../frontend/feature-bot/index.js'
import { botService } from '../../../../frontend/state-bots/index.js'
import { SettingsResources } from '../../../../frontend/state-settings/index.js'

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

  it('previews without saving, submits only selected fixes and restores only after confirmation', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const root = createRoot(document.body.appendChild(document.createElement('div')))
    const file = { path: '/fixture/MEMORY.md', name: 'MEMORY.md', files: ['MEMORY.md'], text: 'Old', status: 'manual' }
    const version = 'a'.repeat(64)
    const repairedVersion = 'b'.repeat(64)
    const memory = vi.spyOn(botService, 'memory').mockImplementation(async ({ action }) => {
      const review: RequestResults['memory.manage']['suggestions'] = [
        { id: 'advice', line: 1, kind: 'policy', before: 'Old' },
        { id: 'format', line: 2, kind: 'format', before: 'A', after: 'B' },
        { id: 'duplicate', line: 3, kind: 'duplicate', before: 'A', after: '' }
      ]
      return ok({ ...file, version: action === 'repair' ? repairedVersion : version,
        canRestore: action === 'repair', suggestions: action === 'review' ? review : undefined })
    })
    vi.spyOn(botService, 'evolutionStatus').mockResolvedValue(ok({
      botId: 'bot_1', enabled: false, running: false, queued: false, pendingCount: 0,
      paused: false, consecutiveFailures: 0, lastScannedAtMs: 0, dismissedCount: 0
    }))
    const click = (text: string) => act(async () =>
      [...document.querySelectorAll('v-button')].find(b => b.textContent.trim() === text)!.click())
    try {
      await act(async () => root.render(
        <SettingsResources.Provider value={{ bots: [], projects: [], hostLabel: () => 'local' }}>
          <MemoryPage target="bot_1" close={() => {}} status={() => {}} bot />
        </SettingsResources.Provider>
      ))
      await click(t('memory.review'))
      const fixes = document.querySelectorAll<HTMLElementTagNameMap['v-checkbox']>('.hb-memory-review v-checkbox')
      expect(fixes).toHaveLength(2)
      expect(fixes[0]!.getAttribute('aria-label')).toContain('L2')
      expect(fixes[0]!.closest('label')).toBeNull()
      expect(document.querySelector<HTMLLabelElement>('.hb-memory-review label')?.htmlFor).toBe(fixes[0]!.id)
      expect(document.querySelector('.hb-memory-review .hb-btn--primary')?.hasAttribute('disabled')).toBe(true)
      await act(async () => fixes[0]!.click())
      await act(async () => fixes[1]!.click())
      await act(async () => fixes[0]!.click())
      expect(memory.mock.calls.map(([input]) => input.action)).toEqual(['read', 'review'])
      await click(t('memory.apply', { count: 1 }))
      expect(memory).toHaveBeenLastCalledWith({
        bot: 'bot_1', name: file.name, version, action: 'repair', fixes: ['duplicate']
      })
      await click(t('memory.restore'))
      await click(t('common.cancel'))
      await click(t('memory.restore'))
      expect(memory).toHaveBeenCalledTimes(3)
      await click(t('memory.confirmRestore'))
      expect(memory).toHaveBeenCalledTimes(4)
      expect(memory).toHaveBeenLastCalledWith({
        bot: 'bot_1', name: file.name, version: repairedVersion, action: 'restore'
      })
    } finally {
      act(() => root.unmount())
    }
  })

  it('toggles replacement checkbox with CAS save, opens source session, and dismisses candidates', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

    const oldRule = '- [x] Old build command'
    const anchor = computeMemoryLineAnchor(oldRule, 2)
    let text =
      [
        '## Rules',
        oldRule,
        `- [ ] [替换上条] Use pnpm check before commit <!-- ev:sess_worker_1#18 replaces:${anchor} -->`,
        '- [ ] Avoid noisy candidate <!-- ev:sess_worker_2#9 -->'
      ].join('\n') + '\n'
    let version = 'a'.repeat(64)

    const memorySpy = vi.spyOn(botService, 'memory').mockImplementation(async (input) => {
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
    const statusSpy = vi.spyOn(botService, 'evolutionStatus').mockResolvedValue(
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
    const dismissSpy = vi.spyOn(botService, 'evolutionDismiss').mockResolvedValue(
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
      const tabs = container.querySelectorAll<HTMLButtonElement>('[role="radio"]')
      expect(tabs[0]?.getAttribute('aria-checked')).toBe('true')
      await act(async () => tabs[1]!.click())
      const checkboxes = container.querySelectorAll<HTMLInputElement>('v-checkbox')
      expect(checkboxes).toHaveLength(3)
      expect(checkboxes[1]!.checked).toBe(false)

      const sourceButtons = Array.from(
        container.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')
      ).filter(
        (b) => b.textContent?.includes('来源会话') || b.textContent?.includes('Source session')
      )
      expect(sourceButtons.length).toBeGreaterThanOrEqual(2)
      await act(async () => {
        sourceButtons[0]!.click()
      })
      expect(close).toHaveBeenCalledTimes(1)
      expect(openSession).toHaveBeenCalledWith('sess_worker_1')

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

      const dismissButtons = Array.from(
        container.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')
      ).filter((b) => b.textContent?.trim() === '✕')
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

  it('reviews across topics with one versioned save per file and reloads on conflict', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const main = { name: 'MEMORY.md', text: '# Normal', version: 'a'.repeat(64), status: 'manual' }
    const files = [main,
      { ...main, name: 'a.md', text: '- [ ] Alpha\n- [ ] Bravo\n', version: 'b'.repeat(64) },
      { ...main, name: 'b.md', text: '- [ ] Charlie\n', version: 'c'.repeat(64) }]
    const writes: string[] = []
    vi.spyOn(botService, 'evolutionStatus').mockResolvedValue(ok({} as RequestResults['evolution.status']))
    vi.spyOn(botService, 'memory').mockImplementation(async input => {
      const file = files.find(f => f.name === input.name) ?? main
      if (input.action === 'save') {
        expect(input.version).toBe(file.version)
        writes.push(file.name)
        if (file.name === 'b.md') throw Error('version conflict')
        file.text = input.text!
      }
      return ok({ ...file, path: file.name, files: files.map(f => f.name),
        results: input.action === 'search' ? files.map(f => ({ ...f })) : undefined })
    })
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    try {
      await act(async () => root.render(<MemoryPage target="bot_1" close={vi.fn()} status={vi.fn()} />))
      expect(container.querySelectorAll('.hb-memory-candidate')).toHaveLength(3)
      const selectAll = container.querySelector<HTMLElementTagNameMap['v-checkbox']>('.hb-memory-select-all v-checkbox')!
      const first = container.querySelector<HTMLElementTagNameMap['v-checkbox']>('.hb-memory-candidate v-checkbox')!
      expect(first.nextElementSibling?.getAttribute('for')).toBe(first.id)
      await act(async () => first.click())
      expect(selectAll.indeterminate).toBe(true)
      await act(async () => selectAll.click())
      expect(selectAll.checked).toBe(true)
      const approve = Array.from(container.querySelectorAll('v-button')).find(b => /批量通过|Approve selected/.test(b.textContent!))
      await act(async () => approve!.click())
      expect(writes).toEqual(['a.md', 'b.md'])
      expect(files[1]!.text).toBe('- [x] Alpha\n- [x] Bravo\n')
      expect(container.textContent).toContain('version conflict')
      expect(container.querySelectorAll('.hb-memory-candidate')).toHaveLength(1)
      expect(container.textContent).toContain('Charlie')
    } finally {
      act(() => root.unmount())
    }
  })

  it('keeps Settings open and shows an error banner when opening an unavailable evidence session', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.spyOn(botService, 'memory').mockResolvedValue(
      ok<RequestResults['memory.manage']>({
        path: '/tmp/bot/MEMORY.md',
        files: ['MEMORY.md'],
        name: 'MEMORY.md',
        text: '- [ ] Check evidence <!-- ev:sess_missing#3 -->\n',
        version: 'c'.repeat(64),
        status: 'manual'
      })
    )
    vi.spyOn(botService, 'evolutionStatus').mockResolvedValue(
      ok<RequestResults['evolution.status']>({
        botId: 'bot_1',
        enabled: true,
        running: false,
        queued: false,
        pendingCount: 1,
        paused: false,
        consecutiveFailures: 0,
        lastScannedAtMs: 0,
        dismissedCount: 0
      })
    )
    const openSession = vi.fn(() => ({
      status: 'unavailable' as const,
      reason: 'not_found' as const
    }))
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

      const sourceBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')
      ).find(
        (b) => b.textContent?.includes('来源会话') || b.textContent?.includes('Source session')
      )!
      await act(async () => sourceBtn.click())
      expect(openSession).toHaveBeenCalledWith('sess_missing')
      expect(close).not.toHaveBeenCalled()
      expect(container.textContent).toMatch(/来源会话不可用|Source session is unavailable/)
    } finally {
      act(() => root.unmount())
    }
  })

  it('ignores stale memory and evolution responses after switching target Bot', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    let resolveBot1Memory!: (res: ReturnType<typeof ok<RequestResults['memory.manage']>>) => void
    vi.spyOn(botService, 'memory').mockImplementation((input) => {
      if (input.bot === 'bot_1') {
        return new Promise((resolve) => {
          resolveBot1Memory = resolve
        })
      }
      return Promise.resolve(
        ok<RequestResults['memory.manage']>({
          path: '/tmp/bot2/MEMORY.md',
          files: ['MEMORY.md'],
          name: 'MEMORY.md',
          text: '- [x] Bot 2 fresh rule\n',
          version: 'd'.repeat(64),
          status: 'manual'
        })
      )
    })
    vi.spyOn(botService, 'evolutionStatus').mockResolvedValue(
      ok<RequestResults['evolution.status']>({
        botId: 'bot_2',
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

    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <SettingsResources.Provider value={{ bots: [], projects: [], hostLabel: () => 'local' }}>
            <MemoryPage target="bot_1" close={() => {}} status={() => {}} bot />
          </SettingsResources.Provider>
        )
      })

      await act(async () => {
        root.render(
          <SettingsResources.Provider value={{ bots: [], projects: [], hostLabel: () => 'local' }}>
            <MemoryPage target="bot_2" close={() => {}} status={() => {}} bot />
          </SettingsResources.Provider>
        )
      })
      await flush()
      expect(container.textContent).toContain('Bot 2 fresh rule')

      await act(async () => {
        resolveBot1Memory(
          ok({
            path: '/tmp/bot1/MEMORY.md',
            files: ['MEMORY.md'],
            name: 'MEMORY.md',
            text: '- [x] Stale Bot 1 rule\n',
            version: 'e'.repeat(64),
            status: 'manual'
          })
        )
        await Promise.resolve()
      })
      expect(container.textContent).toContain('Bot 2 fresh rule')
      expect(container.textContent).not.toContain('Stale Bot 1 rule')
    } finally {
      act(() => root.unmount())
    }
  })
})
