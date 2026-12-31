// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentPluginsResult, DefaultsRow } from '@harbor/contracts'
import { AgentPicker, formatRejectedAdapterOptions } from '../../../../frontend/agent-ui/index.js'
import { t } from '../../../../frontend/design-system/index.js'
import { AgentManagementDialog, AgentAdaptersPage, joinBrowseChildPath, usagePlugin } from '../../../../frontend/feature-agent/index.js'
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
      version: '0.1.6',
      builtinVersion: '0.1.0',
      hasOverride: true,
      icon: 'code',
      description: 'OpenAI Codex coding agent',
      defaultCommand: 'codex',
      supportsStructured: true,
      supportsPty: true,
      source: 'builtin',
      pluginSource: 'managed',
      pluginDir: '/Users/dev/.harbor/config/agents/codex',
      installed: true,
      resolvedBinaryPath: '/usr/local/bin/codex'
    },
    {
      kind: 'claude',
      displayName: 'Claude Code',
      version: '0.1.0',
      builtinVersion: '0.1.0',
      hasOverride: false,
      icon: 'unsafe-unknown-icon-name',
      description: 'Anthropic Claude coding agent',
      defaultCommand: 'claude',
      supportsStructured: true,
      supportsPty: true,
      source: 'builtin',
      installed: true,
      resolvedBinaryPath: '/usr/local/bin/claude'
    },
    {
      kind: 'cursor-agent',
      displayName: 'Cursor Agent',
      version: '0.3.1',
      adapterApiVersion: '1.0',
      driver: 'custom',
      icon: 'sparkles',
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
  it('shows list loading, permits parallel installs and restores real progress on reopen', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const entries = ['one', 'two'].map(id => ({
      id, displayName: id, description: id, localVersion: null, remoteVersion: '1.0.0',
      adapterApiVersion: '1.0', status: 'available_install' as const,
      downloadUrl: 'https://example.org/' + id, sha256: 'a'.repeat(64), size: 100
    }))
    const snapshot = { ...SAMPLE_SNAPSHOT, catalog: [], updates: entries, transfers: [] }
    let finishList!: () => void
    let first = true
    vi.spyOn(sharedProtocolClient, 'request').mockImplementation(async method => {
      if (method !== 'agent.plugins') return { ok: true, value: snapshot }
      if (first) {
        first = false
        await new Promise<void>(resolve => { finishList = resolve })
        return { ok: true, value: snapshot }
      }
      return { ok: true, value: { ...snapshot, transfers: [
        { id: 'one', phase: 'downloading', received: 37, total: 100 },
        { id: 'two', phase: 'installing' }
      ] } }
    })
    const finish: Array<() => void> = []
    const call = vi.spyOn(sharedProtocolClient, 'call').mockImplementation(() => new Promise(resolve => {
      finish.push(() => resolve({ ok: true, value: snapshot }))
    }))
    const root = createRoot(document.body.appendChild(document.createElement('div')))
    const page = <AgentAdaptersPage installOnly target="" close={() => {}} status={() => {}} />
    try {
      await act(async () => root.render(page))
      expect(document.querySelector('.hb-agent-shop__spin')).toBeTruthy()
      await act(async () => finishList())
      const buttons = document.querySelectorAll<HTMLElement>('.hb-agent-shop__row v-button')
      await act(async () => buttons[0]!.click())
      expect(document.querySelector('.hb-agent-shop__row [role="status"]')).toBeTruthy()
      await act(async () => buttons[1]!.click())
      expect(call).toHaveBeenCalledTimes(2)
      await act(async () => root.render(null))
      await act(async () => root.render(page))
      expect(document.querySelector('progress')?.value).toBe(37)
      expect(document.querySelectorAll('.hb-agent-shop__row [role="status"]')).toHaveLength(2)
    } finally {
      act(() => root.unmount())
      await act(async () => finish.forEach(done => done()))
    }
  })

  it('opens the marketplace in the preview, merges updates and keeps cached results during a slow check', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers()
    const updates = SAMPLE_SNAPSHOT.catalog.slice(0, 2).map(agent => ({
      id: agent.kind, displayName: agent.displayName, description: agent.description,
      localVersion: agent.version!, remoteVersion: '1.0.0', adapterApiVersion: '1.0',
      status: 'update_available' as const, downloadUrl: 'https://example.org/' + agent.kind,
      sha256: 'a'.repeat(64), size: 45
    }))
    const snapshot = { ...SAMPLE_SNAPSHOT, updates, checkedAt: '2026-10-05T10:00:00Z' }
    vi.spyOn(sharedProtocolClient, 'request').mockResolvedValue({ ok: true, value: snapshot })
    vi.spyOn(useAgentsStore.getState(), 'loadQuotas').mockResolvedValue(undefined)
    let fail!: () => void
    const check = vi.spyOn(useAgentsStore.getState(), 'checkPluginUpdates')
      .mockImplementationOnce(() => new Promise(resolve => {
        fail = () => resolve({ ok: false, error: { code: 'UNAVAILABLE', message: 'GitHub timeout' } })
      }))
      .mockResolvedValue({ ok: true, value: snapshot })
    const install = vi.spyOn(useAgentsStore.getState(), 'installOnlinePlugin').mockResolvedValue({ ok: true, value: snapshot })
    const root = createRoot(document.body.appendChild(document.createElement('div')))
    const View = usagePlugin.page.View
    try {
      await act(async () => root.render(<View active />))
      expect(check).not.toHaveBeenCalled()
      await act(async () => document.querySelector<HTMLElement>('v-button[aria-label="Install agent"],v-button[aria-label="安装 Agent"]')!.click())
      expect(document.querySelector('.hb-agent-preview .hb-agent-shop')).toBeTruthy()
      expect(document.querySelector('.hb-modal')).toBeNull()
      const toolbar = document.querySelector('.hb-agent-preview .hb-adapters-toolbar__actions')!
      expect(toolbar.querySelectorAll('v-button')).toHaveLength(3)
      expect(toolbar.closest('details')).toBeNull()
      expect(toolbar.compareDocumentPosition(document.querySelector('.hb-agent-shop')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(check).toHaveBeenCalledTimes(1)
      expect(document.querySelectorAll('.hb-agent-shop__row')).toHaveLength(3)
      expect(document.querySelector('.hb-agent-shop__row')?.textContent).toContain('v0.1.6 → v1.0.0')
      const retry = document.querySelector<HTMLElement>('.hb-agent-shop__check')!
      await act(async () => { retry.click(); await vi.advanceTimersByTimeAsync(5100) })
      expect(check).toHaveBeenCalledTimes(1)
      expect(document.querySelector('.hb-agent-shop__notice')?.textContent).toContain('GitHub')
      await act(async () => fail())
      expect(document.querySelector('.hb-agent-shop__notice details')?.hasAttribute('open')).toBe(false)
      expect(document.querySelectorAll('.hb-agent-shop__row')).toHaveLength(3)
      await act(async () => retry.click())
      expect(check).toHaveBeenCalledTimes(2)
      await act(async () => document.querySelectorAll<HTMLElement>('.hb-agent-shop__bar v-button')[2]!.click())
      expect(document.querySelectorAll('.hb-agent-shop__row')).toHaveLength(2)
      await act(async () => document.querySelector<HTMLElement>('.hb-agent-shop__bar .hb-btn--primary')!.click())
      expect(install.mock.calls.map(([entry]) => entry.id)).toEqual(['codex', 'claude'])
    } finally {
      act(() => root.unmount())
      vi.useRealTimers()
    }
  })

  it('checks only on request and pins the chosen online package in the install dialog', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const empty = { ...SAMPLE_SNAPSHOT, catalog: [] }
    vi.spyOn(sharedProtocolClient, 'request').mockResolvedValue({ ok: true, value: empty })
    const entry = {
      id: 'codex', displayName: 'Codex CLI', description: 'Online', localVersion: null,
      remoteVersion: '0.1.0', adapterApiVersion: '1.0', status: 'available_install' as const,
      downloadUrl: 'https://example.org/codex.harbor-agent', sha256: 'a'.repeat(64), size: 45
    }
    const call = vi.spyOn(sharedProtocolClient, 'call')
      .mockResolvedValueOnce({ ok: true, value: { ...empty, updates: [entry] } })
      .mockResolvedValueOnce({ ok: true, value: { ...SAMPLE_SNAPSHOT, installedPluginId: 'codex' } })
    const onInstalled = vi.fn()
    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => {
        root.render(<AgentAdaptersPage installOnly onInstalled={onInstalled} target="" close={() => {}} status={() => {}} />)
      })
      expect(call).not.toHaveBeenCalled()
      await act(async () => document.querySelector<HTMLElement>('.hb-agent-shop__check')!.click())
      expect(call).toHaveBeenCalledWith('agent.plugins', { action: 'checkUpdates' }, 75000)
      await act(async () => document.querySelector<HTMLElement>('.hb-agent-shop__row v-button')!.click())
      expect(call).toHaveBeenCalledWith('agent.plugins', {
        action: 'installOnline', pluginId: 'codex',
        expectedPackage: { version: entry.remoteVersion, sha256: entry.sha256, downloadUrl: entry.downloadUrl }
      }, 75000)
      expect(onInstalled).toHaveBeenCalledWith(SAMPLE_SNAPSHOT.catalog[0])
    } finally {
      act(() => root.unmount())
    }
  })

  it('consumes unified target host without internal host dropdown, renders hot-updated built-in version badges, and requires secondary confirmation with optional purgeData', async () => {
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
      expect(document.querySelector('.hb-select')).toBeNull()

      const text = document.body.textContent ?? ''
      expect(reqSpy).toHaveBeenCalledWith('agent.plugins', { action: 'list' })
      expect(text).toContain('/Users/dev/.harbor/config/agents')
      expect(text).toContain(
        t('prefs.adaptersSourceHotUpdated', { version: '0.1.6', builtinVersion: '0.1.0' })
      )
      expect(text).toContain(t('prefs.adaptersSourceBuiltinVersion', { version: '0.1.0' }))
      expect(text).toContain(t('prefs.adaptersRestoreBuiltin'))
      expect(text).toContain('Legacy Aider')
      expect(text).toContain('NextGen Agent')
      expect(text).toContain('Cursor Agent')

      // Click Unlink on Cursor Agent -> opens secondary confirmation dialog; default purgeData=false
      const unlinkBtn = [...document.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')].find((b) =>
        b.textContent?.includes(t('prefs.adaptersUnlink'))
      )!
      await act(async () => unlinkBtn.click())
      expect(uninstallSpy).not.toHaveBeenCalled()
      const dialog = document.querySelector('[role="dialog"]')!
      expect(dialog).not.toBeNull()
      expect(dialog.textContent).toContain('Cursor Agent')
      const purge = dialog.querySelector('v-checkbox')!
      expect(purge.closest('label')).toBeNull()
      expect(dialog.querySelector('label')?.htmlFor).toBe(purge.id)
      expect(purge.checked).toBe(false)
      await act(async () => purge.click())
      expect(purge.checked).toBe(true)
      expect(uninstallSpy).not.toHaveBeenCalled()
      await act(async () => purge.click())
      expect(purge.checked).toBe(false)

      const confirmBtn = [...dialog.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')].find((b) =>
        b.textContent?.includes(t('prefs.adaptersUnlink'))
      )!
      await act(async () => confirmBtn.click())
      expect(uninstallSpy).toHaveBeenCalledWith('cursor-agent', '', { purgeData: false })

      // Click Restore Built-in on Codex CLI with purge checkbox checked -> passes purgeData: true
      const restoreBtn = [...document.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')].find((b) =>
        b.textContent?.includes(t('prefs.adaptersRestoreBuiltin'))
      )!
      await act(async () => restoreBtn.click())
      const restoreDialog = document.querySelector('[role="dialog"]')!
      expect(restoreDialog.textContent).toContain('0.1.0')
      const checkbox = restoreDialog.querySelector<HTMLInputElement>('v-checkbox')!
      await act(async () => checkbox.click())
      const confirmRestoreBtn = [
        ...restoreDialog.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')
      ].find((b) => b.textContent?.includes(t('prefs.adaptersRestoreBuiltin')))!
      await act(async () => confirmRestoreBtn.click())
      expect(uninstallSpy).toHaveBeenCalledWith('codex', '', { purgeData: true })

      // Switching unified Header target prop routes directly to remote host
      await act(async () => {
        root.render(<AgentAdaptersPage target="peer-1" close={() => {}} status={() => {}} />)
      })
      expect(callHostSpy).toHaveBeenCalledWith('peer-1', 'agent.plugins', { action: 'list' })
    } finally {
      act(() => root.unmount())
    }
  })

  it('supports .harbor-agent package upload via installPackage', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.spyOn(sharedProtocolClient, 'request').mockResolvedValue({
      ok: true,
      value: SAMPLE_SNAPSHOT
    })

    const onInstalled = vi.fn()
    const installPkgSpy = vi
      .spyOn(useAgentsStore.getState(), 'installPluginPackage')
      .mockResolvedValue({ ok: true, value: { ...SAMPLE_SNAPSHOT, installedPluginId: 'codex' } })

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => {
        root.render(<AgentAdaptersPage onInstalled={onInstalled} target="" close={() => {}} status={() => {}} />)
      })

      // Upload .harbor-agent package via hidden file input
      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
      expect(fileInput).not.toBeNull()
      const pkgBytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xaa, 0xbb])
      const fakeFile = new File([pkgBytes], 'demo-0.1.0.harbor-agent', {
        type: 'application/octet-stream'
      })
      Object.defineProperty(fileInput, 'files', { value: [fakeFile], configurable: true })
      await act(async () => {
        fileInput.dispatchEvent(new Event('change', { bubbles: true }))
        await vi.waitFor(() => {
          expect(installPkgSpy).toHaveBeenCalledWith(Buffer.from(pkgBytes).toString('base64'), '')
        })
      })
      expect(onInstalled).toHaveBeenCalledWith(SAMPLE_SNAPSHOT.catalog[0])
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
      expect(text).not.toContain(t('prefs.adaptersInstallPackage'))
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
      const addBtn = [...document.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')].find((b) =>
        b.textContent?.includes(t('prefs.adaptersAddFolder'))
      )!
      await act(async () => addBtn.click())

      const browseBtn = [
        ...document.querySelectorAll<HTMLButtonElement>('.hb-adapters-mount-box :is(button, v-button)')
      ].find((b) => b.textContent?.includes(t('prefs.adaptersBrowse')))!
      await act(async () => browseBtn.click())

      const input = document.querySelector<HTMLInputElement>('.hb-adapters-mount-box v-input')!
      await act(async () => {
        const control = input.shadowRoot?.querySelector('input') ?? input
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), 'value')!.set!.call(control, '/custom/my-adapter')
        control.dispatchEvent(new Event('input', { bubbles: true }))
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

  it('P3-3: joins Windows backslash and POSIX slash remote directory paths accurately during directory browsing', async () => {
    expect(joinBrowseChildPath('/Users/dev', 'Projects')).toBe('/Users/dev/Projects')
    expect(joinBrowseChildPath('/', 'Users')).toBe('/Users')
    expect(joinBrowseChildPath('C:\\', 'Users')).toBe('C:\\Users')
    expect(joinBrowseChildPath('C:\\Users\\dev', 'Adapters')).toBe('C:\\Users\\dev\\Adapters')

    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.spyOn(sharedProtocolClient, 'request').mockResolvedValue({
      ok: true,
      value: SAMPLE_SNAPSHOT
    })
    const listDirsSpy = vi
      .spyOn(useWorkspacesStore.getState(), 'listDirectories')
      .mockResolvedValue({
        ok: true,
        value: {
          path: 'C:\\Users\\dev',
          parent: 'C:\\Users',
          directories: ['Adapters'],
          nextOffset: null
        }
      })

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => {
        root.render(<AgentAdaptersPage target="" close={() => {}} status={() => {}} />)
      })
      const addBtn = [...document.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')].find((b) =>
        b.textContent?.includes(t('prefs.adaptersAddFolder'))
      )!
      await act(async () => addBtn.click())

      const browseBtn = [
        ...document.querySelectorAll<HTMLButtonElement>('.hb-adapters-mount-box :is(button, v-button)')
      ].find((b) => b.textContent?.includes(t('prefs.adaptersBrowse')))!
      await act(async () => browseBtn.click())

      const dirItem = document.querySelector<HTMLButtonElement>('.hb-adapters-browser__item')!
      expect(dirItem).not.toBeNull()
      await act(async () => dirItem.click())

      expect(listDirsSpy).toHaveBeenLastCalledWith('C:\\Users\\dev\\Adapters', undefined, undefined, '')
      const input = document.querySelector<HTMLInputElement>('.hb-adapters-mount-box v-input')!
      expect(input.value).toBe('C:\\Users\\dev\\Adapters')
    } finally {
      act(() => root.unmount())
    }
  })

  it('keeps failed permission edits and closes the defaults dialog only after a successful retry', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const close = vi.fn()
    let attempts = 0
    vi.spyOn(sharedProtocolClient, 'request').mockImplementation(async (method, params) => {
      if (method === 'settings.read') return { ok: true, value: { rows: [], codex: [], modelOptions: [] } }
      if (method === 'settings.save') {
        expect(params).toMatchObject({ scope: 'agent', id: 'claude', values: { safetyMode: 'plan' } })
        if (++attempts === 1) return { ok: false, error: { code: 'INTERNAL', message: 'save failed' } }
        return { ok: true, value: { ...(params as DefaultsRow), version: 1 } }
      }
      return { ok: true, value: SAMPLE_SNAPSHOT }
    })
    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => {
        root.render(<AgentManagementDialog host="" detailKind="claude" onClose={close} />)
      })
      const permission = [...document.querySelectorAll('.hb-pref-form v-select')].at(-1)!
      await act(async () => {
        permission.dispatchEvent(new CustomEvent('change', { detail: { value: 'plan' }, bubbles: true }))
      })
      const save = () => [...document.querySelectorAll<HTMLElement>('.hb-pref-form v-button')]
        .find(button => button.textContent === t('common.save'))!.click()
      await act(async () => save())
      expect(document.body.textContent).toContain('save failed')
      expect(close).not.toHaveBeenCalled()
      await act(async () => save())
      expect(attempts).toBe(2)
      expect(close).toHaveBeenCalledTimes(1)
    } finally {
      act(() => root.unmount())
    }
  })

  it('removes host preferences while retaining independent per-plugin model + effort + permission configuration on AgentAdaptersPage', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    let savedRows: import('@harbor/contracts').DefaultsRow[] = [
      { scope: 'global', id: '', version: 1, values: { agent: 'codex' } },
      {
        scope: 'agent',
        id: 'codex',
        version: 2,
        values: { model: 'gpt-5-codex', effort: 'high', safetyMode: 'auto' }
      }
    ]

    const snapshotWithEfforts: AgentPluginsResult = {
      ...SAMPLE_SNAPSHOT,
      catalog: SAMPLE_SNAPSHOT.catalog.map((entry) =>
        entry.kind === 'claude'
          ? { ...entry, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] }
          : entry
      )
    }

    const reqSpy = vi
      .spyOn(sharedProtocolClient, 'request')
      .mockImplementation(async (method: string, params?: unknown) => {
        if (method === 'agent.plugins') {
          return { ok: true, value: snapshotWithEfforts }
        }
        if (method === 'settings.read') {
          return {
            ok: true,
            value: {
              rows: structuredClone(savedRows),
              codex: [{ name: 'gpt-5-codex', levels: ['low', 'medium', 'high'] }],
              modelOptions: [
                {
                  kind: 'codex',
                  input: 'catalog' as const,
                  models: [{ name: 'gpt-5-codex', levels: ['low', 'medium', 'high'] }]
                },
                {
                  kind: 'claude',
                  input: 'text' as const,
                  models: [],
                  effortLevels: ['low', 'medium', 'high', 'xhigh', 'max']
                }
              ]
            }
          }
        }
        if (method === 'settings.save') {
          const incoming = params as import('@harbor/contracts').DefaultsRow
          const nextRow = { ...incoming, version: incoming.version + 1 }
          savedRows = [
            ...savedRows.filter((r) => !(r.scope === incoming.scope && r.id === incoming.id)),
            nextRow
          ]
          return { ok: true, value: nextRow }
        }
        return { ok: true, value: snapshotWithEfforts }
      })

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => {
        root.render(<AgentAdaptersPage target="" close={() => {}} status={() => {}} />)
      })

      // A legacy global row must not expose host selection controls.
      const cards = [...document.querySelectorAll<HTMLElement>('.hb-adapter-card')]
      const codexCard = cards.find((c) => c.textContent?.includes('Codex CLI'))!
      const claudeCard = cards.find((c) => c.textContent?.includes('Claude Code'))!
      expect(codexCard.textContent).toContain('gpt-5-codex · high')
      expect(document.body.textContent).not.toMatch(/设为默认 Agent|Set as default|Default Agent|默认 Agent/)

      const expandClaudeBtn = [...claudeCard.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')].find(
        (b) => b.textContent?.includes(t('prefs.adaptersConfigureDefaults'))
      )!
      await act(async () => {
        expandClaudeBtn.click()
      })

      const triggers = [...claudeCard.querySelectorAll<HTMLButtonElement>('.hb-select')]
      // Claude has 2 Select dropdowns (Reasoning effort + Default permissions) and 1 text Input (Default model)
      expect(triggers).toHaveLength(2)
      const effortTrigger = triggers[0]!
      await act(async () => {
        effortTrigger.shadowRoot!.querySelector<HTMLElement>('[part=trigger]')!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true })
        )
      })
      expect(effortTrigger.hasAttribute('open')).toBe(true)
      const xhighOpt = [...effortTrigger.shadowRoot!.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (el) => el.textContent?.trim() === 'xhigh'
      )!
      expect(xhighOpt).toBeTruthy()
      await act(async () => {
        xhighOpt.click()
      })
      // Wait for Radix Select portal to unmount cleanly
      await vi.waitFor(() => {
        expect(document.querySelector('v-select[open]')).toBeNull()
      })

      const saveBtn = [...claudeCard.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')].find(
        (b) => b.textContent === t('common.save')
      )!
      await act(async () => {
        saveBtn.click()
      })

      expect(reqSpy).toHaveBeenCalledWith('settings.save', {
        scope: 'agent',
        id: 'claude',
        version: 0,
        values: { effort: 'xhigh' }
      })
      expect(claudeCard.textContent).toContain(`${t('prefs.cliDefault')} · xhigh`)
    } finally {
      act(() => root.unmount())
    }
  })

  it('renders detected CLI version badges, matched generational compatibility profiles, gentle legacy upgrade hints, and expandable compatibility tables', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const compatSnapshot: AgentPluginsResult = {
      ...SAMPLE_SNAPSHOT,
      catalog: [
        {
          ...SAMPLE_SNAPSHOT.catalog[0]!,
          detectedCliVersion: '0.180.0',
          matchedCliProfileId: 'app-server',
          upgradeHint: 'npm install -g @openai/codex@latest',
          cliCompatibility: {
            recommended: '>=0.110.0',
            profiles: [
              {
                id: 'app-server',
                range: '>=0.110.0',
                label: 'Persistent app-server JSON-RPC',
                labelZh: '常驻 app-server 双向 JSON-RPC'
              },
              {
                id: 'legacy-exec',
                range: '<0.110.0',
                label: 'Legacy per-turn exec --json',
                labelZh: '旧版单轮 exec --json 兼容模式',
                legacy: true
              }
            ]
          }
        },
        {
          ...SAMPLE_SNAPSHOT.catalog[1]!,
          detectedCliVersion: '0.2.90',
          matchedCliProfileId: 'legacy-stream',
          upgradeHint: 'claude update',
          cliCompatibility: {
            recommended: '>=1.0.0',
            profiles: [
              {
                id: 'modern-stream',
                range: '>=1.0.0',
                label: 'Modern stream-json (--effort)',
                labelZh: '现代 stream-json 协议'
              },
              {
                id: 'legacy-stream',
                range: '<1.0.0',
                label: 'Legacy stream-json fallback',
                labelZh: '早期 stream-json 兼容模式',
                legacy: true
              }
            ]
          }
        }
      ]
    }

    vi.spyOn(sharedProtocolClient, 'request').mockResolvedValue({
      ok: true,
      value: compatSnapshot
    })

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => {
        root.render(<AgentAdaptersPage target="" close={() => {}} status={() => {}} />)
      })

      const cards = [...document.querySelectorAll<HTMLElement>('.hb-adapter-card')]
      const codexCard = cards.find((c) => c.textContent?.includes('Codex CLI'))!
      const claudeCard = cards.find((c) => c.textContent?.includes('Claude Code'))!

      // Modern Codex shows CLI v0.180.0 + app-server (>=0.110.0) without legacy upgrade banner
      expect(codexCard.textContent).toContain(
        t('prefs.adaptersCliVersionBadge', { version: '0.180.0' })
      )
      expect(codexCard.textContent).toContain('app-server (>=0.110.0)')
      expect(codexCard.querySelector('.hb-adapter-card__compat-legacy')).toBeNull()

      // Legacy Claude (<1.0.0) shows CLI v0.2.90 + legacy-stream (<1.0.0) + gentle upgrade suggestion + upgrade command
      expect(claudeCard.textContent).toContain(
        t('prefs.adaptersCliVersionBadge', { version: '0.2.90' })
      )
      expect(claudeCard.textContent).toContain('legacy-stream (<1.0.0)')
      const legacyNotice = claudeCard.querySelector('.hb-adapter-card__compat-legacy')!
      expect(legacyNotice).not.toBeNull()
      expect(legacyNotice.textContent).toContain('>=1.0.0')
      expect(legacyNotice.textContent).toContain('claude update')

      // Expand Codex CLI compatibility matrix table -> highlights active app-server row
      const toggleBtn = [...codexCard.querySelectorAll('v-button')].find((b) =>
        b.textContent?.includes(t('prefs.adaptersCompatTableToggle'))
      )!
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false')
      await act(async () => {
        toggleBtn.click()
      })
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('true')
      const compatTable = codexCard.querySelector('.hb-adapter-card__compat-table')!
      expect(compatTable).not.toBeNull()
      expect(compatTable.textContent).toContain(
        t('prefs.adaptersCompatRecommended', { range: '>=0.110.0' })
      )
      const activeRow = compatTable.querySelector('.hb-adapter-card__compat-row--active')!
      expect(activeRow).not.toBeNull()
      expect(activeRow.textContent).toContain('>=0.110.0')
      expect(activeRow.textContent).toContain(t('prefs.adaptersCompatActiveBadge'))
    } finally {
      act(() => root.unmount())
    }
  })
})
