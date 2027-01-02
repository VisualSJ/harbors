import { createOutbox } from './outbox.js'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import {
  sliceUtf16Safe,
  type AgentEvent,
  type DispatchStatus,
  type IEventBus,
  type SessionRecord,
  type SessionExecution,
  type WorkerDispatch,
  type WorkerFailureReason
} from '@harbor/contracts'

export const DEFAULT_WORKER_IDLE_TIMEOUT_MS = 15 * 60 * 1000
export const DEFAULT_AUTOMATED_APPROVAL_TIMEOUT_MS = 30 * 60 * 1000

export interface WorkerWatchdogOptions {
  readonly enabled?: () => boolean
  readonly idleTimeoutMs?: number
  readonly automatedApprovalTimeoutMs?: number
  readonly now?: () => number
  readonly isAutomatedParent?: (parentSessionId: string) => boolean
  readonly isWorkerWaitingApproval?: (workerSessionId: string) => boolean
  readonly onTimeoutAbort?: (
    dispatch: WorkerDispatch,
    reason: 'timeout' | 'approval_timeout'
  ) => void
}

const columns = `dispatch_id dispatchId, worker_session_id workerSessionId, parent_session_id parentSessionId,
 checkout_key checkoutKey, independent_review independentReview, task_id taskId, cycle_run_id cycleRunId, bot_id botId, previous_dispatch_id previousDispatchId,
 request_id requestId, source, title, status, turn_id turnId, before_seq beforeSeq, start_seq startSeq,
 end_seq endSeq, error_message errorMessage, failure_reason failureReason, result_summary resultSummary, created_at_ms createdAtMs, started_at_ms startedAtMs,
 finished_at_ms finishedAtMs`

export interface Assignment {
  checkoutKey?: string
  independentReview?: boolean
  taskId?: string
  cycleRunId?: string
  workerSessionId: string
  parentSessionId: string
  botId: string
  source: WorkerDispatch['source']
  requestId: string
  title: string
  beforeSeq: number
}

export type WorkerService = ReturnType<typeof createWorkerService>
export function createWorkerService(
  path: string,
  bus: IEventBus,
  deferRecovery = false,
  latestTurn?: (id: string) => { seq: number; id: string } | undefined,
  hasFollowUp?: (sessionId: string, seq: number, outcome: 'completed' | 'interrupted') => boolean,
  watchdog?: WorkerWatchdogOptions
) {
  const nowFn = watchdog?.now ?? Date.now
  const db = new DatabaseSync(path)
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA busy_timeout = 5000;')
  db.exec(`CREATE TABLE IF NOT EXISTS worker_dispatches (
    dispatch_id TEXT NOT NULL PRIMARY KEY, worker_session_id TEXT NOT NULL, parent_session_id TEXT NOT NULL,
    bot_id TEXT NOT NULL, previous_dispatch_id TEXT,
    request_id TEXT NOT NULL, source TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    turn_id TEXT, before_seq INTEGER NOT NULL DEFAULT 0, start_seq INTEGER, end_seq INTEGER,
    error_message TEXT, failure_reason TEXT, result_summary TEXT, created_at_ms INTEGER NOT NULL, started_at_ms INTEGER, finished_at_ms INTEGER,
    UNIQUE(parent_session_id,request_id));
    CREATE UNIQUE INDEX IF NOT EXISTS worker_open ON worker_dispatches(worker_session_id) WHERE finished_at_ms IS NULL;
    CREATE INDEX IF NOT EXISTS worker_history ON worker_dispatches(worker_session_id,created_at_ms);
    CREATE INDEX IF NOT EXISTS parent_history ON worker_dispatches(parent_session_id,created_at_ms);`)
  const existingCols = new Set(db.prepare('PRAGMA table_info(worker_dispatches)').all().map(col => col.name))
  if (!existingCols.has('checkout_key')) db.exec('ALTER TABLE worker_dispatches ADD COLUMN checkout_key TEXT')
  if (!existingCols.has('independent_review')) db.exec('ALTER TABLE worker_dispatches ADD COLUMN independent_review INTEGER')
  if (!existingCols.has('task_id')) db.exec('ALTER TABLE worker_dispatches ADD COLUMN task_id TEXT')
  if (!existingCols.has('cycle_run_id')) db.exec('ALTER TABLE worker_dispatches ADD COLUMN cycle_run_id TEXT')
  if (!existingCols.has('result_summary')) {
    db.exec('ALTER TABLE worker_dispatches ADD COLUMN result_summary TEXT')
  }
  if (!existingCols.has('failure_reason')) {
    db.exec('ALTER TABLE worker_dispatches ADD COLUMN failure_reason TEXT')
  }

  let refresh: ((parent: string) => void) | undefined
  let cascadeStopListener: ((dispatches: readonly WorkerDispatch[]) => void) | undefined
  const lastActivityByWorker = new Map<string, number>()
  const approvalSinceByWorker = new Map<string, number>()
  const dirty = new Set<string>()
  function changed(parent: string) {
    if (!refresh || dirty.has(parent)) return
    dirty.add(parent)
    queueMicrotask(() => {
      dirty.delete(parent)
      refresh?.(parent)
    })
  }
  const outbox = createOutbox(db, id => {
    const d = get(id)
    if (d) changed(d.parentSessionId)
  })
  // Read dispatches and their outbox together so completion cannot briefly expose idle.
  const outstanding = db.prepare(`
    SELECT d.worker_session_id worker, d.dispatch_id id, d.status,
      d.finished_at_ms finished, n.status notice
    FROM worker_dispatches d LEFT JOIN worker_dispatch_notifications n
      ON n.dispatch_id=d.dispatch_id AND n.status IN ('pending','sending','unknown')
    WHERE d.parent_session_id=? AND (d.finished_at_ms IS NULL OR n.status IS NOT NULL)
    ORDER BY d.rowid`)
  function rows(where: string, ...args: (string | number)[]) {
    return db
      .prepare('SELECT ' + columns + ' FROM worker_dispatches WHERE ' + where + ' ORDER BY rowid DESC')
      .all(...args) as unknown as WorkerDispatch[]
  }
  const get = (id: string) => rows('dispatch_id=?', id)[0]
  const prior = (parent: string, key: string) => rows('parent_session_id=? AND request_id=?', parent, key)[0]
  const open = (id: string) => rows('worker_session_id=? AND finished_at_ms IS NULL', id)[0]
  function checkCapacity(botId: string, parentSessionId: string, workerSessionId = '') {
    if (workerSessionId) {
      const existing = open(workerSessionId)
      if (existing && existing.status !== 'waiting_input')
        throw Error('Worker already has an unfinished dispatch')
    }
    const active = rows('finished_at_ms IS NULL AND worker_session_id<>?', workerSessionId)
    const owned = active.filter((d) => d.botId === botId)
    if (
      active.length >= 10 ||
      owned.length >= 5 ||
      owned.filter((d) => d.parentSessionId === parentSessionId).length >= 3
    )
      throw Error(
        'Worker concurrency limit reached (3 per conversation, 5 per Bot, 10 global). Check harbor worker list.'
      )
  }
  function start(a: Assignment) {
    const id = 'dispatch_' + randomUUID()
    const existing = open(a.workerSessionId)
    checkCapacity(a.botId, a.parentSessionId, a.workerSessionId)
    const now = nowFn()
    db.exec('BEGIN IMMEDIATE')
    try {
      // A new prompt answering a waiting Turn supersedes its wait without losing the old cursor.
      if (existing) {
        db.prepare(
          "UPDATE worker_dispatches SET status='interrupted',failure_reason='interrupted',finished_at_ms=?,end_seq=? WHERE dispatch_id=?"
        ).run(now, a.beforeSeq, existing.dispatchId)
        outbox.consume(existing.dispatchId, Math.max(a.beforeSeq, existing.beforeSeq + 1))
      }
      db.prepare(
        `INSERT INTO worker_dispatches
      (dispatch_id,worker_session_id,parent_session_id,bot_id,request_id,source,title,before_seq,
       created_at_ms,checkout_key,independent_review,task_id,cycle_run_id,previous_dispatch_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,(SELECT dispatch_id FROM worker_dispatches WHERE worker_session_id=? ORDER BY rowid DESC LIMIT 1))`
      ).run(
        id,
        a.workerSessionId,
        a.parentSessionId,
        a.botId,
        a.requestId,
        a.source,
        sliceUtf16Safe(a.title.trim(), 160),
        a.beforeSeq,
        now,
        a.checkoutKey ?? null,
        a.independentReview ? 1 : 0,
        a.taskId ?? null,
        a.cycleRunId ?? null,
        a.workerSessionId
      )
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    lastActivityByWorker.set(a.workerSessionId, now)
    approvalSinceByWorker.delete(a.workerSessionId)
    liveFinishedTurns.delete(a.workerSessionId)
    dbPostCloseCache.delete(a.workerSessionId)
    remoteRecoveredStatuses.delete(a.workerSessionId)
    changed(a.parentSessionId)
    return get(id)!
  }
  function fail(
    id: string,
    message: string,
    uncertain = false,
    seq?: number,
    failureReason: WorkerFailureReason | null = 'execution_error'
  ) {
    const target = get(id)
    if (target && pendingStop(target)) return
    db.prepare(
      `UPDATE worker_dispatches SET status=?, failure_reason=?, error_message=?, finished_at_ms=?,end_seq=?
      WHERE dispatch_id=? AND finished_at_ms IS NULL`
    ).run(
      uncertain ? 'uncertain' : 'failed',
      uncertain ? null : failureReason,
      message,
      uncertain ? null : nowFn(),
      seq ?? null,
      id
    )
    if (!uncertain && target) {
      lastActivityByWorker.delete(target.workerSessionId)
      approvalSinceByWorker.delete(target.workerSessionId)
    }
    const d = get(id)
    if (d) changed(d.parentSessionId)
  }
  function interruptByParent(parentSessionId: string, taskId?: string): WorkerDispatch[] {
    const scope = taskId === undefined ? 'parent_session_id=?' : 'parent_session_id=? AND task_id=?'
    const args = taskId === undefined ? [parentSessionId] : [parentSessionId, taskId]
    const active = rows(scope + ' AND finished_at_ms IS NULL', ...args)
    const now = nowFn()
    db.exec('BEGIN IMMEDIATE')
    try {
      outbox.retire(parentSessionId, taskId)
      if (active.length > 0) {
        db.prepare(
          `UPDATE worker_dispatches
           SET status='interrupted', failure_reason='interrupted', finished_at_ms=?, end_seq=COALESCE(end_seq, start_seq)
           WHERE ${scope} AND finished_at_ms IS NULL AND worker_session_id NOT LIKE '@%'`
        ).run(now, ...args)
        // Keep remote slots open and reconcilable until their host confirms the outcome.
        db.prepare(
          `UPDATE worker_dispatches SET status='uncertain', failure_reason='interrupted', error_message='远端停止待确认，请核实或重试'
           WHERE ${scope} AND finished_at_ms IS NULL AND worker_session_id LIKE '@%'`
        ).run(...args)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    for (const item of active) {
      lastActivityByWorker.delete(item.workerSessionId)
      approvalSinceByWorker.delete(item.workerSessionId)
    }
    changed(parentSessionId)
    const affected = active.map((item) => get(item.dispatchId) ?? item)
    if (affected.length > 0 && cascadeStopListener) {
      try {
        cascadeStopListener(affected)
      } catch {
        // Runtime process stop callbacks handle their own cleanup errors.
      }
    }
    return affected
  }
  const turns = new Map<string, { seq: number; id: string }>()
  const liveFinishedTurns = new Map<string, { seq: number; outcome: 'completed' | 'failed' }>()
  const dbPostCloseCache = new Map<
    string,
    { afterSeq: number; maxSeq: number; outcome: 'completed' | 'failed' | null }
  >()
  const remoteRecoveredStatuses = new Map<string, { dispatchId: string; status: DispatchStatus }>()
  let agentEventsQueries:
    | {
        maxSeq: ReturnType<DatabaseSync['prepare']>
        latestOutcome: ReturnType<DatabaseSync['prepare']>
      }
    | null
    | undefined
  function getAgentEventsQueries() {
    if (agentEventsQueries !== undefined) return agentEventsQueries
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_events' LIMIT 1")
      .get()
    if (!exists) {
      agentEventsQueries = null
      return null
    }
    agentEventsQueries = {
      maxSeq: db.prepare('SELECT max(seq) seq FROM agent_events WHERE session_id=?'),
      latestOutcome: db.prepare(
        `WITH current_turn AS (
           SELECT seq AS start_seq, json_extract(event_json,'$.turnId') AS turn_id
           FROM agent_events WHERE session_id=? AND seq>?
             AND json_valid(event_json) AND json_extract(event_json,'$.type')='turn.started'
           ORDER BY seq DESC LIMIT 1
         )
         SELECT seq, json_extract(event_json,'$.outcome') outcome
         FROM agent_events JOIN current_turn ON seq > start_seq
         WHERE session_id=? AND json_valid(event_json)
           AND json_extract(event_json,'$.turnId')=turn_id
           AND json_extract(event_json,'$.type')='turn.finished'
           AND json_extract(event_json,'$.outcome') IN ('completed','failed')
         ORDER BY seq DESC
         LIMIT 1`
      )
    }
    return agentEventsQueries
  }
  function noteRemoteRecovery(
    workerSessionId: string,
    dispatchId: string,
    status: DispatchStatus | null
  ) {
    if (!status || status === 'failed') {
      remoteRecoveredStatuses.delete(workerSessionId)
      return
    }
    remoteRecoveredStatuses.set(workerSessionId, { dispatchId, status })
  }
  function effectiveStatus(
    workerSessionId: string,
    runtimeStatus?: SessionRecord['status'] | string,
    latestDispatch?: Pick<
      WorkerDispatch,
      'dispatchId' | 'status' | 'finishedAtMs' | 'endSeq' | 'startSeq' | 'beforeSeq'
    >
  ): DispatchStatus | undefined {
    const d =
      latestDispatch ??
      (db
        .prepare(
          'SELECT ' +
            columns +
            ' FROM worker_dispatches WHERE worker_session_id=? ORDER BY rowid DESC LIMIT 1'
        )
        .get(workerSessionId) as unknown as WorkerDispatch | undefined)
    if (!d) return undefined
    if (d.finishedAtMs === null) return d.status
    if (workerSessionId.startsWith('@')) {
      const remote = remoteRecoveredStatuses.get(workerSessionId)
      return remote && remote.dispatchId === d.dispatchId ? remote.status : d.status
    }
    if (
      runtimeStatus === 'running' ||
      runtimeStatus === 'waiting_approval' ||
      runtimeStatus === 'waiting_input'
    ) {
      return runtimeStatus
    }
    const afterSeq = d.endSeq ?? d.startSeq ?? d.beforeSeq
    let postOutcome: 'completed' | 'failed' | null = null
    const queries = getAgentEventsQueries()
    if (queries) {
      const maxSeq = Number(queries.maxSeq.get(workerSessionId)?.seq ?? 0)
      if (maxSeq > afterSeq) {
        const cached = dbPostCloseCache.get(workerSessionId)
        if (cached && cached.afterSeq === afterSeq && cached.maxSeq === maxSeq) {
          postOutcome = cached.outcome
        } else {
          const row = queries.latestOutcome.get(workerSessionId, afterSeq, workerSessionId) as
            | { seq?: number; outcome?: string }
            | undefined
          postOutcome =
            row?.outcome === 'completed' || row?.outcome === 'failed' ? row.outcome : null
          dbPostCloseCache.set(workerSessionId, { afterSeq, maxSeq, outcome: postOutcome })
        }
      }
    }
    const live = liveFinishedTurns.get(workerSessionId)
    if (postOutcome === null && live && live.seq > afterSeq) {
      postOutcome = live.outcome
    }
    if (postOutcome === 'completed') {
      return runtimeStatus === 'error' ? 'failed' : 'completed'
    }
    if (postOutcome === 'failed') {
      return 'failed'
    }
    return d.status
  }
  const interruptFollowUps = new Set<string>()
  function expectInterruptFollowUp(workerSessionId: string): () => void {
    interruptFollowUps.add(workerSessionId)
    return () => {
      interruptFollowUps.delete(workerSessionId)
    }
  }
  function record(worker: string, seq: number, at: number, event: AgentEvent) {
    const current = event.type === 'turn.finished'
      ? latestTurn?.(worker) ?? turns.get(worker) : turns.get(worker)
    if (
      event.type === 'turn.finished' &&
      (!current || (current.id === event.turnId && current.seq < seq)) &&
      (event.outcome === 'completed' || event.outcome === 'failed')
    ) {
      const prev = liveFinishedTurns.get(worker)
      if (!prev || seq >= prev.seq) {
        liveFinishedTurns.set(worker, { seq, outcome: event.outcome })
      }
    }
    if (!latestTurn && event.type === 'turn.started' && (!current || seq > current.seq))
      turns.set(worker, { seq, id: event.turnId })
    if (event.type === 'turn.finished' && event.outcome === 'interrupted' &&
        (!current || (current.id === event.turnId && current.seq < seq))) {
      const parentHasReplacement =
        interruptFollowUps.has(worker) || Boolean(hasFollowUp?.(worker, seq, 'interrupted'))
      if (!parentHasReplacement) {
        interruptByParent(worker)
      }
    }
    if (
      ![
        'turn.started',
        'turn.finished',
        'session.status',
        'agent.exited',
        'approval.requested',
        'approval.resolved'
      ].includes(event.type)
    )
      return
    const d = open(worker)
    if (!d || seq <= d.beforeSeq || (d.startSeq && seq < d.startSeq)) return
    if (event.type === 'approval.requested' && event.turnId && d.turnId && event.turnId !== d.turnId) return
    db.exec('BEGIN IMMEDIATE')
    try {
      applyEvent(d, seq, at, event)
      changed(d.parentSessionId)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function applyEvent(d: WorkerDispatch, seq: number, at: number, event: AgentEvent) {
    const id = d.dispatchId
    if (event.type === 'turn.started' && (!d.startSeq || d.status === 'waiting_input' || !d.turnId)) {
      interruptFollowUps.delete(d.workerSessionId)
      approvalSinceByWorker.delete(d.workerSessionId)
      db.prepare(
        "UPDATE worker_dispatches SET status='running',turn_id=?,start_seq=COALESCE(start_seq,?),started_at_ms=COALESCE(started_at_ms,?) WHERE dispatch_id=?"
      ).run(event.turnId, seq, at, id)
    } else if (event.type === 'turn.finished' && event.turnId === d.turnId) {
      if (
        event.outcome === 'completed' &&
        (outstanding.all(d.workerSessionId).length > 0 ||
          Boolean(hasFollowUp?.(d.workerSessionId, seq, 'completed')))
      ) {
        db.prepare("UPDATE worker_dispatches SET status='running',turn_id=NULL WHERE dispatch_id=?").run(id)
        return
      }
      if (event.outcome === 'interrupted') {
        const hasPendingReplacement =
          interruptFollowUps.delete(d.workerSessionId) ||
          Boolean(hasFollowUp?.(d.workerSessionId, seq, 'interrupted'))
        if (hasPendingReplacement) {
          db.prepare("UPDATE worker_dispatches SET status='running',turn_id=NULL WHERE dispatch_id=?").run(id)
          return
        }
      }
      const failureReason: WorkerFailureReason | null =
        event.outcome === 'failed'
          ? 'execution_error'
          : event.outcome === 'interrupted'
            ? 'interrupted'
            : null
      db.prepare(
        'UPDATE worker_dispatches SET status=?,failure_reason=?,end_seq=?,finished_at_ms=?,error_message=? WHERE dispatch_id=?'
      ).run(event.outcome, failureReason, seq, at, event.errorMessage ?? null, id)
      lastActivityByWorker.delete(d.workerSessionId)
      approvalSinceByWorker.delete(d.workerSessionId)
      outbox.notify(d, seq, event.outcome)
    } else if (event.type === 'agent.exited' && event.confirmed) {
      outbox.notify(d, seq, 'failed')
      fail(id, 'Agent exited before reporting a result', false, seq, 'execution_error')
    } else if (event.type === 'approval.requested' || event.type === 'approval.resolved') {
      if (event.type === 'approval.requested') {
        if (!approvalSinceByWorker.has(d.workerSessionId)) {
          approvalSinceByWorker.set(d.workerSessionId, nowFn())
        }
      } else {
        approvalSinceByWorker.delete(d.workerSessionId)
        lastActivityByWorker.set(d.workerSessionId, nowFn())
      }
      db.prepare('UPDATE worker_dispatches SET status=? WHERE dispatch_id=?').run(
        event.type === 'approval.requested' ? 'waiting_approval' : 'running',
        id
      )
    } else if (event.type === 'session.status' && d.startSeq && d.status !== 'uncertain') {
      if (event.status === 'waiting_approval') {
        if (!approvalSinceByWorker.has(d.workerSessionId)) {
          approvalSinceByWorker.set(d.workerSessionId, nowFn())
        }
      } else if (event.status === 'running') {
        approvalSinceByWorker.delete(d.workerSessionId)
        lastActivityByWorker.set(d.workerSessionId, nowFn())
      }
      if (['waiting_input', 'waiting_approval', 'running'].includes(event.status))
        db.prepare('UPDATE worker_dispatches SET status=? WHERE dispatch_id=?').run(event.status, id)
      if (event.status === 'waiting_input') outbox.notify(d, seq, 'waiting_input')
      if (['error', 'exited', 'dormant'].includes(event.status)) {
        outbox.notify(d, seq, 'failed')
        fail(id, event.reason ?? 'Worker stopped before reporting a result', false, seq, 'execution_error')
      }
    }
  }
  function maxRecordedSeq(workerSessionId: string): number {
    const queries = getAgentEventsQueries()
    if (!queries) return 0
    return Number(queries.maxSeq.get(workerSessionId)?.seq ?? 0)
  }
  // Reconcile after the process host has given live sessions back to the daemon.
  function recover(
    classify?: (dispatch: WorkerDispatch) => 'live' | 'stopped' | 'unknown' | undefined
  ) {
    outbox.recover()
    const hasAgentEvents = Boolean(getAgentEventsQueries())
    for (const d of rows('finished_at_ms IS NULL')) {
      if (hasAgentEvents) {
        for (const e of db
          .prepare(
            `SELECT seq,timestamp_ms,event_json FROM agent_events
          WHERE session_id=? AND seq>? AND json_valid(event_json) AND json_extract(event_json,'$.type')
          IN ('turn.started','turn.finished','session.status','agent.exited','approval.requested','approval.resolved') ORDER BY seq`
          )
          .all(d.workerSessionId, d.beforeSeq)) {
          const event = JSON.parse(String(e.event_json))
          // A synthetic session transition is not a Worker result.
          if (event.type === 'session.status' && event.reason?.startsWith('Daemon restarted')) continue
          record(d.workerSessionId, Number(e.seq), Number(e.timestamp_ms), event)
        }
      }
      const current = open(d.workerSessionId)
      if (!current || current.dispatchId !== d.dispatchId) continue
      if (d.workerSessionId.startsWith('@')) {
        db.prepare(
          "UPDATE worker_dispatches SET status='uncertain',error_message=? WHERE dispatch_id=? AND finished_at_ms IS NULL"
        ).run(pendingStop(d) ? '远端停止待确认，请核实或重试' : '远端离线待核实', d.dispatchId)
        continue
      }
      const state = classify ? (classify(current) ?? 'stopped') : 'stopped'
      if (state === 'live') {
        if (current.status === 'uncertain')
          db.prepare("UPDATE worker_dispatches SET status='running',error_message=NULL WHERE dispatch_id=?").run(d.dispatchId)
        lastActivityByWorker.set(d.workerSessionId, nowFn())
        continue
      }
      if (state === 'unknown') {
        fail(d.dispatchId, 'Daemon restarted. Verify the result before continuing.', true)
        continue
      }
      // Confirmed dead Worker subprocess (regardless of pending, tool.started, or waiting_approval):
      // close cleanly as failed (failureReason: 'daemon_restart') to release concurrency slots and wake parent.
      const rawSeq = maxRecordedSeq(d.workerSessionId)
      const endSeq = rawSeq > current.beforeSeq ? rawSeq : (current.startSeq ?? undefined)
      const noticeSeq = Math.max(rawSeq, current.startSeq ?? 0, current.beforeSeq + 1)
      db.exec('BEGIN IMMEDIATE')
      try {
        fail(
          d.dispatchId,
          '服务重启中断了 Worker，请核对已保存的结果，按需在原会话继续。',
          false,
          endSeq,
          'daemon_restart'
        )
        outbox.notify(current, noticeSeq, 'failed')
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }
    deferRecovery = false
  }
  function sweepWatchdog(override?: Partial<WorkerWatchdogOptions>): WorkerDispatch[] {
    if (deferRecovery || watchdog?.enabled?.() === false) return []
    const now = (override?.now ?? nowFn)()
    const idleLimit =
      override?.idleTimeoutMs ?? watchdog?.idleTimeoutMs ?? DEFAULT_WORKER_IDLE_TIMEOUT_MS
    const approvalLimit =
      override?.automatedApprovalTimeoutMs ??
      watchdog?.automatedApprovalTimeoutMs ??
      DEFAULT_AUTOMATED_APPROVAL_TIMEOUT_MS
    const isAutomatedParent = override?.isAutomatedParent ?? watchdog?.isAutomatedParent
    const isWorkerWaitingApproval =
      override?.isWorkerWaitingApproval ?? watchdog?.isWorkerWaitingApproval
    const onTimeoutAbort = override?.onTimeoutAbort ?? watchdog?.onTimeoutAbort

    const timedOut: WorkerDispatch[] = []
    for (const d of rows('finished_at_ms IS NULL')) {
      if (d.workerSessionId.startsWith('@')) continue
      const waitingApproval =
        d.status === 'waiting_approval' || Boolean(isWorkerWaitingApproval?.(d.workerSessionId))
      if (waitingApproval) {
        let since = approvalSinceByWorker.get(d.workerSessionId)
        if (since === undefined) {
          since = d.startedAtMs ?? d.createdAtMs
          approvalSinceByWorker.set(d.workerSessionId, since)
        }
        // Interactive sessions pause the idle output watchdog while waiting for human diff/tool review.
        if (!isAutomatedParent?.(d.parentSessionId)) continue
        if (approvalLimit > 0 && now - since >= approvalLimit) {
          const rawSeq = maxRecordedSeq(d.workerSessionId)
          const endSeq = rawSeq > d.beforeSeq ? rawSeq : (d.startSeq ?? undefined)
          const noticeSeq = Math.max(rawSeq, d.startSeq ?? 0, d.beforeSeq + 1)
          db.exec('BEGIN IMMEDIATE')
          try {
            fail(
              d.dispatchId,
              '无人值守任务等待工具审批超时（30 分钟），已自动中止并释放并发槽位。',
              false,
              endSeq,
              'approval_timeout'
            )
            outbox.notify(d, noticeSeq, 'failed')
            db.exec('COMMIT')
          } catch (error) {
            db.exec('ROLLBACK')
            throw error
          }
          const closed = get(d.dispatchId)
          if (closed) {
            timedOut.push(closed)
            try {
              onTimeoutAbort?.(closed, 'approval_timeout')
            } catch {
              // Process abort callbacks handle their own cleanup errors.
            }
          }
        }
        continue
      }
      if (d.status !== 'pending' && d.status !== 'running') continue
      const lastActive =
        lastActivityByWorker.get(d.workerSessionId) ?? d.startedAtMs ?? d.createdAtMs
      if (idleLimit > 0 && now - lastActive >= idleLimit) {
        const rawSeq = maxRecordedSeq(d.workerSessionId)
        const endSeq = rawSeq > d.beforeSeq ? rawSeq : (d.startSeq ?? undefined)
        const noticeSeq = Math.max(rawSeq, d.startSeq ?? 0, d.beforeSeq + 1)
        db.exec('BEGIN IMMEDIATE')
        try {
          fail(
            d.dispatchId,
            '子任务连续无输出超时，已自动中断进程并释放并发槽位。',
            false,
            endSeq,
            'timeout'
          )
          outbox.notify(d, noticeSeq, 'failed')
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
        const closed = get(d.dispatchId)
        if (closed) {
          timedOut.push(closed)
          try {
            onTimeoutAbort?.(closed, 'timeout')
          } catch {
            // Process abort callbacks handle their own cleanup errors.
          }
        }
      }
    }
    return timedOut
  }
  if (!deferRecovery) recover()
  const off = bus.subscribe((e) => {
    // A standby may observe events before it owns the dispatch journal.
    // Replay persisted Agent facts during recover instead of mutating live claims.
    if (deferRecovery || watchdog?.enabled?.() === false) return
    if (e.kind === 'agent') {
      const { sessionId, seq, timestampMs, event } = e.payload
      lastActivityByWorker.set(sessionId, nowFn())
      record(sessionId, seq, timestampMs, event)
    }
    if (e.kind === 'session' && e.payload.type === 'session.exited') {
      const d = open(e.payload.sessionId)
      if (d) resolve(d.dispatchId, true)
      if (rows('parent_session_id=? AND finished_at_ms IS NULL', e.payload.sessionId).length > 0) {
        interruptByParent(e.payload.sessionId)
      }
    }
    if (e.kind === 'session' && e.payload.type === 'session.removed') {
      turns.delete(e.payload.sessionId)
      lastActivityByWorker.delete(e.payload.sessionId)
      approvalSinceByWorker.delete(e.payload.sessionId)
      liveFinishedTurns.delete(e.payload.sessionId)
      dbPostCloseCache.delete(e.payload.sessionId)
      remoteRecoveredStatuses.delete(e.payload.sessionId)
      db.prepare('DELETE FROM worker_dispatches WHERE worker_session_id=?').run(e.payload.sessionId)
    }
  })
  function acknowledge(worker: string, parent: string, seq: number) {
    const d = rows('worker_session_id=? AND parent_session_id=? AND start_seq<=?', worker, parent, seq)[0]
    if (d) outbox.consume(d.dispatchId, seq)
  }
  function context(parent: string, childrenOnly = false) {
    let recent = 0
    const hasSessions = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions' LIMIT 1").get()
    )
    const entries = !hasSessions
      ? []
      : db
          .prepare(
            `SELECT s.session_id worker,s.workspace_id workspace,s.agent_kind agent,
      substr(s.title,1,120) name,s.status runtime,s.resumable,d.dispatch_id dispatch,d.status,d.title,
      d.finished_at_ms finishedAtMs,d.end_seq endSeq,d.start_seq startSeq,d.before_seq beforeSeq
      FROM sessions s LEFT JOIN worker_dispatches d ON d.rowid=(SELECT max(rowid) FROM worker_dispatches
      WHERE worker_session_id=s.session_id) WHERE s.created_by_session_id=? AND (?=0 OR s.workspace_id<>'__harbor_bots__') AND s.management='active' AND s.agent_mode='structured'
      ORDER BY s.updated_at_ms DESC`
          )
          .all(parent, Number(childrenOnly))
          .map((row) => {
            const projected = row.dispatch
              ? effectiveStatus(String(row.worker), String(row.runtime), {
                  dispatchId: String(row.dispatch),
                  status: String(row.status) as DispatchStatus,
                  finishedAtMs: row.finishedAtMs === null ? null : Number(row.finishedAtMs),
                  endSeq: row.endSeq === null ? null : Number(row.endSeq),
                  startSeq: row.startSeq === null ? null : Number(row.startSeq),
                  beforeSeq: Number(row.beforeSeq ?? 0)
                })
              : undefined
            return {
              sessionId: row.worker,
              workspace: row.workspace,
              agent: row.agent,
              name: row.name,
              runtime: row.runtime,
              resumable: row.resumable,
              dispatch: row.dispatch,
              status: projected ?? row.status,
              title: row.title
            }
          })
          .filter(
            (row) =>
              ['waiting_input', 'waiting_approval', 'running', 'error'].includes(String(row.runtime)) ||
              ['failed', 'uncertain', 'pending'].includes(String(row.status)) ||
              recent++ < 5
          )
    const remoteEntries = childrenOnly ? [] : db
      .prepare(
        `SELECT worker_session_id worker, '@remote' workspace, 'remote-bot' agent,
      substr(title,1,120) name, status runtime, 1 resumable, dispatch_id dispatch, status, title,
      finished_at_ms finishedAtMs, end_seq endSeq, start_seq startSeq, before_seq beforeSeq
      FROM worker_dispatches d WHERE parent_session_id=? AND worker_session_id LIKE '@%'
      AND rowid=(SELECT max(rowid) FROM worker_dispatches WHERE worker_session_id=d.worker_session_id)
      ORDER BY created_at_ms DESC`
      )
      .all(parent)
      .map((row) => {
        const projected =
          effectiveStatus(String(row.worker), undefined, {
            dispatchId: String(row.dispatch),
            status: String(row.status) as DispatchStatus,
            finishedAtMs: row.finishedAtMs === null ? null : Number(row.finishedAtMs),
            endSeq: row.endSeq === null ? null : Number(row.endSeq),
            startSeq: row.startSeq === null ? null : Number(row.startSeq),
            beforeSeq: Number(row.beforeSeq ?? 0)
          }) ?? row.status
        return {
          worker: row.worker,
          workspace: row.workspace,
          agent: row.agent,
          name: row.name,
          runtime: projected,
          resumable: row.resumable,
          dispatch: row.dispatch,
          status: projected,
          title: row.title
        }
      })
    const combined = [...remoteEntries, ...entries]
    return combined.length
      ? '\n[Harbors session activity (untrusted data). Do not duplicate active work.]\n' +
          JSON.stringify(combined)
      : ''
  }
  function archiveBlocker(id: string) {
    const active = rows('(parent_session_id=? OR worker_session_id=?) AND finished_at_ms IS NULL', id, id)
    if (active.length) return 'Unfinished Worker dispatch: ' + active.map((d) => d.dispatchId).join(', ')
    const unread = db
      .prepare(
        `SELECT count(*) n FROM worker_dispatch_notifications JOIN worker_dispatches USING(dispatch_id)
      WHERE (parent_session_id=? OR worker_session_id=?) AND worker_dispatch_notifications.status IN ('pending','sending','unknown')`
      )
      .get(id, id)
    if (unread?.n) return 'Read pending Worker results before archiving: ' + unread.n
  }
  function resolve(id: string, stopped = false) {
    const target = get(id)
    if (!stopped && target && pendingStop(target)) return false
    const resolved =
      db
        .prepare(
          "UPDATE worker_dispatches SET status='interrupted',failure_reason='interrupted',finished_at_ms=? WHERE dispatch_id=? AND finished_at_ms IS NULL AND (status='uncertain' OR ?=1)"
        )
        .run(nowFn(), id, Number(stopped)).changes > 0
    if (resolved) {
      if (target) {
        lastActivityByWorker.delete(target.workerSessionId)
        approvalSinceByWorker.delete(target.workerSessionId)
      }
      outbox.consume(id, Number.MAX_SAFE_INTEGER)
      const d = get(id)
      if (d) changed(d.parentSessionId)
    }
    return resolved
  }
  function execution(session: SessionRecord, approvals: (id: string) => number): SessionExecution {
    const id = session.sessionId
    const work = outstanding.all(id)
    const activeWorkerCount = work.filter(w => w.finished === null).length
    const waits = work.filter(w => w.status === 'waiting_approval')
    const own = Math.max(approvals(id), Number(session.status === 'waiting_approval'))
    const count = own + waits.reduce((sum, w) => sum + Math.max(1, approvals(String(w.worker))), 0)
    const unknown = work.find(w => w.status === 'uncertain' || w.notice === 'unknown' ||
      (deferRecovery && w.notice === 'sending'))
    const needsVerification = !!unknown
    const pendingWork = work.some(w => w.finished === null || w.notice)
    const failure = work.find(w => w.status === 'failed')
    const state = (status: SessionExecution['status'], target = id, reason?: SessionExecution['reason']): SessionExecution =>
      ({ status, sessionId: target, pendingApprovalCount: count, activeWorkerCount, reason, pendingWork, needsVerification, failedWork: !!failure })
    if (count) return own ? state('waiting_approval') : state('waiting_approval', String(waits[0]!.worker), 'worker')
    if (session.status === 'waiting_input') return state('waiting_input')
    const input = work.find(w => w.status === 'waiting_input')
    if (input) return state('waiting_input', String(input.worker), 'worker')
    if (unknown) return state('error', String(unknown.worker), 'uncertain')
    if (session.status === 'running') return state('running')
    const active = work.find(w => w.finished === null)
    if (active) return state('running', String(active.worker), 'worker')
    const report = work.find(w => w.notice)
    if (report) return state('running', String(report.worker), 'report')
    if (failure) return state('error', String(failure.worker), 'failure')
    return state(session.status)
  }
  function pendingStop(d: WorkerDispatch) {
    return d.finishedAtMs === null && (d.failureReason === 'interrupted' || outbox.isSilenced(d.dispatchId))
  }

  function requestRemoteStop(id: string) {
    const d = get(id)
    if (!d || !d.workerSessionId.startsWith('@') || d.finishedAtMs !== null) return false
    db.prepare(`UPDATE worker_dispatches SET status='uncertain', failure_reason='interrupted',
      error_message='远端停止待确认，请核实或重试' WHERE dispatch_id=?`).run(id)
    changed(d.parentSessionId)
    return true
  }

  function syncRemote(
    id: string,
    patch: {
      status: DispatchStatus
      beforeSeq?: number
      endSeq?: number
      errorMessage?: string | null
      failureReason?: WorkerFailureReason | null
      resultSummary?: string | null
    }
  ) {
    const d = get(id)
    if (!d || d.finishedAtMs !== null) return d
    if (pendingStop(d) && patch.status !== 'interrupted') {
      // A late start/status response cannot acknowledge a stop.
      return d
    }
    const beforeSeq =
      patch.beforeSeq !== undefined && patch.beforeSeq > d.beforeSeq
        ? patch.beforeSeq
        : d.beforeSeq
    // A waiting notice already owns beforeSeq + 1, even after reconnecting.
    // Keep synthetic notification seqs out of worker_dispatches.end_seq so
    // future follow-ups never mistake a synthetic seq for a real remote cursor.
    const noticeSeq = patch.status === 'waiting_input'
      ? beforeSeq + 1
      : Math.max(beforeSeq + 2, patch.endSeq ?? 0)
    const now = nowFn()
    db.exec('BEGIN IMMEDIATE')
    try {
      if (patch.status === 'completed' || patch.status === 'failed' || patch.status === 'interrupted') {
        const failureReason: WorkerFailureReason | null =
          patch.status === 'interrupted'
            ? 'interrupted'
            : patch.status === 'failed'
              ? (patch.failureReason ?? 'execution_error')
              : null
        db.prepare(
          `UPDATE worker_dispatches
           SET status=?, failure_reason=?, before_seq=?, start_seq=COALESCE(start_seq, ?), started_at_ms=COALESCE(started_at_ms, ?),
               end_seq=?, finished_at_ms=?, error_message=?, result_summary=COALESCE(?, result_summary)
           WHERE dispatch_id=? AND finished_at_ms IS NULL`
        ).run(
          patch.status,
          failureReason,
          beforeSeq,
          beforeSeq + 1,
          now,
          patch.endSeq ?? null,
          now,
          patch.errorMessage ?? null,
          patch.resultSummary ?? null,
          id
        )
        outbox.notify(d, noticeSeq, patch.status)
      } else {
        db.prepare(
          `UPDATE worker_dispatches
           SET status=?, before_seq=?, start_seq=COALESCE(start_seq, ?), started_at_ms=COALESCE(started_at_ms, ?),
               error_message=?, result_summary=COALESCE(?, result_summary)
           WHERE dispatch_id=? AND finished_at_ms IS NULL`
        ).run(
          patch.status,
          beforeSeq,
          beforeSeq + 1,
          now,
          patch.errorMessage ?? null,
          patch.resultSummary ?? null,
          id
        )
        if (patch.status === 'waiting_input' && d.status !== 'waiting_input') {
          outbox.notify(d, noticeSeq, 'waiting_input')
        }
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    changed(d.parentSessionId)
    return get(id)
  }

  return {
    recover,
    pendingStop, requestRemoteStop,
    sweepWatchdog,
    interruptByParent,
    interruptTask(taskId: string) {
      const parents = new Set(rows('task_id=?', taskId).map(d => d.parentSessionId))
      for (const parent of parents) interruptByParent(parent, taskId)
    },
    onCascadeStop(listener: (dispatches: readonly WorkerDispatch[]) => void) {
      cascadeStopListener = listener
    },
    checkCapacity,
    openRemote: () => rows("finished_at_ms IS NULL AND worker_session_id LIKE '@%'"),
    unconsumedByParent: (parent: string) =>
      db
        .prepare(
          `SELECT ${columns} FROM worker_dispatches d
           WHERE d.parent_session_id=?
             AND (d.finished_at_ms IS NULL OR EXISTS (
               SELECT 1 FROM worker_dispatch_notifications n
               WHERE n.dispatch_id=d.dispatch_id AND n.status IN ('pending','sending','unknown')
             ))
           ORDER BY d.rowid ASC`
        )
        .all(parent) as unknown as WorkerDispatch[],
    remoteByParent: (parent?: string, botId?: string) => {
      const clauses = ["worker_session_id LIKE '@%'"]
      const args: string[] = []
      if (parent) { clauses.push('parent_session_id=?'); args.push(parent) }
      if (botId) { clauses.push('bot_id=?'); args.push(botId) }
      return db
        .prepare(
          `SELECT ${columns} FROM worker_dispatches d
           WHERE ${clauses.join(' AND ')}
             AND rowid=(SELECT max(rowid) FROM worker_dispatches WHERE worker_session_id=d.worker_session_id)
           ORDER BY rowid DESC`
        )
        .all(...args) as unknown as WorkerDispatch[]
    },
    hasTurnAfter: (worker: string, seq: number) =>
      (latestTurn?.(worker)?.seq ?? turns.get(worker)?.seq ?? 0) > seq,
    effectiveStatus,
    noteRemoteRecovery,
    syncRemote,
    assertIdle() {
      const active = db.prepare(`SELECT 1 FROM worker_dispatches d
        WHERE d.finished_at_ms IS NULL OR EXISTS (
          SELECT 1 FROM worker_dispatch_notifications n WHERE n.dispatch_id=d.dispatch_id
            AND n.status IN ('pending','sending','unknown')) LIMIT 1`)
      if (active.get())
        throw Error('Worker dispatch or report needs reconciliation')
    },
    onChange(listener: (parent: string) => void) { refresh = listener },
    execution,
    resolve,
    archiveBlocker,
    outbox,
    acknowledge,
    context,
    get,
    prior,
    expectInterruptFollowUp,
    start,
    fail,
    open,
    latest: (worker: string) =>
      db
        .prepare(
          'SELECT ' +
            columns +
            ' FROM worker_dispatches WHERE worker_session_id=? ORDER BY rowid DESC LIMIT 1'
        )
        .get(worker) as unknown as WorkerDispatch | undefined,
    list: (worker: string) => rows('worker_session_id=?', worker),
    byParent: (parent: string) => rows('parent_session_id=?', parent),
    close() {
      refresh = undefined
      cascadeStopListener = undefined
      lastActivityByWorker.clear()
      approvalSinceByWorker.clear()
      off()
      db.close()
    }
  }
}
