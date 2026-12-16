import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { RPC_METHOD, createHarborError, type RequestParams, type RequestResults } from '@harbor/contracts'
import { connectRpcClient } from '../../rpc-client/index.js'
import type { ParsedArgv } from './argv-parser.js'

export async function runMemory(input: Pick<ParsedArgv, 'subcommand' | 'flags' | 'positionals' | 'harborHome'>) {
  const { subcommand: action = 'list', flags, positionals: [arg] } = input
  const sessionId = process.env.HARBOR_SESSION_ID
  const scoped = !!sessionId && ['search','save','update','feedback','forget'].includes(action)
  if ((process.env.HARBOR_WORKER_OWNER || process.env.HARBOR_BOT_ID || sessionId) && !scoped)
    return {exitCode:1,error:createHarborError('UNAUTHORIZED','Memory management requires a local user')}
  const client = await connectRpcClient({harborHome:input.harborHome})
  if (!client.ok) return {exitCode:1,error:client.error}
  const rpc = client.value
  try {
    if (scoped) {
      if (flags.project || flags.bot) throw Error('Use the current project only')
      const name = action !== 'search' && arg ? arg.replace(/\.md$/, '') + '.md' : undefined
      const text = action === 'search' ? arg : typeof flags.text === 'string' ? flags.text : undefined
      const version = typeof flags.revision === 'string' ? flags.revision : undefined
      const result = await rpc.call<RequestResults['memory.manage']>(RPC_METHOD.MEMORY,
        {action,sessionId,name,text,version})
      if (!result.ok) throw Error(result.error.message)
      const note = result.value
      return {exitCode:0,data:note.results ?? {name,version:note.version,status:note.status,action}}
    }
    const bot = typeof flags.bot === 'string' ? flags.bot : undefined
    let workspace = typeof flags.project === 'string' ? flags.project : undefined
    if (!bot && !workspace) {
      const result = await rpc.call<{workspaceId:string;path:string}[]>(RPC_METHOD.WORKSPACE_LIST)
      if (!result.ok) return {exitCode:1,error:result.error}
      const cwd = realpathSync(process.cwd()) + sep
      workspace = result.value.filter(w => cwd.startsWith(w.path + sep))
        .sort((a,b) => b.path.length - a.path.length)[0]?.workspaceId
      if (!workspace) throw Error('Specify --project ID or --bot ID')
    }
    const name = arg && action !== 'associate' ? arg.replace(/\.md$/, '') + '.md' : 'MEMORY.md'
    async function request(params: Pick<RequestParams<'memory.manage'>,'action'|'text'|'version'|'associate'>) {
      const res = await rpc.call<RequestResults['memory.manage']>(RPC_METHOD.MEMORY,{bot,workspace,name,...params})
      if (!res.ok) throw Error(res.error.message)
      return res.value
    }
    if (action === 'search') {
      const response = await rpc.call<RequestResults['memory.manage']>(RPC_METHOD.MEMORY,
        {bot,workspace,action,text:arg})
      if (!response.ok) throw Error(response.error.message)
      return {exitCode:0,data:response.value.results}
    }
    if (action === 'enable' || action === 'disable' || action === 'associate') {
      return {exitCode:0,data:await request({action,associate:action === 'associate' ? arg : undefined})}
    }
    const note = await request({action:'read'})
    if (action === 'list') {
      const {path,files,matches,enabled} = note
      return {exitCode:0,data:{path,files,matches,enabled}}
    }
    if (action === 'show') return {exitCode:0,text:note.text,data:note}
    if (action === 'open') {
      const opened = spawnSync(process.platform === 'darwin' ? 'open' : 'xdg-open',[note.path])
      if (opened.status !== 0) throw Error('Open directory manually: ' + note.path)
      return {exitCode:0,data:note.path}
    }
    if (action === 'forget' && flags.confirm && arg) {
      await request({action:'delete',version:note.version})
      return {exitCode:0,data:{removed:name}}
    }
    if (action !== 'edit') throw Error('See harbor --help. Removing a topic requires --confirm.')
    const dir = mkdtempSync(join(tmpdir(),'harbor-edit-'))
    const file = join(dir,name)
    try {
      writeFileSync(file,note.text,{mode:0o600})
      const editor = spawnSync(process.env.VISUAL || process.env.EDITOR || 'vi',[file],{stdio:'inherit'})
      if (editor.status !== 0) throw Error('Editor failed')
      await request({action:'save',version:note.version,text:readFileSync(file,'utf8')})
      rmSync(dir,{recursive:true})
    } catch (error) { throw Error(String(error) + ' Draft: ' + file) }
    return {exitCode:0,data:{saved:name}}
  } catch (error) {
    return {exitCode:1,error:createHarborError('INVALID_ARGUMENT',error instanceof Error ? error.message : 'Memory error')}
  } finally { await rpc.close() }
}
