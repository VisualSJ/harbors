// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, vi } from 'vitest'
import { type ServerEvent, type SessionRecord } from '@harbor/contracts'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { useAgentsStore, type ChatAttachmentMeta } from '../../../../frontend/state-agents/index.js'
import { useTerminalsStore } from '../../../../frontend/state-terminals/index.js'

export const makeRecord = (sessionId: string, overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  sessionId,
  workspaceId: 'ws-1',
  cwd: '/tmp/repo',
  title: 'Instant Send Chat',
  agentMode: 'structured',
  runtimeKind: 'structured',
  agentKind: 'codex',
  status: 'dormant',
  capabilities: ['send', 'configure', 'archive', 'delete'],
  attachmentCapabilities: { images: true, files: true },
  cols: 100,
  rows: 30,
  createdAtMs: 1000,
  updatedAtMs: 1000,
  ...overrides
})

export const imageMeta: ChatAttachmentMeta = {
  id: 'att-img-1',
  name: 'diagram.png',
  mimeType: 'image/png',
  kind: 'image',
  size: 128
}

export function setupComposer() {
  let root: Root
  let serverEventListeners: Set<(event: ServerEvent) => void>
  const originalRetainHistory = useAgentsStore.getState().retainHistory

  beforeEach(() => {
    useAgentsStore.setState({ retainHistory: originalRetainHistory })
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('IntersectionObserver', undefined)
    localStorage.clear()
    serverEventListeners = new Set()
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const snap = sharedProtocolClient.getConnectionSnapshot()
    vi.spyOn(sharedProtocolClient, 'getConnectionSnapshot').mockReturnValue({
      ...snap,
      state: 'connected'
    })
    vi.spyOn(sharedProtocolClient, 'onConnectionState').mockReturnValue(() => {})
    vi.spyOn(sharedProtocolClient, 'onServerEvent').mockImplementation((listener) => {
      serverEventListeners.add(listener)
      return () => serverEventListeners.delete(listener)
    })
    root = createRoot(document.body.appendChild(document.createElement('div')))
    useAgentsStore.getState().reset()
    useAgentsStore.getState().setHistoryConnected(true)
    useTerminalsStore.getState().reset()
  })

  afterEach(() => {
    act(() => root.unmount())
    document.body.replaceChildren()
    localStorage.clear()
    useAgentsStore.getState().reset()
    useTerminalsStore.getState().reset()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const emitServerEvent = (event: ServerEvent) => {
    for (const listener of serverEventListeners) listener(event)
  }

  const textarea = (scope: ParentNode = document) =>
    scope.querySelector<HTMLTextAreaElement>('textarea')!
  const sendBtn = (scope: ParentNode = document) =>
    scope.querySelector<HTMLButtonElement>('.hb-chat__primary-btn--send')!
  const setTextarea = (value: string, scope: ParentNode = document) => {
    const el = textarea(scope)
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }

  return { get root() { return root }, emitServerEvent, textarea, sendBtn, setTextarea }
}
