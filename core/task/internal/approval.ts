import { isDeepStrictEqual } from 'node:util'
import type { DatabaseSync } from 'node:sqlite'
import { managedTaskDecision, TaskCommandSchema, type TaskApproval, type TaskCommand, type TaskRecord } from '@harbor/contracts'

/** Local to the task database. Never replicate approval authority in the task ledger. */
export function createTaskApprovals(db: DatabaseSync, now: () => number, node: () => string,
  resolve: (session: string, command: TaskCommand) => TaskRecord | undefined,
  execute: (item: TaskApproval, finish: (task: TaskRecord) => void) => void
) {
  db.exec(`CREATE TABLE IF NOT EXISTS task_approval (
    id TEXT PRIMARY KEY, node TEXT NOT NULL, session TEXT NOT NULL, expires INTEGER NOT NULL,
    status TEXT NOT NULL, body TEXT NOT NULL, reviewer TEXT
  )`)
  function cleanup() {
    const time = now()
    db.prepare("UPDATE task_approval SET status='expired' WHERE status='pending' AND expires<=?").run(time)
    db.prepare('DELETE FROM task_approval WHERE expires < ?').run(time - 86400000)
  }
  function decode(row: Record<string, unknown>): TaskApproval {
    return { ...JSON.parse(String(row.body)), status: row.status }
  }
  function get(id: string, session?: string) {
    cleanup()
    const row = db.prepare('SELECT * FROM task_approval WHERE id=? AND node=?').get(id, node())
    if (!row || (session !== undefined && row.session !== session)) throw Error('未找到当前范围的确认申请')
    return decode(row)
  }
  function list(session: string) {
    cleanup()
    return db.prepare("SELECT * FROM task_approval WHERE node=? AND session=? ORDER BY (status='pending') DESC, expires DESC LIMIT 30")
      .all(node(), session).map(decode)
  }
  function request(session: string, id: string, raw: TaskCommand) {
    const command = TaskCommandSchema.parse(raw)
    if (managedTaskDecision(command) !== 'confirm') throw Error('该操作不支持申请确认')
    cleanup()
    if (db.prepare('SELECT id FROM task_approval WHERE id=?').get(id)) {
      const prior = get(id, session)
      if (!isDeepStrictEqual(prior.command, JSON.parse(JSON.stringify(command)))) throw Error('申请内容已变化，请重新提交')
      return prior
    }
    const target = resolve(session, command)
    const time = now()
    const item: TaskApproval = {
      requestId: id, sessionId: session, command, status: 'pending', createdAt: time,
      targetBotId: target?.assigneeBotId ?? undefined, targetDue: target?.due ?? undefined, paused: target?.schedule?.paused,
      expiresAt: time + 15 * 60000, targetTitle: target?.title, taskId: target?.id, version: target?.version
    }
    const count = db.prepare("SELECT COUNT(*) AS n FROM task_approval WHERE session=? AND status='pending'").get(session)
    if (Number(count?.n) >= 10) throw Error('请先处理已有申请')
    db.prepare('INSERT INTO task_approval(id,node,session,expires,status,body) VALUES(?,?,?,?,?,?)')
      .run(id, node(), session, item.expiresAt, item.status, JSON.stringify(item))
    return item
  }
  function decide(id: string, allow: boolean, reviewer: string) {
    const item = get(id)
    if (item.status !== 'pending') return item
    function save(patch: Partial<TaskApproval>) {
      const updated = { ...item, ...patch }
      const result = db.prepare("UPDATE task_approval SET status=?,body=?,reviewer=? WHERE id=? AND node=? AND status='pending' AND expires>?")
        .run(updated.status, JSON.stringify(updated), reviewer, id, node(), now())
      if (!result.changes) throw Error('申请已处理或已过期')
    }
    try {
      if (!allow) save({ status: 'denied' })
      else {
        if (managedTaskDecision(item.command) !== 'confirm') throw Error('权限规则已变化，请重新申请')
        const target = resolve(item.sessionId, item.command)
        if (target?.id !== item.taskId || target?.version !== item.version) throw Error('任务已变化，请重新确认')
        // The conditional update runs inside the same transaction as the task write.
        execute(item, task => save({ status: 'applied', taskId: task.id, version: task.version, paused: task.schedule?.paused, nextRunAt: task.schedule?.paused ? undefined : task.schedule?.at }))
      }
    } catch (err) {
      if (get(id).status === 'pending') save({ status: 'failed', error: err instanceof Error ? err.message : '任务操作失败' })
    }
    return get(id)
  }
  return { get, list, request, decide }
}
