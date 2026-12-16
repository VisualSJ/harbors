import type { PluginId } from '@harbor/contracts'

// Private host wiring. Bundles never receive these handles or register RPC routes.
export type BusinessId = Extract<PluginId, 'task' | 'bot'>
// A fixed, private grant table. Only the trusted composition root can request a lease.
const providers = { 'task.manage': 'task', 'bot.execute': 'bot' } as const
type Capability = keyof typeof providers
interface Scope {
  provide(name: Capability, version: number): void
  job(name: string, tick: () => void): void
  cleanup(dispose: () => void): void
  context(contribute: (session: string) => string): void
  guard(check: () => void): void
}
interface Definition {
  id: BusinessId
  activate(scope: Scope): void
}
function createOwner(id: BusinessId) {
  const capabilities = new Map<Capability, number>()
  let calls = 0
  const jobs = new Map<string, () => void>()
  const cleanup: (() => void)[] = []
  const guards: (() => void)[] = []
  const contexts: ((session: string) => string)[] = []
  let sealed = false
  function writable() {
    if (sealed) throw Error('Registration closed')
  }
  const scope: Scope = {
    provide(name, version) {
      writable()
      if (providers[name] !== id) throw Error('Invalid provider')
      if (capabilities.has(name)) throw Error('Duplicate capability')
      if (!Number.isSafeInteger(version) || version < 1) throw Error('Invalid version')
      capabilities.set(name, version)
    },
    job(name, tick) {
      writable()
      if (jobs.has(name)) throw Error('Duplicate job: ' + name)
      jobs.set(name, tick)
    },
    cleanup(fn) { writable(); cleanup.push(fn) },
    context(fn) { writable(); contexts.push(fn) },
    guard(fn) { writable(); guards.push(fn) }
  }
  return {
    scope, jobs, contexts, guards, capabilities,
    acquire() {
      calls++
      let released = false
      return () => {
        if (!released) calls--
        released = true
      }
    },
    assertIdle() {
      if (calls) throw Error('Business request in progress')
    },
    seal() { sealed = true },
    release() {
      sealed = true
      capabilities.clear()
      jobs.clear()
      contexts.length = 0
      for (const fn of cleanup.splice(0).reverse()) {
        try { fn() } catch (error) { console.error('Plugin cleanup failed', error) }
      }
    }
  }
}

// Per daemon. The selected release and the running set have independent lifetimes.
export function createBusinessRuntime(definitions: readonly Definition[]) {
  const catalog = new Map(definitions.map(d => [d.id, d]))
  if (catalog.size !== definitions.length) throw Error('Duplicate business plugin')
  const owners = new Map<BusinessId, ReturnType<typeof createOwner>>()
  const changing = new Set<BusinessId>()
  let closed = false
  const available = (id: BusinessId) => owners.has(id) && !changing.has(id) && !closed
  function setEnabled(id: BusinessId, enabled: boolean, commit?: () => void) {
    if (closed || changing.has(id)) throw Error('Plugin transition in progress')
    const definition = catalog.get(id)
    if (!definition) throw Error('Unknown business plugin')
    const current = owners.get(id)
    if (!!current === enabled) return
    changing.add(id)
    try {
      if (current) {
        // Fence admission first. A refusal keeps exactly the same subscriptions and jobs.
        current.assertIdle()
        for (const check of current.guards) check()
        commit?.()
        owners.delete(id)
        current.release()
      } else {
        const owner = createOwner(id)
        try {
          definition.activate(owner.scope)
          owner.seal()
          commit?.()
          owners.set(id, owner)
        } catch (e) {
          owner.release()
          throw e
        }
      }
    } finally { changing.delete(id) }
  }
  function supports(name: Capability, version: number) {
    const id = providers[name]
    return available(id) && owners.get(id)?.capabilities.get(name) === version
  }
  function acquire(name: Capability, version: number) {
    if (!supports(name, version)) throw Error('Unavailable or incompatible capability: ' + name)
    return owners.get(providers[name])!.acquire()
  }
  function tick() {
    for (const [id, owner] of [...owners]) {
      for (const [name, job] of owner.jobs) {
        if (!available(id) || owners.get(id) !== owner) break
        try { job() } catch (error) { console.error(id, name, error) }
      }
    }
  }
  function context(session: string) {
    return [...owners].flatMap(([id, owner]) =>
      available(id) ? owner.contexts.map(fn => fn(session)) : []).filter(Boolean).join('\n')
  }
  function close() {
    if (closed) return
    closed = true
    for (const owner of [...owners.values()].reverse()) owner.release()
    owners.clear()
  }
  return { setEnabled, available, supports, acquire, tick, context, close }
}
