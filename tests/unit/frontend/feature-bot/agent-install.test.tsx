// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ok, type AgentPluginsResult, type AgentPluginOnlineUpdateEntry } from '@harbor/contracts'
import { t } from '../../../../frontend/design-system/index.js'
import { AgentInstall } from '../../../../frontend/feature-bot/internal/AgentInstall.js'
import { useAgentsStore } from '../../../../frontend/state-agents/index.js'

it('requires a current host permission and explicit confirmation for the exact CLI or plugin', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  onTestFinished(() => {
    act(() => root.unmount())
    vi.restoreAllMocks()
    useAgentsStore.getState().reset()
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  })
  const entry = {
    kind: 'codex', displayName: 'Codex', version: '1.0.0', icon: 'code', description: '',
    defaultCommand: 'codex', supportsStructured: true, supportsPty: true, source: 'builtin' as const,
    installed: false, resolvedBinaryPath: null
  }
  const plugin: AgentPluginOnlineUpdateEntry = {
    id: 'demo', displayName: 'Demo', description: '', localVersion: null, remoteVersion: '1.1.0',
    adapterApiVersion: '1.0', downloadUrl: 'https://example.invalid/demo.tgz',
    sha256: 'a'.repeat(64), size: 150, status: 'available_install'
  }
  const snapshot: AgentPluginsResult = {
    catalog: [entry], rejected: [], agentsDir: '', linkedDirs: [], hostApiVersion: '1.0',
    harborVersion: '0.1.0', canManageLocal: true, updates: [plugin]
  }
  const store = useAgentsStore.getState()
  const detect = vi.spyOn(store, 'loadPlugins').mockResolvedValue()
  const check = vi.spyOn(store, 'checkPluginUpdates').mockResolvedValue(ok(snapshot))
  const install = vi.spyOn(store, 'installOnlinePlugin').mockResolvedValue(ok(snapshot))
  const cli = vi.spyOn(store, 'installCli').mockResolvedValue(ok(snapshot))
  const render = (host: string, canManageLocal: boolean) => act(async () => {
    useAgentsStore.setState({ pluginsByHost: {
      [host]: { snapshot: { ...snapshot, canManageLocal }, loading: false, error: null }
    } })
    root.render(<AgentInstall key={host} host={host} hostName="Demo host" entry={entry} />)
  })
  const button = (label: string) =>
    [...document.querySelectorAll('v-button')].find(b => b.textContent.trim() === label)
  const click = (label: string) => act(async () => button(label)!.click())

  await render('peer', false)
  expect(button(t('agent.install'))).toBeUndefined()
  expect(button(t('agent.plugins'))).toBeUndefined()
  await click(t('agent.check'))
  expect(detect).toHaveBeenCalledExactlyOnceWith('peer', { reload: true })
  await render('peer', true)
  await click(t('agent.install'))
  expect(document.body.textContent).toContain('Demo host · peer')
  expect(document.body.textContent).toContain('@openai/codex')
  await click(t('common.cancel'))
  expect(cli).not.toHaveBeenCalled()
  expect(check).not.toHaveBeenCalled()
  await click(t('agent.plugins'))
  expect(check).toHaveBeenCalledExactlyOnceWith('peer')
  await click('Demo · v1.1.0')
  expect(document.body.textContent).toContain(plugin.downloadUrl)
  await render('peer', false)
  expect(button(t('agent.confirm'))!.disabled).toBe(true)
  await click(t('agent.confirm'))
  expect(install).not.toHaveBeenCalled()
  await render('other', true)
  expect(button(t('agent.confirm'))).toBeUndefined()
  expect(button('Demo · v1.1.0')).toBeUndefined()
  await click(t('agent.plugins'))
  await click('Demo · v1.1.0')
  await click(t('agent.confirm'))
  expect(install).toHaveBeenCalledExactlyOnceWith(plugin, 'other')
  await click(t('agent.install'))
  await click(t('agent.confirm'))
  expect(cli).toHaveBeenCalledExactlyOnceWith('codex', 'other')
})
