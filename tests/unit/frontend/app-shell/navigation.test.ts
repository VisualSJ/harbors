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
