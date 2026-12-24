// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentPluginsResult } from '@harbor/contracts'
import { AgentPicker, formatRejectedAdapterOptions } from '../../../../frontend/agent-ui/index.js'
import { t } from '../../../../frontend/design-system/index.js'
import { AgentAdaptersPage } from '../../../../frontend/feature-agent/index.js'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { useAgentsStore } from '../../../../frontend/state-agents/index.js'
import { useWorkspacesStore } from '../../../../frontend/state-workspaces/index.js'

const SAMPLE_SNAPSHOT: AgentPluginsResult = {
  hostApiVersion: '1.0',
  harborVersion: '0.1.0',
  agentsDir: '/Users/dev/.harbor/config/agents',
  linkedDirs: ['/Users/dev/Projects/cursor-adapter'],
  canManageLocal: true,
  catalog: [
    {
      kind: 'codex',
      displayName: 'Codex CLI',
      description: 'OpenAI Codex coding agent',
      defaultCommand: 'codex',
      supportsStructured: true,
      supportsPty: true,
      source: 'builtin',
      installed: true,
      resolvedBinaryPath: '/usr/local/bin/codex'
    },
    {
      kind: 'cursor-agent',
      displayName: 'Cursor Agent',
      version: '0.3.1',
      adapterApiVersion: '1.0',
      driver: 'custom',
      description: 'Cursor custom adapter',
      defaultCommand: 'cursor-agent',
      supportsStructured: true,
      supportsPty: true,
      installHint: 'npm install -g @cursor/agent-cli',
      source: 'plugin',
      pluginSource: 'linked',
      pluginDir: '/Users/dev/Projects/cursor-adapter',
      installed: false,
      resolvedBinaryPath: null
    }
  ],
  rejected: [
    {
      id: 'legacy-aider',
      displayName: 'Legacy Aider',
      version: '0.0.4',
      adapterApiVersion: '0.5',
      pluginDir: '/Users/dev/.harbor/config/agents/legacy-aider',
      pluginSource: 'managed',
      reason: 'incompatible_plugin_too_old',
      message:
        '未加载：插件版本过旧（插件 API v0.5，当前 Harbors 需要 API v1.0+），请升级该 Adapter 插件',
      upgradeHint: 'git -C ~/.harbor/config/agents/legacy-aider pull'
    },
    {
      id: 'nextgen-agent',
      displayName: 'NextGen Agent',
      version: '2.1.0',
      adapterApiVersion: '2.0',
      pluginDir: '/Users/dev/.harbor/config/agents/nextgen-agent',
      pluginSource: 'managed',
      reason: 'incompatible_host_too_old',
      message:
        '未加载：当前 Harbors 版本过旧（插件需要 API v2.0，当前为 API v1.0），请升级 Harbors',
      upgradeHint: 'brew upgrade harbors'
    }
  ]
}

afterEach(() => {
  useAgentsStore.getState().reset()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('harbor.agent AgentAdaptersPage & rejected Select warnings', () => {
  it('consumes unified target host without internal host dropdown, renders diagnostics, and requires secondary confirmation before unlinking/removing adapters', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const reqSpy = vi
      .spyOn(sharedProtocolClient, 'request')
      .mockResolvedValue({ ok: true, value: SAMPLE_SNAPSHOT })
    const callHostSpy = vi
      .spyOn(sharedProtocolClient, 'callHost')
      .mockResolvedValue({ ok: true, value: SAMPLE_SNAPSHOT })
    const uninstallSpy = vi
      .spyOn(useAgentsStore.getState(), 'uninstallPlugin')
      .mockResolvedValue({ ok: true, value: SAMPLE_SNAPSHOT })

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => {
        root.render(<AgentAdaptersPage target="" close={() => {}} status={() => {}} />)
      })

      // Zero internal targetHost Select dropdown inside the page body
      expect(document.querySelector('.hb-radix-select__trigger')).toBeNull()

      const text = document.body.textContent ?? ''
      expect(reqSpy).toHaveBeenCalledWith('agent.plugins', { action: 'list' })
      expect(text).toContain('/Users/dev/.harbor/config/agents')
      expect(text).toContain('Legacy Aider')
      expect(text).toContain('git -C ~/.harbor/config/agents/legacy-aider pull')
      expect(text).toContain('NextGen Agent')
      expect(text).toContain('brew upgrade harbors')
      expect(text).toContain('Cursor Agent')
      expect(text).toContain('npm install -g @cursor/agent-cli')

      // Click Unlink on Cursor Agent -> must open secondary confirmation dialog first
      const unlinkBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes(t('prefs.adaptersUnlink'))
      )!
      await act(async () => unlinkBtn.click())
      expect(uninstallSpy).not.toHaveBeenCalled()
      const dialog = document.querySelector('[role="dialog"]')!
      expect(dialog).not.toBeNull()
      expect(dialog.textContent).toContain('Cursor Agent')

      const confirmBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes(t('prefs.adaptersUnlink'))
      )!
      await act(async () => confirmBtn.click())
      expect(uninstallSpy).toHaveBeenCalledWith('cursor-agent', '')

      // Switching unified Header target prop routes directly to remote host
      await act(async () => {
        root.render(<AgentAdaptersPage target="peer-1" close={() => {}} status={() => {}} />)
      })
      expect(callHostSpy).toHaveBeenCalledWith('peer-1', 'agent.plugins', { action: 'list' })
    } finally {
      act(() => root.unmount())
    }
  })

  it('hides local filesystem mount/remove buttons on mobile or cross-host read-only views while keeping diagnostics', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.spyOn(sharedProtocolClient, 'request').mockResolvedValue({
      ok: true,
      value: { ...SAMPLE_SNAPSHOT, canManageLocal: false }
    })

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => {
        root.render(<AgentAdaptersPage target="" close={() => {}} status={() => {}} />)
      })

      const text = document.body.textContent ?? ''
      expect(text).toContain(t('prefs.adaptersReadonlyHost'))
      expect(text).toContain('Legacy Aider')
      expect(text).toContain('NextGen Agent')
      expect(text).not.toContain(t('prefs.adaptersAddFolder'))
      expect(text).not.toContain(t('prefs.adaptersUnlink'))
    } finally {
      act(() => root.unmount())
    }
  })

  it('formats disabled warning options for engine Select dropdowns and AgentPicker so rejected plugins never vanish silently', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const options = formatRejectedAdapterOptions(SAMPLE_SNAPSHOT.rejected, t)
    expect(options).toHaveLength(2)
    expect(options[0]).toMatchObject({
      disabled: true,
      label: `⚠ Legacy Aider（${t('prefs.adaptersSelectRejectedSuffix')}）`
    })
    expect(options[1]).toMatchObject({
      disabled: true,
      label: `⚠ NextGen Agent（${t('prefs.adaptersSelectRejectedSuffix')}）`
    })

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      act(() => {
        root.render(
          <AgentPicker
            catalog={SAMPLE_SNAPSHOT.catalog}
            selected={SAMPLE_SNAPSHOT.catalog[0]!}
            rejected={SAMPLE_SNAPSHOT.rejected}
            label="Engine"
            onSelect={() => {}}
          />
        )
      })
      const disabledBtns = document.querySelectorAll<HTMLButtonElement>(
        '.hb-agent-option--rejected[disabled]'
      )
      expect(disabledBtns).toHaveLength(2)
      expect(disabledBtns[0]?.textContent).toContain('⚠ Legacy Aider')
      expect(disabledBtns[1]?.textContent).toContain('⚠ NextGen Agent')
    } finally {
      act(() => root.unmount())
    }
  })

  it('ignores stale directory browse responses and preserves user-typed folderPath while browsing is in flight', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.spyOn(sharedProtocolClient, 'request').mockResolvedValue({
      ok: true,
      value: SAMPLE_SNAPSHOT
    })
    let resolveList!: (res: {
      ok: true
      value: {
        path: string
        parent: string | null
        directories: string[]
        nextOffset: number | null
      }
    }) => void
    vi.spyOn(useWorkspacesStore.getState(), 'listDirectories').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveList = resolve
        })
    )

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => {
        root.render(<AgentAdaptersPage target="" close={() => {}} status={() => {}} />)
      })
      const addBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes(t('prefs.adaptersAddFolder'))
      )!
      await act(async () => addBtn.click())

      const browseBtn = [
        ...document.querySelectorAll<HTMLButtonElement>('.hb-adapters-mount-box button')
      ].find((b) => b.textContent?.includes(t('prefs.adaptersBrowse')))!
      await act(async () => browseBtn.click())

      const input = document.querySelector<HTMLInputElement>('.hb-adapters-mount-box input')!
      await act(async () => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(
          input,
          '/custom/my-adapter'
        )
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })

      await act(async () => {
        resolveList({
          ok: true,
          value: {
            path: '/Users/dev',
            parent: '/Users',
            directories: ['Projects'],
            nextOffset: null
          }
        })
        await Promise.resolve()
      })
      expect(input.value).toBe('/custom/my-adapter')
    } finally {
      act(() => root.unmount())
    }
  })
})
