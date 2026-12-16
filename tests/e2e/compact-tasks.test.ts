import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'

it('compacts offline without losing comments, links, terminal states or session data', () => {
  const home = mkdtempSync(join(tmpdir(), 'compact-'))
  const data = join(home, 'data')
  const file = join(data, 'state.db')
  const run = (...args: string[]) => execFileSync(process.execPath, ['scripts/compact-tasks.mjs',home,...args], {stdio:'pipe'})
  try {
    mkdirSync(join(data,'task-artifacts'),{recursive:true})
    writeFileSync(join(data,'task-artifacts','sample'),'saved')
    const db = new DatabaseSync(file)
    db.exec(`
      CREATE TABLE tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL);
      CREATE TABLE task_deliveries(task INTEGER, version INTEGER, data TEXT);
      INSERT INTO task_deliveries VALUES(1,3,'old');
      CREATE TABLE sessions(id TEXT);
      INSERT INTO sessions VALUES('s');
    `)
    const statuses = ['done','needs_me','cancelled','todo','running','failed','waiting','queued','review']
    for (const [i,status] of statuses.entries()) {
      const record = {id:i+1, status, archived:i===2, version:7, title:'example', runs:[{session:'s',start:2,end:3}],
        history:['create','session','question','comment','submit',i===0?'accept':'progress'].map((action,time)=>({
          action,time,author:'user',note:action==='session'?'s':action
        })), pendingEvent:2, attention:'review', deliveryVersion:3}
      db.prepare('INSERT INTO tasks VALUES(?,?)').run(i+1,JSON.stringify(record))
    }
    db.close()
    run()
    expect(readdirSync(home)).toEqual(['data'])
    run('--apply')
    run('--apply')
    const backups = join(home,'backups')
    expect(readdirSync(backups)).toHaveLength(1)
    const snapshot = join(backups,readdirSync(backups)[0]!)
    expect(readFileSync(join(snapshot,'task-artifacts','sample'),'utf8')).toBe('saved')
    const copy = new DatabaseSync(join(snapshot,'state.db'),{readOnly:true})
    expect(copy.prepare('SELECT data FROM task_deliveries').get()?.data).toBe('old')
    copy.close()
    const after = new DatabaseSync(file,{readOnly:true})
    const rows = after.prepare('SELECT data FROM tasks ORDER BY id').all().map(r=>JSON.parse(String(r.data)))
    expect(rows.map(t=>t.status)).toEqual(['done','in_progress','cancelled','todo',...Array(5).fill('in_progress')])
    expect(rows[2].archived).toBe(true)
    expect(rows[0].history).toEqual([
      {action:'create',time:0,author:'user',note:'create'},
      {action:'link',time:1,author:'user',note:'',session:'s'},
      {action:'comment',time:3,author:'user',note:'comment'},
      {action:'complete',time:5,author:'user',note:''}
    ])
    expect(rows[0]).not.toHaveProperty('runs')
    expect(after.prepare("SELECT 1 FROM sqlite_master WHERE name='task_deliveries'").get()).toBeUndefined()
    expect(after.prepare('SELECT id FROM sessions').get()?.id).toBe('s')
    after.close()
  } finally { rmSync(home,{recursive:true,force:true}) }
})
