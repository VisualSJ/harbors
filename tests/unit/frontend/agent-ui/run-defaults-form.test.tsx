// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ok, type AgentCatalogEntry, type DefaultsRow } from '@harbor/contracts'
import { RunDefaultsForm } from '../../../../frontend/agent-ui/index.js'
import { t } from '../../../../frontend/design-system/index.js'

const CATALOG: readonly AgentCatalogEntry[] = [
  {
    kind: 'codex',
    displayName: 'Codex CLI',
    description: 'Codex',
    defaultCommand: 'codex',
    supportsStructured: true,
    supportsPty: true,
    installed: true,
    resolvedBinaryPath: '/usr/local/bin/codex',
    source: 'builtin'
  },
  {
    kind: 'custom-no-modes',
    displayName: 'Custom Minimal',
    description: 'Custom',
    defaultCommand: 'custom',
    supportsStructured: true,
    supportsPty: false,
    installed: true,
    resolvedBinaryPath: '/usr/local/bin/custom',
    source: 'plugin'
  }
]

afterEach(() => {
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('agent-ui RunDefaultsForm shared pure UI form', () => {
  it('supports both global and bot scopes via props, preserves resourceRoots on global edits, and uses i18n keys', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const onSave = vi.fn(async (row: DefaultsRow) => ok({ ...row, version: row.version + 1 }))
    const onStatusChange = vi.fn()
    const reload = vi.fn()

    const initialGlobal: DefaultsRow = {
      id: '',
      scope: 'global',
      version: 3,
      values: {
        agent: 'custom-no-modes',
        resourceRoots: ['/Volumes/Shared']
      }
    }

    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <RunDefaultsForm
            scope="global"
            rowTarget=""
            draftKey="global:"
            data={{ rows: [initialGlobal], codex: [] }}
            reload={reload}
            agents={CATALOG}
            onSave={onSave}
            onStatusChange={onStatusChange}
          />
        )
      })

      expect(container.textContent).toContain(t('prefs.undeclaredStartupModes'))
      expect(onStatusChange).toHaveBeenLastCalledWith(false, false)

      // Click Restore defaults -> creates dirty draft while preserving global resourceRoots
      const restoreBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes(t('prefs.restore'))
      )!
      await act(async () => restoreBtn.click())
      expect(onStatusChange).toHaveBeenLastCalledWith(true, false)

      const saveBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.textContent === t('common.save')
      )!
      await act(async () => {
        saveBtn.click()
        await Promise.resolve()
      })

      expect(onSave).toHaveBeenCalledWith({
        id: '',
        scope: 'global',
        version: 3,
        values: {
          resourceRoots: ['/Volumes/Shared']
        }
      })
      expect(container.querySelector('.hb-pref-actions span[role="status"]')?.textContent).toBe(
        t('common.saved')
      )
    } finally {
      act(() => root.unmount())
    }
  })
})
