// @vitest-environment happy-dom
import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createHarborError, err, hostKey, ok, RPC_METHOD, type TaskApproval } from '@harbor/contracts'
import { TaskApprovalDock } from '../../../../frontend/feature-agent-chat/internal/TaskApprovalDock.js'
import { AgentChatPane } from '../../../../frontend/feature-agent-chat/internal/AgentChatPane.js'
import { sharedProtocolClient as client, type ConnectionSnapshot } from '../../../../frontend/protocol-client/index.js'
import { useAgentsStore } from '../../../../frontend/state-agents/index.js'
import { makeRecord, setupComposer } from './optimistic-send-fixture.js'

const composer = setupComposer()
const host = 'b'.repeat(64)
const remote = hostKey(host, 'sess')
const row = (sessionId = 'sess'): TaskApproval => ({
  requestId: '00000000-0000-4000-8000-000000000001', sessionId, status: 'pending',
  createdAt: Date.now(), expiresAt: Date.now() + 90000, targetTitle: 'Release',
  command: { action: 'edit', id: 'task-1', version: 3, fields: { acceptance: 'verify '.repeat(700) + 'END' } }
})
let notify: (snapshot: ConnectionSnapshot) => void
beforeEach(() => {
  vi.useFakeTimers()
  vi.mocked(client.onConnectionState).mockImplementation(listener => {
    notify = listener
    listener(client.getConnectionSnapshot())
    return () => {}
  })
})
afterEach(() => { vi.useRealTimers() })

function connect(state: ConnectionSnapshot['state']) {
  const snapshot = { ...client.getConnectionSnapshot(), state }
  vi.mocked(client.getConnectionSnapshot).mockReturnValue(snapshot)
  notify(snapshot)
}
const mount = (sessionId = 'sess', active = true) => act(async () => {
  composer.root.render(<TaskApprovalDock sessionId={sessionId} active={active} />)
})
const allow = () => document.querySelector<HTMLElement>('.hb-chat__task-approvals .hb-btn--primary')
const deny = () => document.querySelector<HTMLElement>('.hb-chat__task-approvals .hb-chat__deny-btn')
const content = () => document.body.textContent!

it('mounts in the original composer, shows full acceptance and sends only one explicit remote decision', async () => {
  const item = row(remote)
  const rpc = vi.spyOn(client, 'callHost').mockResolvedValueOnce(ok([item, { ...row(), targetTitle: 'foreign' }]))
    .mockResolvedValueOnce(ok({ ...item, status: 'applied', taskId: 'task-1', version: 4 }))
  const record = makeRecord(remote, { status: 'idle' })
  useAgentsStore.setState({ retainHistory: () => () => {} })
  vi.spyOn(client, 'call').mockResolvedValue(ok({ version: 1, turn: 0, items: [] }))
  await act(async () => { composer.root.render(<AgentChatPane sessionId={remote} record={record} />) })
  expect(rpc).toHaveBeenCalledWith(host, RPC_METHOD.TASK_APPROVAL, { action: 'list', sessionId: remote })
  expect(content()).toContain('END')
  expect(content()).not.toContain('foreign')
  expect(rpc).toHaveBeenCalledTimes(1)
  await act(async () => { allow()!.click(); allow()!.click() })
  expect(rpc).toHaveBeenCalledTimes(2)
  expect(rpc).toHaveBeenLastCalledWith(host, 'task.approval', {
    action: 'decide', requestId: item.requestId, decision: 'allow'
  })
  expect(allow()).toBeNull()
  expect(content()).toContain('v4')
})

it('reconciles a lost decision via list, never replays it and shows a failed receipt', async () => {
  const item = row()
  const rpc = vi.spyOn(client, 'callHost').mockResolvedValueOnce(ok([item]))
    .mockResolvedValueOnce(err(createHarborError('OUTCOME_UNKNOWN', 'lost')))
    .mockResolvedValue(ok([{ ...item, status: 'failed', error: 'version mismatch' }]))
  await mount()
  await act(async () => { deny()!.click() })
  expect(rpc).toHaveBeenNthCalledWith(2, '', 'task.approval', {
    action: 'decide', requestId: item.requestId, decision: 'deny'
  })
  expect(content()).toContain('version mismatch')
  expect(allow()).toBeNull()
  await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
  expect(rpc.mock.calls.map(c => (c[2] as {action: string}).action)).toEqual(['list', 'decide', 'list', 'list'])
})

it('drops stale sessions and in-flight results across reconnect, pauses hidden polling', async () => {
  let finish!: () => void
  const rpc = vi.spyOn(client, 'callHost').mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve(ok([row()]))
  })).mockResolvedValueOnce(ok([{ ...row(remote), targetTitle: 'remote only' }])).mockResolvedValue(ok([]))
  await mount()
  await mount(remote)
  await act(async () => { finish() })
  expect(content()).toContain('remote only')
  await act(async () => { connect('connecting'); await vi.advanceTimersByTimeAsync(20000) })
  expect(allow()).toBeNull()
  expect(rpc).toHaveBeenCalledTimes(2)
  await act(async () => { connect('connected') })
  expect(rpc).toHaveBeenCalledTimes(3)
  expect(allow()).toBeNull()
  await mount(remote, false)
  await act(async () => { await vi.advanceTimersByTimeAsync(30000) })
  expect(rpc).toHaveBeenCalledTimes(3)
})

it('silently stops polling unsupported services', async () => {
  const rpc = vi.spyOn(client, 'callHost').mockResolvedValue(err(createHarborError('NOT_FOUND', 'Unknown RPC method')))
  await mount()
  await act(async () => { await vi.advanceTimersByTimeAsync(60000) })
  expect(rpc).toHaveBeenCalledTimes(1)
  expect(content()).toBe('')
})

it('limits confirmation to supported commands and prevents expired submissions', async () => {
  const at = Date.now() + 100000
  const commands: TaskApproval['command'][] = [
    { action: 'create', at, fields: { title: 'nightly' } }, { action: 'schedule', id: 'task-2', at },
    { action: 'delete', id: 'task-3' }, { action: 'edit', id: 'task-4', fields: { launchSafetyMode: 'bypass' } }
  ]
  const rpc = vi.spyOn(client, 'callHost').mockResolvedValue(ok(commands.map((command, i) => ({
    ...row(), command, requestId: String(i), expiresAt: at - 99999
  }))))
  await mount()
  expect(document.querySelectorAll('.hb-chat__task-approvals .hb-btn--primary')).toHaveLength(2)
  await act(async () => { await vi.advanceTimersByTimeAsync(10); allow()!.click() })
  expect(rpc).toHaveBeenCalledTimes(1)
})

it('does not overwrite the reconnect snapshot with a late decision reply or replay the write', async () => {
  const item = row()
  let finish!: () => void
  const rpc = vi.spyOn(client, 'callHost').mockResolvedValueOnce(ok([item]))
    .mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(ok({ ...item, status: 'failed', error: 'obsolete result' }))
    }))
    .mockResolvedValue(ok([{ ...item, status: 'applied', taskId: 'task-1', version: 8 }]))
  await mount()
  await act(async () => { allow()!.click() })
  await act(async () => { connect('connecting') })
  expect(allow()).toBeNull()
  await act(async () => { connect('connected') })
  await act(async () => { finish() })
  expect(content()).toContain('v8')
  expect(content()).not.toContain('obsolete result')
  expect(rpc.mock.calls.map(c => (c[2] as {action: string}).action)).toEqual(['list', 'decide', 'list'])
})

it('refreshes pending requests on the shorter interval and presents remote decisions read-only', async () => {
  const item = row()
  const rpc = vi.spyOn(client, 'callHost').mockResolvedValueOnce(ok([item]))
    .mockResolvedValue(ok([{ ...item, status: 'denied' }]))
  await mount()
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(rpc).toHaveBeenCalledTimes(2)
  expect(allow()).toBeNull()
  expect(deny()).toBeNull()
  expect(content()).toContain(item.requestId)
})

const edit = () => document.querySelector<HTMLElement>('.hb-chat__approval-edit')
const field = (name: string) =>
  document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`.hb-chat__approval-fields [name="${name}"]`)
function change(name: string, value: string) {
  const control = field(name)!
  const prototype = control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  act(() => {
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(control, value)
    control.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

it('previews only original editable fields and sends the changed values after polling and reconnect', async () => {
  const item = row(remote)
  item.command = {
    action: 'create', fields: { title: 'Before', description: 'Text', acceptance: '', priority: 2 },
    recurrence: { mode: 'calendar', frequency: 'daily', timeOfDay: '09:00', timeZone: 'Asia/Shanghai' }
  }
  const rpc = vi.spyOn(client, 'callHost').mockResolvedValue(ok([item]))
  await mount(remote)
  act(() => edit()!.click())
  expect(document.querySelectorAll('.hb-chat__approval-fields label')).toHaveLength(4)
  expect(field('priority')).toBeNull()
  expect(field('timeZone')).toBeNull()
  change('title', 'After')
  change('description', '')
  change('acceptance', 'A\nB')
  change('timeOfDay', '18:45')
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(field('title')!.value).toBe('After')
  await act(async () => { connect('connecting') })
  await act(async () => { connect('connected') })
  expect(field('acceptance')!.value).toBe('A\nB')
  expect(JSON.parse(document.querySelector('pre')!.textContent!)).toEqual({
    ...item.command, fields: { title: 'After', description: '', acceptance: 'A\nB', priority: 2 },
    recurrence: { ...item.command.recurrence, timeOfDay: '18:45' }
  })
  expect(rpc.mock.calls.every(c => (c[2] as { action: string }).action === 'list')).toBe(true)
  rpc.mockResolvedValueOnce(ok({ ...item, status: 'applied' }))
  await act(async () => { allow()!.click() })
  expect(rpc).toHaveBeenLastCalledWith(host, 'task.approval', {
    action: 'decide', requestId: item.requestId, decision: 'allow',
    changes: { title: 'After', description: '', acceptance: 'A\nB', timeOfDay: '18:45' }
  })
})

it('cancels locally, omits unchanged fields and never exposes fields absent from the request', async () => {
  const item = row()
  const rpc = vi.spyOn(client, 'callHost').mockResolvedValueOnce(ok([item]))
    .mockResolvedValueOnce(ok({ ...item, status: 'applied' }))
  await mount()
  act(() => edit()!.click())
  expect(document.querySelectorAll('.hb-chat__approval-fields label')).toHaveLength(1)
  change('acceptance', 'discard')
  act(() => document.querySelector<HTMLElement>('.hb-chat__approval-cancel')!.click())
  expect(rpc).toHaveBeenCalledTimes(1)
  expect(content()).not.toContain('discard')
  act(() => edit()!.click())
  expect(field('acceptance')!.value).toBe(item.command.fields!.acceptance)
  change('acceptance', 'temporary')
  change('acceptance', item.command.fields!.acceptance!)
  await act(async () => { allow()!.click() })
  expect(rpc).toHaveBeenLastCalledWith('', 'task.approval', {
    action: 'decide', requestId: item.requestId, decision: 'allow'
  })
})

it('blocks invalid or stale edits and hides editing on commands without editable fields', async () => {
  const item = row()
  item.command = { action: 'create', at: Date.now() + 60000, fields: { title: 'original' } }
  const rpc = vi.spyOn(client, 'callHost').mockResolvedValueOnce(ok([item]))
    .mockResolvedValueOnce(ok([{ ...item, command: { ...item.command, fields: { title: 'changed' } } }]))
    .mockResolvedValueOnce(ok([{ ...item, command: { action: 'schedule', id: 'task-1', at: item.command.at } }]))
  await mount()
  act(() => edit()!.click())
  change('title', '   ')
  act(() => allow()!.click())
  change('title', 'draft')
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(field('title')!.value).toBe('draft')
  expect(document.querySelector('[role="alert"]')).toBeTruthy()
  act(() => allow()!.click())
  expect(rpc).toHaveBeenCalledTimes(2)
  act(() => document.querySelector<HTMLElement>('.hb-chat__approval-cancel')!.click())
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(edit()).toBeNull()
  expect(allow()).toBeTruthy()
})
