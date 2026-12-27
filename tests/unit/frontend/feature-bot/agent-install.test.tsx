// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ok, type AgentPluginsResult } from '@harbor/contracts'
import { t } from '../../../../frontend/design-system/index.js'
import { CreateBotModal } from '../../../../frontend/feature-bot/internal/BotModals.js'
import { AgentManagementDialog } from '../../../../frontend/feature-agent/index.js'
import { AgentInstallerContext, AgentInstall } from '../../../../frontend/agent-ui/index.js'
import { useAgentsStore } from '../../../../frontend/state-agents/index.js'

it('requires a current host permission and explicit confirmation for the exact CLI', async () => {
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
  const snapshot: AgentPluginsResult = {
    catalog: [entry], rejected: [], agentsDir: '', linkedDirs: [], hostApiVersion: '1.0',
    harborVersion: '0.1.0', canManageLocal: true
  }
  const store = useAgentsStore.getState()
  const detect = vi.spyOn(store, 'loadPlugins').mockResolvedValue()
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
  await click(t('agent.check'))
  expect(detect).toHaveBeenCalledExactlyOnceWith('peer', { reload: true })
  await render('peer', true)
  await click(t('agent.install'))
  expect(document.body.textContent).toContain('Demo host · peer')
  expect(document.body.textContent).toContain('@openai/codex')
  await click(t('common.cancel'))
  expect(cli).not.toHaveBeenCalled()
  await render('other', true)
  expect(button(t('agent.confirm'))).toBeUndefined()
  await click(t('agent.install'))
  await click(t('agent.confirm'))
  expect(cli).toHaveBeenCalledExactlyOnceWith('codex', 'other')
})

it('offers the local package install inside the Bot draft modal without losing the draft', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  onTestFinished(() => {
    act(() => root.unmount())
    vi.restoreAllMocks()
    useAgentsStore.getState().reset()
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  })
  const host = 'studio'
  const snapshot: AgentPluginsResult = {
    catalog: [{
      kind: 'demo', displayName: 'Demo', description: '', defaultCommand: 'demo',
      supportsStructured: true, supportsPty: false, installed: false, resolvedBinaryPath: null,
      source: 'plugin'
    }],
    rejected: [], agentsDir: '', linkedDirs: [], hostApiVersion: '1.0',
    harborVersion: '0.1.0', canManageLocal: true
  }
  const store = useAgentsStore.getState()
  const detect = vi.spyOn(store, 'loadPlugins').mockResolvedValue()
  useAgentsStore.setState({ pluginsByHost: { [host]: { snapshot, loading: false, error: null } } })
  await act(async () => root.render(
    <AgentInstallerContext.Provider value={AgentManagementDialog}>
      <CreateBotModal open host={host} hostName="Studio" structuredCatalog={[]} onClose={vi.fn()} onCreated={vi.fn()} />
    </AgentInstallerContext.Provider>
  ))
  const name = document.querySelector<HTMLElementTagNameMap['v-input']>('v-input#hb-bot-name')!
  await act(async () => {
    name.dispatchEvent(new CustomEvent('input', { detail: { value: 'Release review' }, bubbles: true }))
    document.querySelector<HTMLElement>('.hb-pref-actions v-button[type="button"]')!.click()
  })
  expect(document.querySelector('.hb-modal__subtitle')?.textContent).toBe('Studio')
  expect(document.querySelector('.hb-modal .hb-adapters-file-input')).toBeTruthy()
  expect(detect).toHaveBeenCalled()
  const local = document.querySelector<HTMLElement>('.hb-modal .hb-adapters-toolbar')!
  expect(local.querySelectorAll('v-button')).toHaveLength(3)
  expect(local.hidden).toBe(false)
  const search = document.querySelector<HTMLInputElement>('.hb-agent-shop input[type="search"]')!
  async function filter(value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, value)
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  await filter('unknown')
  expect(document.querySelector('.hb-agent-shop__row')).toBeNull()
  await filter('DEMO')
  expect(document.querySelector('.hb-agent-shop__row')?.textContent).toContain('Demo')
  expect(document.querySelector('.hb-modal')).not.toBeNull()
  expect(document.querySelector('v-input#hb-bot-name')).toBe(name)
  expect(name.value).toBe('Release review')
  await act(async () => useAgentsStore.setState({
    pluginsByHost: { [host]: { snapshot: { ...snapshot, catalog: [] }, loading: false, error: null } }
  }))
  expect(document.querySelector('.hb-agent-shop input[type="search"]')).toBeNull()
  expect(local.querySelector('a')?.getAttribute('href')).toContain('github.com/itharbors/harbors/releases')
  expect(local.hidden).toBe(false)
})
