import type { SessionRecord, WorkspaceInfo } from '@harbor/contracts'
import { groupWorkers } from '../../../../frontend/agent-ui/index.js'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { t, TooltipProvider } from '../../../../frontend/design-system/index.js'
import { pickerGroups, sessionsForPicker } from '../../../../frontend/app-shell/internal/SessionPicker.js'
import { ProjectTree, projectMenu, projectSessionsByWorkspace } from '../../../../frontend/app-shell/internal/ProjectTree.js'

const alpha: WorkspaceInfo = {
  workspaceId: 'a', path: '/a', repoPath: '/a', name: 'Alpha', branch: 'main',
  createdAtMs: 1, isMainWorktree: true
}
const beta = { ...alpha, workspaceId: 'b', name: 'Beta', path: '/b' }
const shell: SessionRecord = {
  sessionId: 'shell-a', workspaceId: 'a', status: 'exited', capabilities: ['archive'],
  sessionKind: 'terminal', runtimeKind: 'pty', agentMode: 'none', agentKind: null,
  cwd: '/a', title: 'Shell', cols: 80, rows: 40, createdAtMs: 1, updatedAtMs: 1
}

describe('project session tree', () => {
  it('prioritizes attention before activity and history without duplicating workers', () => {
    const row = (sessionId:string,status:string,updatedAtMs=1) => ({sessionId,status,title:sessionId,updatedAtMs})
    const archived = row('archive','waiting_input')
    const worker = row('worker','dormant')
    const groups = pickerGroups(
      [row('old','dormant'),row('main','running'),row('active','running'),row('input','waiting_input'),
       row('new','dormant',2), archived],
      [worker, {...row('failure','exited'),dispatchStatus:'failed'}, {...row('pending','dormant'),dispatchStatus:'pending'}], [archived])
    expect(groups.map(group=>group.rows.map(s=>s.sessionId))).toEqual([
      ['input','failure','pending'],['main','active'],['new','old'],['worker'],['archive']
    ])
  })

  it('groups by project and limits bulk archiving to its eligible sessions', () => {
    const remoteShell = { ...shell, workspaceId: 'b', sessionId: 'shell-b' }
    const managed = { ...shell, sessionId: 'bot-child', createdByBotId: 'bot', sessionKind: 'agent' as const }
    const archived = { ...shell, sessionId: 'archived', management: 'archived' as const }
    const locked = { ...shell, sessionId: 'locked', capabilities: [] }
    const online = { ...shell, sessionId: 'online', status: 'waiting_approval' as const, pendingApprovalCount: 2 }
    const groups = projectSessionsByWorkspace([
      shell, remoteShell, archived, managed, locked, online, { ...managed, botId: 'bot', sessionId: 'bot-main' }
    ])
    expect(groups.get('a')).toEqual({
      running: false,
      pending: 2,
      exited: ['shell-a', 'bot-child']
    })
    expect(groups.get('b')?.exited).toEqual(['shell-b'])
  })

  it('keeps pending and failed workers visible and collapses only ended work',()=>{
    const base={...shell,createdByBotId:'owner'}
    const ended={...base,dispatchStatus:'completed' as const}
    const failed={...base,dispatchStatus:'failed' as const}
    const waiting={...ended,status:'waiting_input' as const}
    expect(groupWorkers([ended,failed,waiting,shell,{...base,management:'archived'}]))
      .toEqual({active:[failed,waiting],finished:[ended]})
  })

  it('routes each menu action to its own project, regardless of navigation', () => {
    const actions = { onTerminal: vi.fn(), onAgent: vi.fn(), canCreateAgent: true, canCreateTerminal: true }
    const menuA = projectMenu('a', actions, t)
    const menuB = projectMenu('b', actions, t)
    menuB.find(item => item.id === 'terminal')!.onSelect()
    menuA.find(item => item.id === 'agent')!.onSelect()
    expect(actions.onTerminal.mock.calls).toEqual([['b']])
    expect(actions.onAgent.mock.calls).toEqual([['a']])
    const disabled = projectMenu('b', { ...actions, canCreateAgent: false }, t)
    expect(disabled.find(item => item.id === 'agent')?.disabled).toBe(true)
    expect(disabled.find(item => item.id === 'terminal')?.disabled).toBe(false)
  })

  it('keeps empty projects on one line with metadata and creation still accessible', () => {
    const html = renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(ProjectTree, {
      workspaces: [alpha], sessions: [], selectedId: 'a', sortRows: rows => rows, pinItem: () => ({ id: 'pin', label: 'Pin', onSelect: vi.fn() }),
      canCreateAgent: true, canCreateTerminal: true,
      onTerminal: vi.fn(), onAgent: vi.fn(), onAdd: vi.fn(), onSelect: vi.fn(), onRemove: vi.fn(),
      onSettings: vi.fn()
    }) }))
    expect(html).toContain('title="Alpha · main · ')
    expect(html).toContain('aria-label="Add project"')
    expect(html).toContain('More actions for Alpha')
    expect(html).not.toContain('Hide sessions in Alpha')
    expect(html).not.toContain('No sessions yet')
  })

  it('leaves one menu per project without expanding sessions under the active row', () => {
    const html = renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(ProjectTree, {
      workspaces: [alpha, beta], sessions: [shell, { ...shell, sessionId: 'shell-b', workspaceId: 'b' }],
      selectedId: 'a', sortRows: rows => rows, pinItem: () => ({ id: 'pin', label: 'Pin', onSelect: vi.fn() }), canCreateAgent: true, canCreateTerminal: true,
      onTerminal: vi.fn(), onAgent: vi.fn(), onAdd: vi.fn(), onSelect: vi.fn(), onRemove: vi.fn(),
      onSettings: vi.fn()
    }) }))
    expect(html).toContain('aria-current="true"')
    expect(html).toContain('More actions for Alpha')
    expect(html).toContain('More actions for Beta')
    expect(html.match(/aria-haspopup="menu"/g)).toHaveLength(2)
    expect(html).not.toContain('shell-a')
    expect(html).not.toContain('shell-b')
    expect(html).not.toContain('Remove project')
    expect(html).not.toContain('hb-disclosure')
  })

  it('limits the picker to the selected project or Bot and includes archived sessions once', () => {
    const main = { ...shell, sessionId: 'main', workspaceId: 'internal', botId: 'bot' }
    const chat = { ...main, sessionId: 'chat' }
    const worker = { ...shell, sessionId: 'worker', createdByBotId: 'bot', createdBySessionId: 'chat' }
    const other = { ...worker, sessionId: 'other', workspaceId: 'b', createdBySessionId: 'main' }
    const archived = { ...worker, sessionId: 'archived', management: 'archived' as const }
    const peer = { ...worker, sessionId: 'mini/worker', createdByBotId: 'mini/bot', workspaceId: 'mini/a' }
    const rows = [chat, shell, worker, other, main, archived, peer]
    expect(sessionsForPicker(rows, { botId: 'bot' })).toEqual({
      chats: [chat, main], workers: [worker, other], archived: [archived]
    })
    expect(sessionsForPicker(rows, alpha)).toEqual({
      chats: [shell], workers: [worker], archived: [archived]
    })
  })
})
