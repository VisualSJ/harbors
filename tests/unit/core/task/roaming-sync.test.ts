import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { HLC_MAX_DRIFT_MS, formatHlc } from '@harbor/contracts'
import { createTaskService } from '../../../../core/task/index.js'

const NODE_A = 'a'.repeat(64)
const NODE_B = 'b'.repeat(64)
const NODE_C = 'c'.repeat(64)

function syncBoth(
  left: ReturnType<typeof createTaskService>,
  right: ReturnType<typeof createTaskService>,
  leftName = 'A',
  rightName = 'B'
) {
  const fromLeft = left.exportSyncDelta({})
  const fromRight = right.exportSyncDelta({})
  const rApplied = right.applySyncBatch(left.getNodeId(), leftName, fromLeft.mutations)
  const lApplied = left.applySyncBatch(right.getNodeId(), rightName, fromRight.mutations)
  return { rApplied, lApplied }
}

it('migrates legacy integer SQLite tasks with legacy_local_id and resolves numeric aliases and short prefixes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'task-migrate-'))
  const file = join(dir, 'tasks.db')
  try {
    const legacy = new DatabaseSync(file)
    legacy.exec('CREATE TABLE tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)')
    legacy.prepare('INSERT INTO tasks(id, data) VALUES(?, ?)').run(
      1,
      JSON.stringify({
        id: 1,
        title: 'Legacy parent',
        description: '',
        acceptance: '',
        priority: 2,
        tags: ['old'],
        parent: null,
        depends: [],
        planned: null,
        due: null,
        source: '',
        archived: false,
        status: 'todo',
        version: 1,
        created: 1_000,
        author: 'user',
        history: [{ time: 1_000, action: 'create', note: '', author: 'user' }]
      })
    )
    legacy.prepare('INSERT INTO tasks(id, data) VALUES(?, ?)').run(
      2,
      JSON.stringify({
        id: 2,
        title: 'Legacy child',
        description: '',
        acceptance: '',
        priority: 2,
        tags: [],
        parent: 1,
        depends: [],
        planned: null,
        due: null,
        source: '',
        archived: false,
        status: 'todo',
        version: 1,
        created: 2_000,
        author: 'schedule #1',
        history: []
      })
    )
    legacy.close()

    const svc = createTaskService(file, { nodeId: NODE_A, now: () => 5_000 })
    try {
      const list = svc.list()
      expect(list).toHaveLength(2)
      const parent = list.find((t) => t.legacyLocalId === 1)!
      const child = list.find((t) => t.legacyLocalId === 2)!
      expect(parent.id).toMatch(/^aaaaaaaa-1$/)
      expect(child.parent).toBe(parent.id)
      expect(child.author).toBe(`schedule ${parent.id}`)

      // Legacy numeric alias works on commands
      const commented = svc.command({ action: 'comment', id: 1, note: 'via numeric alias' })
      expect(commented.id).toBe(parent.id)
      expect(commented.history.at(-1)?.note).toBe('via numeric alias')

      // Unique short prefix lookup works
      const edited = svc.command({ action: 'edit', id: 'aaaaaaaa-2', fields: { priority: 0 } })
      expect(edited.id).toBe(child.id)
      expect(edited.priority).toBe(0)
    } finally {
      svc.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('merges concurrent scalar edits, OR-Set sessionIds/tags union, Delete-Wins tombstones, and rejects >+5min clock drift', () => {
  let clockA = 1_000_000
  let clockB = 1_000_000
  const a = createTaskService(':memory:', { nodeId: NODE_A, now: () => clockA })
  const b = createTaskService(':memory:', { nodeId: NODE_B, now: () => clockB })
  try {
    const task = a.command({ action: 'create', fields: { title: 'Initial', tags: ['base'] } })
    syncBoth(a, b)

    // Concurrent offline edits to different scalars + OR-Set sessionIds/tags union
    clockA += 1_000
    clockB += 2_000
    a.command({ action: 'edit', id: task.id, fields: { title: 'Renamed by A' } })
    a.command({
      action: 'link',
      id: task.id,
      sessionId: 'sess-a',
      sessionSnapshot: { hostId: NODE_A, hostName: 'Desktop', title: 'Frontend', kind: 'project' }
    })
    b.command({ action: 'edit', id: task.id, fields: { description: 'Notes by B', tags: ['base', 'mobile'] } })
    b.command({
      action: 'link',
      id: task.id,
      sessionId: 'sess-b',
      sessionSnapshot: { hostId: NODE_B, hostName: 'Laptop', title: 'Backend', kind: 'project' }
    })

    syncBoth(a, b)

    const onA = a.list().find((t) => t.id === task.id)!
    const onB = b.list().find((t) => t.id === task.id)!
    expect(onA.title).toBe('Renamed by A')
    expect(onB.title).toBe('Renamed by A')
    expect(onA.description).toBe('Notes by B')
    expect(onB.description).toBe('Notes by B')
    expect(onA.tags).toEqual(['base', 'mobile'])
    expect(onB.tags).toEqual(['base', 'mobile'])
    // Local sessionId unprefixed on owner, host-qualified on remote!
    expect(onA.sessionIds).toContain('sess-a')
    expect(onA.sessionIds).toContain(`@${NODE_B}/sess-b`)
    expect(onB.sessionIds).toContain('sess-b')
    expect(onB.sessionIds).toContain(`@${NODE_A}/sess-a`)

    // Future >+5min drifted mutation is rejected and never advances local HLC or hijacks LWW title
    const futureHlc = formatHlc(clockA + HLC_MAX_DRIFT_MS + 60_000, 0, NODE_C)
    const driftRes = a.applySyncBatch(NODE_C, 'BadClock', [
      {
        originNodeId: NODE_C,
        originSeq: 1,
        hlc: futureHlc,
        taskUid: task.id,
        opKind: 'set_scalar',
        fieldOrSet: 'title',
        payloadJson: JSON.stringify('Hijacked title')
      }
    ])
    expect(driftRes.applied).toBe(false)
    expect(driftRes.clockDriftMs).toBeGreaterThan(HLC_MAX_DRIFT_MS)
    expect(a.list().find((t) => t.id === task.id)?.title).toBe('Renamed by A')

    // Delete-Wins: A archives & deletes offline while B edits concurrently -> stays deleted after merge
    clockA += 5_000
    a.command({ action: 'archive', id: task.id })
    a.command({ action: 'delete', id: task.id, confirmDelete: true })
    clockB += 6_000
    b.command({ action: 'edit', id: task.id, fields: { description: 'Zombie edit' } })
    syncBoth(a, b)
    expect(a.list().find((t) => t.id === task.id)).toBeUndefined()
    expect(b.list().find((t) => t.id === task.id)).toBeUndefined()
  } finally {
    a.close()
    b.close()
  }
})

it('deterministically breaks offline concurrent dependency cycles so both replicas converge to the exact same DAG', () => {
  let clockA = 2_000_000
  let clockB = 2_000_000
  const a = createTaskService(':memory:', { nodeId: NODE_A, now: () => clockA })
  const b = createTaskService(':memory:', { nodeId: NODE_B, now: () => clockB })
  try {
    const t1 = a.command({ action: 'create', fields: { title: 'Task One' } })
    const t2 = a.command({ action: 'create', fields: { title: 'Task Two' } })
    syncBoth(a, b)

    // Offline concurrent cycle: A sets t1 -> t2 earlier, B sets t2 -> t1 later
    clockA += 1_000
    a.command({ action: 'edit', id: t1.id, fields: { depends: [t2.id] } })
    clockB += 3_000
    b.command({ action: 'edit', id: t2.id, fields: { depends: [t1.id] } })

    const { rApplied, lApplied } = syncBoth(a, b)
    expect(rApplied.cycleFixes.length + lApplied.cycleFixes.length).toBeGreaterThanOrEqual(2)

    const a1 = a.list().find((t) => t.id === t1.id)!
    const a2 = a.list().find((t) => t.id === t2.id)!
    const b1 = b.list().find((t) => t.id === t1.id)!
    const b2 = b.list().find((t) => t.id === t2.id)!

    // Edge added earlier (t1 depends on t2) is broken deterministically on BOTH nodes
    expect(a1.depends).toEqual([])
    expect(b1.depends).toEqual([])
    expect(a2.depends).toEqual([t1.id])
    expect(b2.depends).toEqual([t1.id])
    expect(a1.history.some((h) => h.action === 'cycle_fix')).toBe(true)
    expect(b.listMergeBatches()[0]?.cycleFixes.length).toBe(1)
  } finally {
    a.close()
    b.close()
  }
})

it('derives deterministic in-place runIds in runs OR-Set so two offline replicas merge idempotently without duplicates', () => {
  const start = 10_000_000
  const a = createTaskService(':memory:', { nodeId: NODE_A, now: () => start })
  const b = createTaskService(':memory:', { nodeId: NODE_B, now: () => start })
  try {
    const task = a.command({
      action: 'create',
      fields: { title: 'Daily standup' },
      at: start + 60_000,
      minutes: 60
    })
    syncBoth(a, b)

    a.tick(start + 60_000)
    b.tick(start + 60_000 + 5_000)
    syncBoth(a, b)

    expect(a.list()).toHaveLength(1)
    expect(b.list()).toHaveLength(1)
    const taskA = a.list()[0]!
    const taskB = b.list()[0]!
    expect(taskA.id).toBe(task.id)
    expect(taskA.runs).toHaveLength(1)
    expect(taskB.runs).toHaveLength(1)
    expect(taskA.runs?.[0]?.runId).toBe(`interval-${start + 60_000}`)
    expect(taskB.runs?.[0]?.runId).toBe(`interval-${start + 60_000}`)
    expect(taskA.activeCycleRunId).toBe(`interval-${start + 60_000}`)
    expect(taskB.activeCycleRunId).toBe(`interval-${start + 60_000}`)
  } finally {
    a.close()
    b.close()
  }
})

it('skips tick on non-owning ledger peer for peer-owned Bot recurring tasks while owning host triggers locally', () => {
  let clock = Date.UTC(2026, 6, 1, 8, 0, 0)
  const a = createTaskService(':memory:', {
    nodeId: NODE_A,
    now: () => clock,
    isLedgerPeer: (hostId) => hostId === NODE_B,
    isPeerOnline: () => true
  })
  const b = createTaskService(':memory:', {
    nodeId: NODE_B,
    now: () => clock,
    isLedgerPeer: (hostId) => hostId === NODE_A,
    isPeerOnline: () => true
  })
  try {
    // Created on A, assigned to Bot living on ledger peer B
    const task = a.command({
      action: 'create',
      fields: { title: 'Peer B daily report', assigneeBotId: `@${NODE_B}/bot-b` },
      recurrence: {
        mode: 'calendar',
        frequency: 'daily',
        interval: 1,
        timeOfDay: '09:00',
        timeZone: 'UTC',
        missedPolicy: 'catch_up_once'
      }
    })
    const initialAt = task.schedule!.at
    syncBoth(a, b)

    // At 09:00, A ticks first — must completely skip (no schedule advance, no run, no status change)
    clock = initialAt
    a.tick(clock)
    const onA = a.list().find((t) => t.id === task.id)!
    expect(onA.status).toBe('todo')
    expect(onA.schedule!.at).toBe(initialAt)
    expect(onA.runs ?? []).toHaveLength(0)

    // B owns bot-b locally — B triggers in-place and readies local Bot dispatch
    b.tick(clock)
    const onB = b.list().find((t) => t.id === task.id)!
    expect(onB.status).toBe('in_progress')
    expect(onB.assigneeBotId).toBe('bot-b')
    expect(onB.runs).toHaveLength(1)
    expect(b.readyForBot().map((t) => t.id)).toContain(task.id)
    b.linkSession(task.id, onB.version, 'sess-b-1', undefined, 'bot-b', onB.activeLaunchId)

    // Sync back to A — A sees the run with qualified sessionId `@NODE_B/sess-b-1`
    syncBoth(a, b)
    const syncedA = a.list().find((t) => t.id === task.id)!
    expect(syncedA.runs).toHaveLength(1)
    expect(syncedA.runs?.[0]?.sessionId).toBe(`@${NODE_B}/sess-b-1`)
  } finally {
    a.close()
    b.close()
  }
})

it('performs local-only physical purge rollback on accidental merge without emitting tombstones to the peer', () => {
  let clockA = 5_000_000
  let clockB = 5_000_000
  const privateA = createTaskService(':memory:', { nodeId: NODE_A, now: () => clockA })
  const sharedB = createTaskService(':memory:', { nodeId: NODE_B, now: () => clockB })
  try {
    const aOnly = privateA.command({ action: 'create', fields: { title: 'Private secret' } })
    const aEdited = privateA.command({ action: 'create', fields: { title: 'Private then tweaked on B' } })
    const bOrig = sharedB.command({ action: 'create', fields: { title: 'Shared original' } })

    // Initial merge
    syncBoth(privateA, sharedB, 'PrivateMac', 'SharedBox')
    expect(sharedB.list().map((t) => t.title)).toEqual(
      expect.arrayContaining(['Private secret', 'Private then tweaked on B', 'Shared original'])
    )

    // Private A overwrites B's original task title
    clockA += 2_000
    privateA.command({ action: 'edit', id: bOrig.id, fields: { title: 'Overwritten by A' } })
    sharedB.applySyncBatch(NODE_A, 'PrivateMac', privateA.exportSyncDelta({}).mutations)
    expect(sharedB.list().find((t) => t.id === bOrig.id)?.title).toBe('Overwritten by A')

    // User locally edits `aEdited` on B after merge
    clockB += 10_000
    sharedB.command({ action: 'edit', id: aEdited.id, fields: { description: 'Work note on B' } })

    const preview = sharedB.previewUnmerge({ fromNodeId: NODE_A })
    expect(preview.purelyIntroduced.map((i) => i.taskUid)).toEqual([aOnly.id])
    expect(preview.dirtyLocally.map((i) => i.taskUid)).toEqual([aEdited.id])
    expect(preview.updatedExisting.map((i) => i.taskUid)).toEqual([bOrig.id])

    // Disconnect & purge while keeping dirty local edits
    const res = sharedB.unmerge({ fromNodeId: NODE_A, keepDirty: true })
    expect(res.purgedTasks).toBe(1)
    expect(res.keptDirtyTasks).toBe(1)
    expect(res.restoredTasks).toBe(1)

    expect(sharedB.list().find((t) => t.id === aOnly.id)).toBeUndefined()
    expect(sharedB.list().find((t) => t.id === aEdited.id)?.description).toBe('Work note on B')
    expect(sharedB.list().find((t) => t.id === bOrig.id)?.title).toBe('Shared original')
    expect(sharedB.listSyncPeers().find((p) => p.peerNodeId === NODE_A)?.enabled).toBe(false)

    // Crucial zero-tombstone guarantee: B's outbound delta contains NO task_delete mutations!
    const outboundFromB = sharedB.exportSyncDelta({})
    expect(outboundFromB.mutations.some((m) => m.opKind === 'task_delete')).toBe(false)
    // Even if replayed back to A, A's original private task is 100% untouched!
    privateA.applySyncBatch(NODE_B, 'SharedBox', outboundFromB.mutations)
    expect(privateA.list().find((t) => t.id === aOnly.id)?.title).toBe('Private secret')
  } finally {
    privateA.close()
    sharedB.close()
  }
})

it('migrates legacy rows with numeric/string depends, sessionIds, comments, fallbacks, and rolls back corrupt legacy rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'task-migrate-full-'))
  const file = join(dir, 'tasks.db')
  const badFile = join(dir, 'bad.db')
  try {
    const legacy = new DatabaseSync(file)
    legacy.exec('CREATE TABLE tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)')
    legacy.prepare('INSERT INTO tasks(id, data) VALUES(?, ?)').run(
      1,
      JSON.stringify({
        id: 1,
        title: 'Root',
        depends: [999, 'ext-dep'],
        parent: 888,
        sessionIds: ['s-snap', 's-plain'],
        sessionRefs: { 's-snap': { hostId: NODE_A, hostName: 'Mac', title: 'S', kind: 'project' } },
        created: 0,
        author: 42,
        history: [
          { time: 0, action: 'comment', note: 'hello', author: 'user' },
          { time: 5, action: 'create', note: '', author: 'user' }
        ]
      })
    )
    legacy.prepare('INSERT INTO tasks(id, data) VALUES(?, ?)').run(
      2,
      JSON.stringify({
        id: 2,
        title: 'Child',
        depends: [1],
        parent: 1,
        author: 'schedule #777',
        status: 'todo',
        created: 1_000,
        history: [{ time: 2_000, action: 'comment', note: 'timed', author: 'user' }]
      })
    )
    legacy.prepare('INSERT INTO tasks(id, data) VALUES(?, ?)').run(
      3,
      JSON.stringify({
        id: 3,
        title: 'NoDependsArray',
        parent: null,
        author: 'user',
        created: 1_000,
        history: []
      })
    )
    legacy.close()

    const svc = createTaskService(file, { nodeId: NODE_A, now: () => 5_000 })
    try {
      const list = svc.list()
      expect(list).toHaveLength(3)
      const root = list.find((t) => t.legacyLocalId === 1)!
      expect(root.parent).toBe('888')
      expect(root.depends).toEqual(['999', 'ext-dep'])
      expect(root.sessionIds).toEqual(['s-snap', 's-plain'])
      expect(root.author).toBe('user')
      const child = list.find((t) => t.legacyLocalId === 2)!
      expect(child.depends).toEqual([root.id])
      expect(child.author).toBe('schedule 777')
    } finally {
      svc.close()
    }

    const bad = new DatabaseSync(badFile)
    bad.exec('CREATE TABLE tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)')
    bad.prepare('INSERT INTO tasks(id, data) VALUES(?, ?)').run(1, '{not-json')
    bad.close()
    expect(() => createTaskService(badFile, { nodeId: NODE_A })).toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('preserves manual holds across sync and restart, blocking dispatch and dependents until approval', () => {
  const dir = mkdtempSync(join(tmpdir(), 'task-hold-'))
  const file = join(dir, 'tasks.db')
  let a = createTaskService(file, { nodeId: NODE_A })
  const b = createTaskService(':memory:', { nodeId: NODE_B })
  try {
    const { id } = a.command({ action: 'create', fields: { title: 'Design', assigneeBotId: 'bot' } })
    const downstream = a.command({ action: 'create', fields: { title: 'Build', depends: [id] } })
    expect(() => a.command({ action: 'pauseTask', id })).toThrow()
    const started = a.command({ action: 'start', id })
    expect(started.activeLaunchId).toBeTruthy()
    a.command({ action: 'pauseTask', id })
    a.close()
    a = createTaskService(file, { nodeId: NODE_A })
    expect(a.readyForBot()).toEqual([])
    expect(a.linkSession(id, started.version, 'late')).toBeUndefined()
    expect(() => a.command({ action: 'complete', id })).toThrow()
    expect(() => a.command({ action: 'start', id: downstream.id })).toThrow()
    syncBoth(a, b)
    expect(b.list().find(t => t.id === id)?.status).toBe('paused')
    expect(b.readyForBot()).toEqual([])
    expect(a.command({ action: 'resumeTask', id }).activeLaunchId).toBe(started.activeLaunchId)
    a.command({ action: 'submitReview', id })
    expect(a.readyForBot()).toEqual([])
    syncBoth(a, b)
    expect(b.list().find(t => t.id === id)?.status).toBe('pending_review')
    expect(a.exportSyncDelta({}).mutations.filter(m => m.fieldOrSet === 'status')
      .map(m => JSON.parse(m.payloadJson))).toEqual(['todo', 'todo', 'in_progress', 'in_progress'])
    a.command({ action: 'archive', id })
    expect(() => a.command({ action: 'start', id: downstream.id })).toThrow()
    a.command({ action: 'restore', id })
    expect(a.command({ action: 'returnReview', id }).status).toBe('in_progress')
    expect(a.readyForBot()).toEqual([])
    a.command({ action: 'submitReview', id })
    expect(() => a.command({ action: 'complete', id: downstream.id })).toThrow()
    a.command({ action: 'complete', id })
    expect(a.command({ action: 'start', id: downstream.id }).status).toBe('in_progress')
    syncBoth(a, b)
    expect(b.list().find(t => t.id === id)?.status).toBe('done')
  } finally {
    a.close()
    b.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('requires the original host for handoff and retains independent stop receipts across conflicts', () => {
  const a = createTaskService(':memory:', { nodeId: NODE_A })
  const b = createTaskService(':memory:', { nodeId: NODE_B })
  try {
    const { id } = a.command({ action: 'create', fields: { title: 'Delivery', assigneeBotId: 'bot' } })
    const started = a.command({ action: 'start', id })
    a.linkSession(id, started.version, 'owner')
    syncBoth(a, b)
    const replica = b.list()[0]!
    expect(() => b.command({ action: 'start', id, version: replica.version, newSession: true })).toThrow('原负责')
    const paused = b.command({ action: 'pauseTask', id })
    a.interruptSession('owner')
    syncBoth(a, b)
    const token = paused.stopRequest!.id
    expect(a.list()[0]).toMatchObject({ manualHold: true, status: 'paused', stopPending: true })
    expect(() => b.command({ action: 'resumeTask', id })).toThrow('核实')
    a.acknowledgeStop(id, token)
    syncBoth(a, b)
    expect(b.list()[0]).toMatchObject({ manualHold: true, stopAck: token })
    const checked = a.command({ action: 'comment', id, verifyExecution: true, note: 'checked', version: a.list()[0]!.version })
    a.command({ action: 'resumeTask', id, version: checked.version })
    syncBoth(a, b)
    const cancel = b.command({ action: 'cancel', id })
    a.command({ action: 'complete', id })
    syncBoth(a, b)
    a.acknowledgeStop(id, token)
    expect(a.list()[0]).toMatchObject({ status: 'cancelled', stopPending: true })
    a.acknowledgeStop(id, cancel.stopRequest!.id)
    syncBoth(a, b)
    expect(b.list()[0]?.stopPending).toBeUndefined()
    expect(b.list()[0]?.status).toBe('cancelled')
  } finally {
    a.close()
    b.close()
  }
})

it('retains the delegated stop identity on a lost reply and never relaunches the reservation on resume', () => {
  const a = createTaskService(':memory:', { nodeId: NODE_A })
  try {
    const bot = '@' + NODE_B + '/bot'
    const sid = '@' + NODE_B + '/sess_task_reserved'
    const { id } = a.command({ action: 'create', fields: { title: 'Delegate', assigneeBotId: bot } })
    const started = a.command({ action: 'start', id })
    a.reserveRemoteLaunch(id, started.activeLaunchId!, bot, sid)
    const stop = a.command({ action: 'pauseTask', id })
    expect(stop.stopRequest).toMatchObject({ session: sid, host: NODE_B, delegate: NODE_A })
    a.acknowledgeStop(id, stop.stopRequest!.id)
    expect(a.command({ action: 'resumeTask', id }).launchSessionId).toBe(sid)
    expect(a.readyForBot()).toEqual([])
  } finally {
    a.close()
  }
})

it('invalidates queued claims when a concurrent edit has the same numeric version', () => {
  const a = createTaskService(':memory:', { nodeId: NODE_A })
  const b = createTaskService(':memory:', { nodeId: NODE_B })
  try {
    const { id } = a.command({ action: 'create', fields: { title: 'First', assigneeBotId: 'bot' } })
    const started = a.command({ action: 'start', id })
    a.linkSession(id, started.version, 'owner')
    syncBoth(a, b)
    const requested = a.command({ action: 'comment', id, note: 'read', attention: 'request' })
    const batch = a.progress.batches()[0]!
    const edited = b.command({ action: 'edit', id, fields: { title: 'Revised' } })
    expect(edited.version).toBe(requested.version)
    syncBoth(a, b)
    expect(a.list()[0]).toMatchObject({ version: requested.version, title: 'Revised' })
    expect(a.progress.claim(batch)).toBe(false)
    expect(a.progress.claim(a.progress.batches()[0]!)).toBe(true)
  } finally {
    a.close()
    b.close()
  }
})
