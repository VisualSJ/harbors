import { vi } from 'vitest'

export function stubBrowserStorage() {
  function install(name: 'localStorage' | 'sessionStorage') {
    const data = new Map<string, string>()
    vi.stubGlobal(name, {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key)
    })
    return data
  }

  return { localData: install('localStorage'), sessionData: install('sessionStorage') }
}
