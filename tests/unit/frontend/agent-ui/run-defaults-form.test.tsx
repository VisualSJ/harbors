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
  it('supports Agent defaults via props, restores clean defaults, and uses i18n keys', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const onSave = vi.fn(async (row: DefaultsRow) => ok({ ...row, version: row.version + 1 }))
    const onStatusChange = vi.fn()
    const reload = vi.fn()

    const initialPlugin: DefaultsRow = {
      id: 'custom-no-modes',
      scope: 'agent',
      version: 3,
      values: {
        model: 'custom-model'
      }
    }

    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <RunDefaultsForm
            scope="agent"
            rowTarget="custom-no-modes"
            draftKey="agent:custom-no-modes"
            data={{ rows: [initialPlugin], codex: [] }}
            reload={reload}
            agents={CATALOG}
            onSave={onSave}
            onStatusChange={onStatusChange}
          />
        )
      })

      expect(container.textContent).toContain(t('prefs.undeclaredStartupModes'))
      expect(onStatusChange).toHaveBeenLastCalledWith(false, false)

      // Click Restore defaults -> creates dirty draft with empty values
      const restoreBtn = [...container.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')].find((b) =>
        b.textContent?.includes(t('prefs.restore'))
      )!
      await act(async () => restoreBtn.click())
      expect(onStatusChange).toHaveBeenLastCalledWith(true, false)

      const saveBtn = [...container.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')].find(
        (b) => b.textContent === t('common.save')
      )!
      await act(async () => {
        saveBtn.click()
        await Promise.resolve()
      })

      expect(onSave).toHaveBeenCalledWith({
        id: 'custom-no-modes',
        scope: 'agent',
        version: 3,
        values: {}
      })
      expect(container.querySelector('.hb-pref-actions span[role="status"]')?.textContent).toBe(
        t('common.saved')
      )
    } finally {
      act(() => root.unmount())
    }
  })

  it.each(['bot', 'workspace'] as const)('allows %s to inherit plugin model while overriding only effort', async (scope) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const onSave = vi.fn(async (row: DefaultsRow) => ok({ ...row, version: row.version + 1 }))
    const agentsWithClaude: readonly AgentCatalogEntry[] = [
      ...CATALOG,
      {
        kind: 'claude',
        displayName: 'Claude Code',
        description: 'Claude',
        defaultCommand: 'claude',
        supportsStructured: true,
        supportsPty: true,
        installed: true,
        resolvedBinaryPath: '/usr/local/bin/claude',
        effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        source: 'builtin'
      }
    ]
    const codexPluginRow: DefaultsRow = {
      id: 'codex',
      scope: 'agent',
      version: 1,
      values: { model: 'gpt-5-codex', effort: 'medium', safetyMode: 'auto' }
    }

    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <RunDefaultsForm
            scope={scope}
            rowTarget="bot_1"
            draftKey="bot:bot_1"
            botContext={scope === 'bot' ? { botId: 'bot_1', botAgent: 'codex' } : undefined}
            data={{
              rows: scope === 'bot' ? [codexPluginRow] : [codexPluginRow,
                { scope, id: 'bot_1', version: 1, values: { agent: 'codex' } }],
              codex: [{ name: 'gpt-5-codex', levels: ['low', 'medium', 'high', 'xhigh'] }],
              modelOptions: [
                {
                  kind: 'codex',
                  input: 'catalog',
                  models: [{ name: 'gpt-5-codex', levels: ['low', 'medium', 'high', 'xhigh'] }]
                },
                {
                  kind: 'claude',
                  input: 'text',
                  models: [],
                  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max']
                }
              ]
            }}
            reload={() => {}}
            agents={agentsWithClaude}
            onSave={onSave}
          />
        )
      })

      // Displays "Follow Codex CLI default (current: gpt-5-codex)" while allowing independent effort override
      expect(container.querySelectorAll('v-select')[1]?.shadowRoot?.querySelector('[part=value]')?.textContent).toContain(
        t('prefs.followPluginDefault', { plugin: 'Codex CLI', value: 'gpt-5-codex' })
      )
      const triggers = [...container.querySelectorAll<HTMLButtonElement>('.hb-select')]
      // [0] Agent, [1] Model, [2] Effort, [3] Safety, [4] Codex sandbox network
      expect(triggers).toHaveLength(5)
      expect(triggers[4]?.value).toBe('@inherit')

      // Override ONLY effort to 'xhigh' while Model remains on '@inherit'
      await act(async () => {
        triggers[2]!.shadowRoot!.querySelector<HTMLElement>('[part=trigger]')!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true })
        )
      })
      expect(triggers[2]!.hasAttribute('open')).toBe(true)
      const xhighOpt = [...triggers[2]!.shadowRoot!.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (el) => el.textContent?.trim() === 'xhigh'
      )!
      await act(async () => {
        xhighOpt.click()
      })
      await vi.waitFor(() => {
        expect(document.querySelector('v-select[open]')).toBeNull()
      })

      const saveBtn = [...container.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')].find(
        (b) => b.textContent === t('common.save')
      )!
      await act(async () => {
        saveBtn.click()
      })
      expect(onSave).toHaveBeenCalledWith({
        id: 'bot_1',
        scope,
        version: scope === 'bot' ? 0 : 1,
        values: scope === 'bot' ? { effort: 'xhigh' } : { agent: 'codex', effort: 'xhigh' }
      })
    } finally {
      act(() => root.unmount())
    }
  })
})
