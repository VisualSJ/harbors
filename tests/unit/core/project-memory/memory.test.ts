import { it, expect, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import type { AgentEventEnvelope } from '@harbor/contracts'
import { agentTopic, manageTopic, locate, identify, edit, enable, inspect, recall, remember, collectEvidence, correction } from '../../../../core/project-memory/index.js'

const temp: string[] = []
function setup() {
  const home = mkdtempSync(join(tmpdir(), 'project-memory-'))
  temp.push(home)
  const repo = join(home, 'repo')
  mkdirSync(repo)
  return {home,repo}
}
afterEach(() => { for (const dir of temp.splice(0)) rmSync(dir, {recursive:true,force:true}) })

it('shares across worktrees, isolates replacement repositories, links clones only by request', async () => {
  const {home, repo} = setup()
  const git = (...args:string[]) => execFileSync('git',args,{cwd:repo,stdio:'ignore'})
  git('init')
  git('-c','user.name=Test','-c','user.email=test@example.test','commit','--allow-empty','-m','initial')
  git('remote','add','origin','https://secret@example.test/team/repo.git')
  const wt = join(home,'wt')
  git('worktree','add','--detach',wt)
  const original = locate(home,await identify(repo))
  expect(locate(home,await identify(wt)).dir).toBe(original.dir)
  expect(readFileSync(join(original.dir,'project.json'),'utf8')).not.toContain('secret')
  git('remote','set-url','origin','git@example.test:team/other.git')
  expect(locate(home,await identify(repo)).dir).not.toBe(original.dir)
  git('remote','set-url','origin','git@example.test:team/repo.git')
  expect(locate(home,await identify(repo)).dir).toBe(original.dir)
  const clone = {...await identify(repo), common:join(home,'other','.git')}
  const separate = locate(home,clone)
  expect(separate.dir).not.toBe(original.dir)
  expect(locate(home,clone,separate.matches[0]).dir).toBe(original.dir)
  expect(locate(home,clone).dir).toBe(original.dir)
})

function replay() {
  const collect = collectEvidence()
  let seq = 0
  function send(event: unknown) {
    return collect({seq: ++seq,event} as AgentEventEnvelope,'Task 4')
  }
  function tool(command:string, output:string, ok = true) {
    send({type:'tool.started',input:{CommandLine:command},toolCallId:'tool'})
    send({type:'tool.finished',ok,outputSummary:output,toolCallId:'tool'})
  }
  tool('node taskctl.mjs train ensure --profile studio --light','{"status":"unknown"}',false)
  tool('bits develop create','command not found: bits')
  tool('model test','400 region not supported',false)
  tool('bytedcli --json bits develop create --body-file /secret --token abc','{"status":"success","data":{"dry_run":false}}')
  tool('node taskctl.mjs train inspect','{"status":"passed"}')
  return send({type:'turn.finished',outcome:'completed'})!
}

it('replays Bits results, avoids false successes, respects retries, manual edits and deletions', async () => {
  const {home,repo} = setup()
  const lib = locate(home,await identify(repo))
  const facts = replay()
  expect(facts).toHaveLength(1)
  const fact = facts[0]!
  expect(fact.text).toContain('回读')
  expect(fact.text).not.toMatch(/studio|secret|token|region/)
  enable(lib,false)
  remember(lib,fact)
  expect(recall(lib,'Bits')).toBe('')
  enable(lib,true)
  await Promise.all([1,2].map(async n => remember(lib,{...fact,source:String(n)})))
  const index = inspect(lib)
  expect(index.files).toHaveLength(2)
  const name = index.files[1]!
  expect(recall(lib,'创建 Bits 工单')).toContain('bytedcli')
  expect(recall(lib,'部署网站')).toBe('')
  writeFileSync(join(repo,'taskctl.mjs'),'changed')
  expect(recall(lib,'Bits')).not.toContain('已验证操作')
  expect(inspect(lib,name).status).toBe('stale')
  const before = inspect(lib,name)
  edit(lib,name,before.version,'Bits manual')
  expect(() => edit(lib,name,before.version,'overwrite')).toThrow()
  remember(lib,fact)
  expect(recall(lib,'Bits')).toBe('Bits manual')
  edit(lib,name,inspect(lib,name).version,null)
  remember(lib,fact)
  expect(recall(lib,'Bits')).toBe('')
  expect(correction('项目纠正：token abc','source')).toBeUndefined()
  expect(correction('项目纠正：先验收再交付','source')?.text).toBe('先验收再交付')
})

it('lets Workers share, correct and retire experience without replacing user edits', async () => {
  const {home,repo} = setup()
  const lib = locate(home,await identify(repo))
  const name = 'build.md'
  const save = {name,action:'save',text:'Run pnpm build'}
  const note = agentTopic(lib,'worker',save)
  expect(note.source).toBe('worker')
  expect(recall(lib,'build')).toContain('pnpm')
  expect(() => agentTopic(lib,'bot',save)).toThrow()
  expect(() => agentTopic(lib,'bot',{...save,name:'other.md'})).toThrow()
  expect(() => agentTopic(lib,'bot',{...save,name:'auth.md',text:'token abc'})).toThrow()
  const feedback = {name,action:'feedback',version:note.version}
  agentTopic(lib,'bot',{...feedback,text:'failure'})
  expect(recall(lib,'build')).not.toContain('pnpm')
  agentTopic(lib,'bot',{...feedback,text:'success'})
  const update = {name,action:'update',version:note.version,text:'Run pnpm build:frontend'}
  const current = agentTopic(lib,'bot',update)
  expect(() => agentTopic(lib,'worker',update)).toThrow()
  expect(current.history).toHaveLength(1)
  manageTopic(lib,name,current.version,'lock')
  const forget = {name,action:'forget',version:current.version}
  expect(() => agentTopic(lib,'worker',forget)).toThrow()
  manageTopic(lib,name,current.version,'unlock')
  agentTopic(lib,'worker',forget)
  expect(recall(lib,'build')).toBe('')
  const removed = inspect(lib,name)
  expect(removed.removed).toContain(name)
  manageTopic(lib,name,removed.version,'restore',current.history[0])
  expect(inspect(lib,name)).toMatchObject({text:save.text,locked:true})
  expect(() => agentTopic(lib,'worker',update)).toThrow()
  enable(lib,false)
  expect(() => agentTopic(lib,'worker',{...save,name:'new.md'})).toThrow()
})
