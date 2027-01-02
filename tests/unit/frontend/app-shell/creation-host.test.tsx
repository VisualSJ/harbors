// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ok } from '@harbor/contracts'
import { AddProjectModal } from '../../../../frontend/app-shell/internal/ProjectModals.js'
import { botPlugin } from '../../../../frontend/feature-bot/index.js'
import { t } from '../../../../frontend/design-system/index.js'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { useAgentsStore } from '../../../../frontend/state-agents/index.js'
import { useBotsStore } from '../../../../frontend/state-bots/index.js'
import { useWorkspacesStore } from '../../../../frontend/state-workspaces/index.js'

let root: ReturnType<typeof createRoot>
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = createRoot(document.body.appendChild(document.createElement('div')))
})
afterEach(() => {
  act(() => root.unmount())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  useAgentsStore.getState().reset()
  useBotsStore.getState().reset()
  document.body.replaceChildren()
})

it('retries the selected peer and keeps its draft when the preferred host goes offline', async () => {
  const remote = 'a'.repeat(64)
  const pane = document.body.appendChild(document.createElement('div'))
  const local = vi.spyOn(useAgentsStore.getState(), 'loadCatalog').mockResolvedValue()
  const load = vi.spyOn(useAgentsStore.getState(), 'loadPlugins').mockResolvedValue()
  vi.spyOn(sharedProtocolClient, 'callHost').mockResolvedValue(ok([]))
  const create = vi.spyOn(useBotsStore.getState(), 'createBot').mockResolvedValue(null)
  useAgentsStore.setState({ pluginsByHost: { [remote]: { snapshot: null, error: 'Catalog unavailable', loading: false } } })
  useBotsStore.getState().openCreateModal()
  const render = (online: boolean) => act(async () => {
    root.render(botPlugin.overlays[0]!.render({
      creationPane: pane, connectionKey: 'test', connected: true, remote: false, nowMs: 1,
      localName: 'Local', defaultHost: online ? remote : '',
      writableHosts: online ? [{ id: remote, name: 'Peer' }] : [], hasConfiguredPeers: true,
      hostLabel: id => id, bots: [], workspaces: [], conversations: () => [], supports: () => true,
      openSettings: vi.fn(), onSelectBot: vi.fn(), onInspectSession: vi.fn(), sessionBatchBusy: false,
      canMutateSession: () => true, archiveConversations: async () => [], onBotSessionCreated: vi.fn(),
      onProjectSessionCreated: vi.fn()
    }))
  })
  await render(true)
  expect(pane.textContent).toContain('Catalog unavailable')
  const retry = Array.from(pane.querySelectorAll('v-button')).find(b => b.textContent?.includes(t('agentModal.retryDiscovery')))!
  load.mockClear()
  await act(async () => retry.click())
  expect(load).toHaveBeenCalledExactlyOnceWith(remote)
  const name = pane.querySelector('#hb-bot-name')!.shadowRoot!.querySelector('input')!
  await act(async () => {
    name.value = 'My draft'
    name.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await render(false)
  expect(pane.textContent).toContain(t('botModal.hostUnavailable'))
  await act(async () => { pane.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true })) })
  expect(create).not.toHaveBeenCalled()
  await render(true)
  expect(name.value).toBe('My draft')
  expect(local).not.toHaveBeenCalled()
  expect(load).toHaveBeenLastCalledWith(remote)
})

it('blocks project submission when its host disappears and preserves the path for reconnect', async () => {
  const register = vi.spyOn(useWorkspacesStore.getState(), 'registerWorkspace').mockResolvedValue(null)
  const render = (unavailable: boolean) => act(async () => {
    root.render(<AddProjectModal open host="peer" canBrowse unavailable={unavailable} onCreated={vi.fn()} onClose={vi.fn()} />)
  })
  await render(false)
  const path = document.querySelector('#hb-ws-repo-path')!.shadowRoot!.querySelector('input')!
  await act(async () => {
    path.value = '/work/docs'
    path.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await render(true)
  const submit = document.querySelector<HTMLElementTagNameMap['v-button']>('v-button[type=submit]')!
  const send = () => act(async () => {
    document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }))
  })
  expect(submit.disabled).toBe(true)
  await send()
  expect(register).not.toHaveBeenCalled()
  await render(false)
  expect(submit.disabled).toBe(false)
  await send()
  expect(register).toHaveBeenCalledWith(expect.objectContaining({ host: 'peer', repoPath: '/work/docs' }))
})
