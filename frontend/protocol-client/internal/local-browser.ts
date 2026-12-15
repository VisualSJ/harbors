export function workbenchMeta() {
  return typeof document === 'undefined' ? null : document.querySelector<HTMLMetaElement>('meta[name="harbor-local"]')
}

export function workbenchGrantKey() {
  const scope = workbenchMeta()?.dataset?.scope
  return scope ? 'harbor.local.' + scope : undefined
}

const options = { cache: 'no-store', redirect: 'error', credentials: 'omit' } as const
const path = '/api/local-browser'
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')

async function browserProof(saved: string, scope: string, signal: AbortSignal) {
  const id = saved.slice(0, 64)
  const bytes = Uint8Array.from(saved.slice(65).match(/../g)!, pair => parseInt(pair, 16))
  const signingKey = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const response = await fetch(path, { ...options, headers: { 'X-Harbor-Scope': scope }, signal })
  if (!response.ok) throw Error('Workbench unavailable')
  const challenge = await response.text()
  if (!/^[\da-f]{64}$/.test(challenge)) throw Error('Invalid challenge')
  const proof = await crypto.subtle.sign('HMAC', signingKey, new TextEncoder().encode(challenge))
  return id + '.' + hex(proof)
}

const validKey = /^[\da-f]{64}\.[\da-f]{64}$/

// Silent renewal never asks the system to show a confirmation dialog.
export async function authorizeLocalBrowser(signal: AbortSignal, code?: string) {
  const key = workbenchGrantKey()
  const scope = workbenchMeta()?.dataset?.scope
  if (!key || !scope) return 'unavailable'
  const saved = localStorage.getItem(key + '.browser')
  const headers: Record<string, string> = { 'X-Harbor-Scope': scope }
  if (code) headers['X-Harbor-Confirm'] = code
  else if (saved && validKey.test(saved)) headers['X-Harbor-Proof'] = await browserProof(saved, scope, signal)
  else return 'confirm'
  const result = await fetch(path, { ...options, method: 'POST', headers, signal })
  if (result.status === 401) return 'confirm'
  if (result.status === 403) return 'denied'
  if (result.status === 409) return 'busy'
  if (!result.ok) return 'unavailable'
  const { session, browser } = await result.json()
  signal.throwIfAborted()
  if (!/^[\da-f]{64}$/.test(session) || (code && !validKey.test(browser))) return 'unavailable'
  if (browser) localStorage.setItem(key + '.browser', browser)
  localStorage.setItem(key, session)
  return 'approved'
}
