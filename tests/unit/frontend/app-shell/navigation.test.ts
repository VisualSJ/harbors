import { expect, it, vi } from 'vitest'
import { readNavigation, saveNavigation } from '../../../../frontend/app-shell/internal/navigation.js'

it('restores only the page, scope and settings identifiers for this boot', () => {
  const storage = new Map<string,string>()
  vi.stubGlobal('sessionStorage',{getItem:(key:string)=>storage.get(key),setItem:(key:string,data:string)=>storage.set(key,data)})
  try {
    const saved = {page:'harbor.tasks',scope:'bot:b',settings:{section:'bot-notes',target:'b'}}
    saveNavigation('a',{...saved,settings:{...saved.settings, ...{draft:'private'}}})
    expect(readNavigation('a')).toEqual(saved)
    expect(storage.get('a.navigation')).not.toContain('private')
    expect(readNavigation('b')).toEqual({})
    storage.set('a.navigation','{')
    expect(readNavigation('a')).toEqual({})
  } finally { vi.unstubAllGlobals() }
})

import { lastProjectLaunch, rememberProjectLaunch } from '../../../../frontend/app-shell/internal/project-launch.js'
import type { AgentCatalogEntry, SessionRecord } from '@harbor/contracts'

it('remembers only project model selections within the workspace, never permissions or Bot choices', () => {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k), setItem: (k: string, v: string) => storage.set(k, v) })
  try {
    const catalog = [{ kind: 'antigravity', installed: true, supportsStructured: true }] as AgentCatalogEntry[]
    const session = { workspaceId: 'w', agentKind: 'antigravity', launch: { model: 'neon', effort: 'high', safetyMode: 'bypass' } } as SessionRecord
    rememberProjectLaunch(session)
    rememberProjectLaunch({ ...session, botId: 'bot', launch: { model: 'other' } })
    expect(lastProjectLaunch('w', catalog)).toEqual({ agent: 'antigravity', model: 'neon', effort: 'high' })
    expect(lastProjectLaunch('other', catalog)).toBeUndefined()
    expect(lastProjectLaunch('w', [])).toBeUndefined()
    expect([...storage.values()].join()).not.toContain('bypass')
  } finally { vi.unstubAllGlobals() }
})
