// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { createHarborError, err, ok, type TaskCommand } from '@harbor/contracts'
import { sharedProtocolClient as client } from '../../../../frontend/protocol-client/index.js'
import { deliverTask, taskReceipt, tasks } from '../../../../frontend/state-tasks/index.js'
import { taskRecord } from '../feature-task/task-fixture.js'

const task = taskRecord('t', { sessionIds: ['s'] })
const action = { session: 's', content: 'private task details' }
function reserve(command: TaskCommand) {
  return ok({ ...task, version: 2, pendingDelivery: { id: command.delivery!.id, sessionId: 's' } })
}

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

it('blocks replay after a lost receipt and only updates progress after verification', async () => {
  const send = vi.spyOn(client, 'sendAgentTurn').mockResolvedValue(err(createHarborError('OUTCOME_UNKNOWN', 'lost')))
  const start = vi.spyOn(tasks, 'change').mockImplementationOnce(async command => reserve(command)).mockResolvedValue(ok({ ...task, status: 'in_progress' }))
  await deliverTask('a', task, action)
  const receipt = taskReceipt('a', task)!
  const pending = { ...task, version: 2, pendingDelivery: { id: receipt.id, sessionId: 's' } }
  expect(receipt.accepted).toBe(false)
  expect(send.mock.calls[0]?.[2]?.clientMessageId).toBe('task:t:1')
  expect(await deliverTask('a', { ...pending, sessionIds: ['other'] }, { checked: receipt.id, advance: true }))
    .toEqual({ verify: true })
  expect(taskReceipt('b', task)).toBeUndefined()
  expect(JSON.stringify(localStorage)).not.toContain(action.content)
  expect(await deliverTask('a', task, action)).toEqual({ verify: true })
  expect(start).toHaveBeenCalledTimes(1)
  localStorage.clear()
  expect(taskReceipt('a', pending)?.id).toBe(receipt.id)
  await deliverTask('a', pending, { checked: receipt.id, advance: true })
  expect(start).toHaveBeenCalledTimes(2)
  expect(start.mock.calls[1]?.[0]).toMatchObject({ version: 2, delivery: { phase: 'confirm', id: receipt.id } })
  expect(send).toHaveBeenCalledTimes(1)
  expect(taskReceipt('a', task)).toBeUndefined()
})

it('preserves the original version on conflict and never retries a send implicitly', async () => {
  const send = vi.spyOn(client, 'sendAgentTurn').mockResolvedValue(ok({}))
  const start = vi.spyOn(tasks, 'change').mockImplementationOnce(async command => reserve(command)).mockResolvedValue(err(createHarborError('CONFLICT', 'edited')))
  await deliverTask('a', task, action)
  expect(start.mock.calls[0]?.[0]).toMatchObject({ action: 'start', id: task.id, version: 1, delivery: { phase: 'reserve' } })
  expect(start.mock.calls[1]?.[0]).toMatchObject({ version: 2, delivery: { phase: 'confirm' } })
  const next = { ...task, version: 3 }
  const receipt = taskReceipt('a', next)!
  expect(receipt.accepted).toBe(true)
  await deliverTask('a', next, action)
  expect(send).toHaveBeenCalledTimes(1)
  await deliverTask('a', next, { checked: receipt.id, advance: false })
  expect(start).toHaveBeenCalledTimes(2)
  expect(taskReceipt('a', next)).toBeUndefined()
})

it('does not send when another task owns the target', async () => {
  const send = vi.spyOn(client, 'sendAgentTurn')
  vi.spyOn(tasks, 'change').mockResolvedValue(err(createHarborError('CONFLICT', 'occupied')))
  expect(await deliverTask('a', task, action)).toEqual({ error: 'occupied' })
  expect(send).not.toHaveBeenCalled()
  expect(taskReceipt('a', task)).toBeUndefined()
})
