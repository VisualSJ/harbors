import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'

// Interrupt only a disposable child at the filesystem commit point. No transport or user home.
it('recovers exactly the committed owner after process exit and refuses unsafe legacy fallback', () => {
  const home = mkdtempSync(join(tmpdir(), 'hb-selection-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const dir = join(home, 'config')
  mkdirSync(dir)
  const check = () =>
    spawnSync(process.execPath, [
      'cli/dist/index.js',
      'daemon',
      'modules',
      'check-downgrade',
      '--home',
      home
    ])
  const program = `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    import { createBusinessControl } from './server/dist/bootstrap/internal/business-control.js'
    import { createBusinessRuntime } from './server/dist/bootstrap/internal/business-runtime.js'
    const [,dir,stage] = process.argv
    const rename = fs.renameSync
    fs.renameSync = (...args) => {
      if (stage === 'rename') throw Error('rename failed')
      if (stage === 'before') process.exit(71)
      rename(...args)
      if (stage === 'after') process.exit(72)
    }
    const flush = fs.fsyncSync
    fs.fsyncSync = fd => {
      if (stage === 'flush' && fs.fstatSync(fd).isDirectory()) throw Error('directory flush failed')
      flush(fd)
    }
    syncBuiltinESMExports()
    const {runtime,request} = createBusinessControl(dir,async()=>[{id:'bot',revision:'r'}],ids=>{
      const runtime = createBusinessRuntime(['task','bot'].map(id=>({id,activate(){}})))
      for (const id of ids) runtime.setEnabled(id,true)
      return runtime
    })
    const [{business}] = await request({action:'status',businessVersion:1})
    if(stage!=='read') {
      try {
        await request({action:'setEnabled',businessVersion:1,id:'bot',revision:'r',
          generation:business.generation,enabled:!business.enabled})
        if(stage==='flush'||stage==='rename') throw Error('false success')
      } catch (e) {
        if(!(stage==='flush'&&e.message.includes('durability uncertain')) &&
           !(stage==='rename'&&e.message==='rename failed')) throw e
      }
    }
    console.log(runtime.available('bot'))
  `
  function run(stage: string, status = 0) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', program, dir, stage], { encoding: 'utf8' })
    expect(child.status, child.stderr).toBe(status)
    return child.stdout.trim()
  }
  expect(check().status).toBe(0)
  run('before', 71)
  expect(run('read')).toBe('true')
  expect(run('rename')).toBe('true')
  run('after', 72)
  expect(run('read')).toBe('false')
  expect(check().stderr.toString()).toContain('Unsafe downgrade')
  run('before', 71)
  expect(run('read')).toBe('false')
  expect(run('rename')).toBe('false')
  expect(run('flush')).toBe('true')
  expect(run('read')).toBe('true')
  expect(check().status).toBe(0)
  expect(run('flush')).toBe('false')
  expect(run('read')).toBe('false')
  writeFileSync(join(dir, 'business-v1.json'), '{}')
  expect(check().status).not.toBe(0)
})

it('does not auto-start an offline daemon to read or change business selection', () => {
  const home = mkdtempSync(join(tmpdir(), 'hb-offline-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const entry = join(home, 'sentinel.cjs')
  const started = join(home, 'started')
  writeFileSync(entry, 'require("node:fs").writeFileSync(' + JSON.stringify(started) + ', "started")')
  for (const args of [['disable', 'task'], ['enable', 'bot'], ['status']]) {
    const result = spawnSync(
      process.execPath,
      ['cli/dist/index.js', 'daemon', 'modules', ...args, '--home', home],
      { env: { ...process.env, HARBOR_SERVER_ENTRY: entry }, encoding: 'utf8', timeout: 3000 }
    )
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).not.toContain('does not support business control')
    expect(existsSync(started)).toBe(false)
    expect(existsSync(join(home, 'config', 'business-v1.json'))).toBe(false)
  }
})
