import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { RequestParams, SessionInteraction } from '@harbor/contracts'

type Response = RequestParams<'session.respond'>
export function interactionAnswer(card: SessionInteraction, reply: Response) {
  if (card.id !== reply.requestId || card.busy) throw Error('请求已更新，请核对最新内容')
  const { action, note, selections = [] } = reply
  if (card.kind === 'review' ? !['accept', 'reject'].includes(action) :
      card.checkpoint ? !['confirm', 'reject'].includes(action) : !['confirm', 'discuss'].includes(action))
    throw Error('操作与请求不符')
  const choices = action === 'confirm' ? card.choices ?? [] : []
  if (choices.length !== selections.length) throw Error('请回答全部问题')
  const answers = choices.map(({ question, options }, i) => {
    const value = selections[i]!
    const answer = typeof value === 'number' ? options[value] : value
    if (!answer) throw Error('选项已变更')
    return question + ' → ' + answer
  })
  const text = [...answers, note].filter(Boolean).join('\n')
  if ((!text && action !== 'accept' && !(card.checkpoint && action === 'confirm')) || text.length > 8000)
    throw Error('请填写回答或修改意见，合计最多 8000 字')
  return text
}

// One open card per conversation. Each replacement gets a new ID so a stale
// click cannot answer a revised question. Never replay a send after a crash.
export function createInteractions(path: string) {
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE IF NOT EXISTS session_interactions(
    id TEXT PRIMARY KEY NOT NULL, session TEXT NOT NULL, card TEXT NOT NULL,
    created INTEGER NOT NULL, outcome TEXT, answer TEXT, updated INTEGER NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS session_open_interaction
      ON session_interactions(session) WHERE outcome IS NULL`)
  const find = db.prepare('SELECT card FROM session_interactions WHERE session=? AND outcome IS NULL')
  const finish = db.prepare('UPDATE session_interactions SET outcome=?, answer=?, updated=? WHERE session=? AND id=? AND outcome IS NULL')
  const busy = new Set<string>()
  function pending(session: string): SessionInteraction | undefined {
    const row = find.get(session)
    if (row) return { ...JSON.parse(String(row.card)), busy: busy.has(session) }
  }
  return {
    pending,
    request({sessionId, kind, text, choices, replace}: RequestParams<'session.request'>) {
      const current = pending(sessionId)
      if (current?.busy || current?.id !== replace || (current && (kind !== 'confirm' || current.kind !== kind)))
        throw Error('已有待处理请求或请求已更新')
      const card: SessionInteraction = { id: randomUUID(), kind, text, choices }
      const now = Date.now()
      db.exec('BEGIN IMMEDIATE')
      try {
        if (replace) finish.run('replaced', null, now, sessionId, replace)
        db.prepare('INSERT INTO session_interactions(id,session,card,created,updated) VALUES(?,?,?,?,?)')
          .run(card.id, sessionId, JSON.stringify(card), now, now)
        db.exec('COMMIT')
      } catch (error) { db.exec('ROLLBACK'); throw error }
      return card.id
    },
    async respond(input: Response, send: (text: string, readOnly: boolean) => Promise<void>) {
      const { sessionId, action } = input
      const card = pending(sessionId)
      if (!card) throw Error('请求已处理')
      const answer = interactionAnswer(card, input)
      busy.add(sessionId)
      try {
        if (action !== 'accept') {
          const message = action === 'discuss' ? '仅讨论，保留待确认事项。不要执行或派发。如需修订请使用 harbor session request --replace ' + card.id + ' --question "..."'
            : action === 'reject' ? '验收打回，请修改后重新提交验收。' : '已确认，请继续。此回答不授予工具权限。'
          await send(message + '\n' + answer, action === 'discuss')
        }
        if (action !== 'discuss') finish.run(action, answer, Date.now(), sessionId, card.id)
      } finally { busy.delete(sessionId) }
    },
    remove(session: string) { db.prepare('DELETE FROM session_interactions WHERE session=?').run(session) },
    close() { db.close() }
  }
}
