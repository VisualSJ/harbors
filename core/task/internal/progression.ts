import { randomUUID } from 'node:crypto'
import { blocksTaskProgress, effectiveTaskOwner, onHostId, resourceHost, taskExecutionSessionId, type TaskCommand, type TaskRecord } from '@harbor/contracts'
import { managedTaskScope } from './domain.js'

type Kind = 'inline' | 'review' | 'dependency' | 'request' | 'blocked' | 'return' | 'final' | 'failure' | 'child'
export interface Notice {
  target: string
  owner: string
  source: string
  version: number
  kind: Kind
}
interface State {
  pending: Notice[]
  grants: { id: string; version: number; owner: string }[]
  receipts: { token?: string; owner: string; notices: Notice[]; status: 'uncertain' | 'sent' }[]
}

export function awaitingStop(t: TaskRecord) {
  return !!t.stopRequest && t.stopRequest.id !== t.stopAck
}

export function heldAbove(rows: readonly TaskRecord[], task: TaskRecord) {
  const seen = new Set([task.id])
  let parent = task.parent
  while (parent) {
    const t = rows.find(r => r.id === parent)
    if (!t || seen.has(parent) || t.manualHold || awaitingStop(t) || t.pendingDelivery || t.archived ||
        ['paused', 'pending_review', 'cancelled', 'done'].includes(t.status)) return true
    seen.add(parent)
    parent = t.parent
  }
  return false
}

// Local transport state. Changes are recorded inside the ledger transaction.
// A crashed send retains its uncertain receipt and cannot be claimed again.
export function progression(repo: { metaGet(key: string): string | undefined; metaSet(key: string, value: string): void },
  rows: () => TaskRecord[], node: () => string) {
  const key = 'progression-v1'
  const read = (): State => JSON.parse(repo.metaGet(key) ?? '{"pending":[],"grants":[],"receipts":[]}')
  const save = (state: State) => repo.metaSet(key, JSON.stringify(state))
  // Concurrent peers may independently produce the same numeric version.
  // Invalidate an outstanding claim on any actual change of its source or target.
  const revisions = new Map<string, number>()
  const listeners = new Set<(stop: string[]) => void>()
  function local(t: TaskRecord) {
    const sid = taskExecutionSessionId(t)
    if (!sid) return
    const host = resourceHost(sid)
    return host ? host === node() ? onHostId(host, sid) : undefined : sid
  }
  function authorized(t: TaskRecord, session: string, state = read()) {
    return !t.manualHold && !awaitingStop(t) && !t.parent && !t.pendingDelivery && !t.archived && t.status === 'pending_review' &&
      local(t) === session && state.grants.some(g => g.id === t.id && g.owner === session && g.version === t.version)
  }
  function record(before: TaskRecord[], after: TaskRecord[], cmd?: TaskCommand, initiator?: string) {
    const state = read()
    const prev = new Map(before.map(t => [t.id, t]))
    const next = new Map(after.map(t => [t.id, t]))
    for (const t of after) {
      if (JSON.stringify(prev.get(t.id)) !== JSON.stringify(t)) revisions.set(t.id, (revisions.get(t.id) ?? 0) + 1)
    }
    const stops = new Set<string>()
    const stopped = new Set(after.filter(t => {
      const old = prev.get(t.id)
      return old && old.status !== t.status && (t.status === 'paused' || t.status === 'cancelled')
    }).map(t => t.id))
    if (cmd?.verifyExecution) {
      state.receipts = state.receipts.filter(r => !r.notices.some(n => n.target === cmd.id))
    }
    state.grants = state.grants.filter(g => {
      const t = next.get(g.id)
      return t && authorized(t, g.owner, state) && JSON.stringify(prev.get(g.id)) === JSON.stringify(t)
    })
    state.pending = state.pending.filter(n => {
      const target = next.get(n.target)
      const source = next.get(n.source)
      return target && !target.manualHold && source && !source.archived && !target.archived && local(target) === n.owner &&
        ['in_progress', 'paused', 'pending_review'].includes(target.status) &&
        (n.kind !== 'review' || (source.parent === prev.get(source.id)?.parent && source.status === 'pending_review')) &&
        (n.kind !== 'final' || authorized(target, n.owner, state)) &&
        (!source.inlineParent || !['inline', 'return', 'request'].includes(n.kind) ||
          (source.status === 'in_progress' && !source.pendingDelivery)) &&
        (n.kind !== 'inline' || source.inlineParent) &&
        (n.kind !== 'return' || target.status === 'in_progress') &&
        (n.kind === 'dependency' || n.kind === 'child' || source.status !== 'cancelled')
    })
    function enqueue(t: TaskRecord | undefined, source: TaskRecord, kind: Kind) {
      const seen = new Set<string>()
      while (t && !taskExecutionSessionId(t) && t.parent && !seen.has(t.id)) {
        seen.add(t.id)
        t = next.get(t.parent)
      }
      if (!t || t.archived || !['in_progress', 'paused', 'pending_review'].includes(t.status)) return
      const owner = local(t)
      // A Bot already handling this step has the command result. Avoid
      // bouncing its own start or escalation straight back into its queue.
      if (!owner || (owner === initiator && (kind === 'inline' || kind === 'blocked'))) return
      const target = t.id
      state.pending = state.pending.filter(n => n.target !== target || n.source !== source.id || n.kind !== kind)
      state.pending.push({ target, owner, source: source.id, version: source.version, kind })
    }
    for (const t of after) {
      const old = prev.get(t.id)
      if (!old) continue // importing history is never an execution request
      const parent = t.parent ? next.get(t.parent) : undefined
      if (t.inlineParent && t.status === 'in_progress' && !t.pendingDelivery &&
          (old.status !== 'in_progress' || !old.inlineParent || effectiveTaskOwner(before, old) !== effectiveTaskOwner(after, t)) &&
          old.status !== 'pending_review' && effectiveTaskOwner(after, t)) {
        enqueue(t, t, 'inline')
      }
      if (t.inlineParent && t.status === 'pending_review' && old.status === t.status &&
          effectiveTaskOwner(before, old) !== effectiveTaskOwner(after, t) && effectiveTaskOwner(after, t)) {
        enqueue(parent, t, 'review')
      }
      if (old.status !== t.status || old.archived !== t.archived) {
        if (t.status === 'pending_review' && !t.archived) enqueue(parent, t, 'review')
        if (old.status === 'pending_review' && t.status === 'in_progress') enqueue(t, t, 'return')
        if (['done', 'cancelled', 'paused'].includes(t.status) && !t.archived) enqueue(parent, t, 'child')
        if (blocksTaskProgress(old) !== blocksTaskProgress(t)) {
          for (const other of after) if (other.depends.includes(t.id)) enqueue(other, t, 'dependency')
        }
      }
      if (old.depends.join() !== t.depends.join()) enqueue(t, t, 'dependency')
      if (t.manualHold && !old.manualHold) enqueue(parent, t, 'blocked')
      if (t.launchError && t.launchError !== old.launchError) enqueue(parent, t, 'failure')
      for (const entry of t.history.slice(old.history.length)) {
        if (entry.attention) enqueue(entry.attention === 'blocked' ? parent ?? t : t, t, entry.attention)
      }
      if (cmd?.finalReview === 'delegate' && t.id === cmd.id) {
        const owner = local(t)
        if (!owner) throw Error('请在负责会话所在主机授权')
        state.grants.push({ id: t.id, owner, version: t.version })
        enqueue(t, t, 'final')
      }
      const owner = local(old)
      if (!owner || !stopped.size || old.manualHold || old.archived || !['in_progress', 'pending_review'].includes(old.status)) continue
      const seen = new Set<string>()
      let current: TaskRecord | undefined = t
      while (current && !seen.has(current.id)) {
        if (stopped.has(current.id)) {
          stops.add(owner)
          break
        }
        seen.add(current.id)
        current = current.parent ? next.get(current.parent) : undefined
      }
    }
    state.receipts = state.receipts.filter(r => r.notices.every(n => next.has(n.target) && next.has(n.source)))
    if (JSON.stringify(state) !== repo.metaGet(key)) save(state)
    return [...stops]
  }
  function batches() {
    const state = read()
    const ledger = rows()
    const batches = new Map<string, Notice[]>()
    for (const n of state.pending) {
      const t = ledger.find(r => r.id === n.target)
      const source = ledger.find(r => r.id === n.source)
      if (!t || t.manualHold || awaitingStop(t) || state.receipts.some(r => r.owner === n.owner && r.status === 'uncertain') ||
          !source || source.version < n.version || local(t) !== n.owner || heldAbove(ledger, t) ||
          !managedTaskScope(ledger, n.owner, node()).includes(t) ||
          (n.kind === 'final' ? !authorized(t, n.owner, state) : t.status !== 'in_progress')) continue
      if (source.inlineParent && ['inline', 'return', 'request'].includes(n.kind) &&
          (source.status !== 'in_progress' || effectiveTaskOwner(ledger, source) !== taskExecutionSessionId(t))) continue
      const group = batches.get(n.owner) ?? []
      if (group.length >= 32) continue
      group.push(n)
      batches.set(n.owner, group)
    }
    return [...batches].map(([owner, notices]) => ({
      owner, notices, revisions: notices.map(n => [revisions.get(n.target), revisions.get(n.source)]),
      version: ledger.find(t => t.id === notices[0]!.target)!.version
    }))
  }
  function claim(batch: ReturnType<typeof batches>[number], token: string = randomUUID()) {
    if (!batches().some(b => JSON.stringify(b) === JSON.stringify(batch))) return false
    const state = read()
    state.pending = state.pending.filter(n => n.owner !== batch.owner || !batch.notices.some(x =>
      x.kind === n.kind && x.source === n.source && x.target === n.target && x.version === n.version))
    state.receipts = state.receipts.filter(r => r.owner !== batch.owner || r.status === 'uncertain')
    state.receipts.push({ owner: batch.owner, notices: batch.notices, token, status: 'uncertain' })
    save(state)
    return true
  }
  return {
    record, batches, claim,
    uncertainFor: (id: string) => read().receipts.some(r =>
      r.status === 'uncertain' && r.notices.some(n => n.target === id)),
    authorized: (t: TaskRecord, session: string) => authorized(t, session),
    project(tasks: TaskRecord[]) {
      const state = read()
      return tasks.map(t => {
        const copy = structuredClone(t)
        const owner = local(t)
        if (state.receipts.some(r => r.status === 'uncertain' && r.notices.some(n => n.target === t.id))) {
          copy.wakeUncertain = true
        }
        if (owner && authorized(t, owner, state)) copy.finalReviewDelegated = true
        return copy
      })
    },
    forget(ids: string[]) {
      const state = read()
      state.grants = state.grants.filter(g => !ids.includes(g.id))
      state.pending = state.pending.filter(n => !ids.includes(n.target) && !ids.includes(n.source))
      state.receipts = state.receipts.filter(r => !r.notices.some(n => ids.includes(n.target) || ids.includes(n.source)))
      save(state)
    },
    uncertain() {
      return read().receipts.filter(r => r.status === 'uncertain')
    },
    sent(owner: string, token: string) {
      const state = read()
      const receipt = state.receipts.findLast(r => r.owner === owner && r.token === token)
      if (receipt) receipt.status = 'sent'
      save(state)
    },
    subscribe(listener: (stop: string[]) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    notify(stop: string[]) { for (const listener of listeners) listener(stop) }
  }
}
