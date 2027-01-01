import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'

interface ApprovalRecord {
  requestId: string
  sessionId: string
  createdAt: number
  expiresAt: number
  status: 'pending' | 'applied' | 'denied' | 'expired' | 'failed'
  command: unknown
}

/** Per-host receipts. The caller must finish inside its own mutation transaction. */
export function createApprovalStore<T extends ApprovalRecord>(
  db: DatabaseSync, scope: string, node: () => string, now: () => number
) {
  db.exec(`CREATE TABLE IF NOT EXISTS business_approval (
    scope TEXT NOT NULL, id TEXT NOT NULL, node TEXT NOT NULL, session TEXT NOT NULL,
    expires INTEGER NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL,
    original TEXT NOT NULL, reviewer TEXT, PRIMARY KEY(scope,node,id)
  );
  CREATE INDEX IF NOT EXISTS approval_session ON business_approval(scope,node,session,status,expires);
  CREATE INDEX IF NOT EXISTS approval_expiry ON business_approval(expires)`)
  let lastCleanup: number | undefined
  function cleanup() {
    const time = now()
    if (lastCleanup !== undefined && time - lastCleanup < 60000) return
    db.prepare('DELETE FROM business_approval WHERE expires < ?').run(time - 86400000)
    lastCleanup = time
  }
  function decode(row: Record<string, unknown>): T {
    const item = JSON.parse(String(row.body)) as T
    if (item.status === 'pending' && item.expiresAt <= now()) item.status = 'expired'
    return item
  }
  function find(id: string) {
    cleanup()
    return db.prepare('SELECT * FROM business_approval WHERE scope=? AND node=? AND id=?').get(scope, node(), id)
  }
  function get(id: string, session?: string) {
    const row = find(id)
    if (!row || (session !== undefined && row.session !== session)) throw Error('未找到当前范围的确认申请')
    return decode(row)
  }
  function list(session: string) {
    cleanup()
    return db.prepare(`SELECT body FROM business_approval WHERE scope=? AND node=? AND session=?
      ORDER BY (status='pending' AND expires>?) DESC, expires DESC LIMIT 30`)
      .all(scope, node(), session, now()).map(decode)
  }
  function request(session: string, id: string, command: T['command'], prepare: () => T) {
    const prior = find(id)
    if (prior) {
      if (prior.session !== session || !isDeepStrictEqual(JSON.parse(String(prior.original)), JSON.parse(JSON.stringify(command)))) {
        throw Error('申请内容已变化，请重新提交')
      }
      return decode(prior)
    }
    const count = db.prepare(`SELECT COUNT(*) AS n FROM business_approval
      WHERE scope=? AND node=? AND session=? AND status='pending' AND expires>?`).get(scope, node(), session, now())
    if (Number(count?.n) >= 10) throw Error('请先处理已有申请')
    const item = prepare()
    db.prepare('INSERT INTO business_approval(scope,id,node,session,expires,status,body,original) VALUES(?,?,?,?,?,?,?,?)')
      .run(scope, id, node(), session, item.expiresAt, item.status, JSON.stringify(item), JSON.stringify(command))
    return item
  }
  function decide(id: string, reviewer: string, allow: boolean,
    apply: (item: T, finish: (patch: Partial<T>) => void) => void) {
    const item = get(id)
    if (item.status !== 'pending') return item
    function save(status: 'applied' | 'failed' | 'denied', patch: object) {
      const result = db.prepare(`UPDATE business_approval SET status=?,body=?,reviewer=?
        WHERE scope=? AND id=? AND node=? AND status='pending' AND expires>?`)
        .run(status, JSON.stringify({ ...item, ...patch, status }), reviewer, scope, id, node(), now())
      if (!result.changes) throw Error('申请已处理或已过期')
    }
    try {
      if (allow) apply(item, patch => save('applied', patch))
      else save('denied', {})
    } catch (err) {
      if (get(id).status === 'pending') save('failed', { error: err instanceof Error ? err.message : '操作失败' })
    }
    return get(id)
  }
  return { get, list, request, decide }
}
