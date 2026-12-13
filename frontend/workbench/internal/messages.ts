import { createTrace, type DiagnosticBuffer, type TraceContext } from '@harbor/contracts'

// These contracts describe local workbench actions only. No RPC, domain-event
// forwarding or wildcard subscription is available through this interface.
type WorkspaceTarget = { readonly workspaceId: string }
type Opened = { readonly instanceId: string }
export interface SettingsTarget { section: string; target?: string; tab?: string }
interface Requests {
  'settings.open': { input: SettingsTarget; output: Opened }
  'diff.open': { input: WorkspaceTarget; output: Opened }
}
interface Events {
  'diff.opened': WorkspaceTarget & Opened
}
type Method = keyof Requests
type Topic = keyof Events

export interface Caller {
  readonly pluginId: string
  readonly instanceId?: string
}

interface Delivery {
  readonly caller: Caller
  readonly trace?: TraceContext
}

type Listener<T extends Topic> = (event: Events[T], delivery: Delivery) => void
interface HandlerContext extends Delivery {
  readonly signal: AbortSignal
  readonly open: (commandId: string, target: WorkspaceTarget) => Promise<string>
  readonly publish: WorkbenchMessages['publish']
}

export interface WorkbenchMessages {
  request<M extends Method>(method: M, input: Requests[M]['input']): Promise<Requests[M]['output']>
  subscribe<T extends Topic>(topic: T, listener: Listener<T>): () => void
  publish<T extends Topic>(topic: T, event: Events[T]): void
}

export interface MessageDeclarations {
  readonly requests?: readonly Method[]
  readonly subscribes?: readonly Topic[]
  readonly publishes?: readonly Topic[]
  readonly allowedCallers?: { readonly [M in Method]?: readonly string[] }
  readonly handlers?: {
    readonly [M in Method]?: (
      input: Requests[M]['input'], context: HandlerContext
    ) => Requests[M]['output'] | Promise<Requests[M]['output']>
  }
}

export interface Binding {
  readonly manifest: MessageDeclarations
  readonly caller: Caller
  readonly workspaceId?: string
  readonly sessionId?: string
  readonly signal: AbortSignal
}

type Entry = Parameters<DiagnosticBuffer['record']>[0]
type Failure = 'FORBIDDEN' | 'UNAVAILABLE' | 'INVALID_ARGUMENT' | 'INVALID_RESULT' | 'CANCELLED' | 'HANDLER_FAILED' | 'TIMEOUT'

const REQUEST_TIMEOUT_MS = 15_000

export class WorkbenchRequestError extends Error {
  constructor(readonly code: Failure) { super(code) }
}

function requireAccess(ok: unknown, code: Failure = 'FORBIDDEN'): asserts ok {
  if (!ok) throw new WorkbenchRequestError(code)
}

// Keep the runtime allowlist alongside the TS contract. A plugin cannot
// register a protocol method by casting its manifest to WorkbenchPlugin.
const methods: readonly Method[] = ['diff.open', 'settings.open']
const producers: Record<Topic, Method> = { 'diff.opened': 'diff.open' }

export function checkDeclarations(plugin: MessageDeclarations) {
  const handlers = Object.keys(plugin.handlers ?? {}) as Method[]
  const topics = Object.keys(producers) as Topic[]
  const check = (names: readonly string[], valid: readonly string[]) =>
    requireAccess(new Set(names).size === names.length && names.every(name => valid.includes(name)))
  check(plugin.requests ?? [], methods)
  check(plugin.subscribes ?? [], topics)
  check(plugin.publishes ?? [], topics)
  check(handlers, methods)
  check(Object.keys(plugin.allowedCallers ?? {}), handlers)
  for (const method of handlers) {
    const allowed = plugin.allowedCallers?.[method]
    requireAccess(typeof plugin.handlers?.[method] === 'function' && allowed?.length &&
      allowed.every(id => id.trim() && id !== '*') && new Set(allowed).size === allowed.length)
  }
  for (const topic of plugin.publishes ?? []) requireAccess(handlers.includes(producers[topic]))
}

function valid(value: unknown, keys: readonly string[]) {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === keys.length && keys.every(key => {
      const id = Object.getOwnPropertyDescriptor(value, key)?.value
      return typeof id === 'string' && id.trim().length && id.length <= 256
    })
}

export function span(parent?: TraceContext) {
  try { return Object.freeze(createTrace(parent)) } catch { return undefined }
}

// Reject promptly even when a plugin ignores its abort signal. Always attach
// the rejection handler to the underlying promise so a late failure is inert.
function untilCancelled<T>(result: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(new WorkbenchRequestError('CANCELLED'))
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
    void result.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

// Support WebViews without AbortSignal.any and detach parent listeners even
// when a child completes normally while its parent stays active.
export function follow(controller: AbortController, parent: AbortSignal) {
  if (controller.signal.aborted) return
  const cancel = () => controller.abort()
  if (parent.aborted) cancel()
  else {
    parent.addEventListener('abort', cancel, { once: true })
    controller.signal.addEventListener('abort', () => parent.removeEventListener('abort', cancel), { once: true })
  }
}

interface Hooks {
  settings?(source: Binding, target: SettingsTarget): boolean
  connection(): AbortSignal | undefined
  active(binding: Binding): boolean
  provider(method: Method): Binding | undefined
  open(provider: Binding, command: string, workspaceId: string, controller: AbortController, trace?: TraceContext): Promise<string>
  owns(provider: Binding, method: Method, event: WorkspaceTarget & Opened): boolean
  report(pluginId: string, error: unknown): void
  record(entry: Entry): void
}

interface Subscription {
  readonly target: Binding
  readonly topic: Topic
  readonly listener: Listener<Topic>
}

export class MessageRouter {
  private readonly listeners = new Set<Subscription>()

  constructor(private readonly hooks: Hooks) {}

  private record(trace: TraceContext | undefined, data: Omit<Entry, 'trace'>) {
    if (!trace) return
    try { this.hooks.record({ ...data, trace }) } catch { /* Diagnostics are optional. */ }
  }

  count(binding: Binding) {
    let count = 0
    for (const entry of this.listeners) if (entry.target === binding) count++
    return count
  }

  bind(target: Binding): WorkbenchMessages {
    return {
      request: (name, input) => this.request(target, name, input),
      subscribe: (name, listener) => {
        requireAccess(typeof listener === 'function')
        return this.subscribe(target, name, (event, delivery) => listener(event, delivery))
      },
      publish: (name, event) => this.publish(target, name, event)
    }
  }

  private async request(source: Binding, method: Method, input: WorkspaceTarget | SettingsTarget): Promise<Opened> {
    const trace = span()
    const caller = source.caller
    const origin = caller.instanceId ? 'panel' : 'plugin'
    const name = methods.includes(method) ? method : 'workbench.request'
    const start = performance.now()
    const detail = { name, ...caller, sessionId: source.sessionId, workspaceId: source.workspaceId }
    this.record(trace, { ...detail, source: origin, target: 'workbench', phase: 'request' })
    const finished = new AbortController()
    let deadline: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    try {
      requireAccess(!source.signal.aborted && this.hooks.active(source), 'CANCELLED')
      requireAccess(methods.includes(method) && source.manifest.requests?.includes(method))
      if (method === 'settings.open') {
        const keys = ['section', ...['target', 'tab'].filter(key => Object.hasOwn(input ?? {}, key))]
        requireAccess(valid(input, keys) && 'section' in input, 'INVALID_ARGUMENT')
        const provider = this.hooks.provider(method)
        const handle = provider?.manifest.handlers?.['settings.open']
        requireAccess(provider && handle && !provider.signal.aborted, 'UNAVAILABLE')
        requireAccess(provider.manifest.allowedCallers?.[method]?.includes(caller.pluginId) &&
          this.hooks.settings?.(source, input))
        follow(finished, source.signal)
        follow(finished, provider.signal)
        deadline = setTimeout(() => { timedOut = true; finished.abort() }, REQUEST_TIMEOUT_MS)
        const reject = (): never => { throw new WorkbenchRequestError('FORBIDDEN') }
        const result = await untilCancelled(Promise.resolve(handle(Object.freeze({ ...input }), {
          signal: finished.signal, caller, trace, open: reject, publish: reject
        })), finished.signal)
        requireAccess(valid(result, ['instanceId']) && result.instanceId === 'harbor.settings', 'INVALID_RESULT')
        this.record(trace, { ...detail, source: 'workbench', target: origin, phase: 'completed',
          outcome: 'ok', durationMs: performance.now() - start })
        return result
      }
      requireAccess(valid(input, ['workspaceId']) && 'workspaceId' in input, 'INVALID_ARGUMENT')
      const workspaceId = input.workspaceId
      requireAccess(!source.workspaceId || workspaceId === source.workspaceId)
      const provider = this.hooks.provider(method)
      const handler = provider?.manifest.handlers?.[method]
      const connection = this.hooks.connection()
      requireAccess(provider && handler && connection, 'UNAVAILABLE')
      requireAccess(provider.manifest.allowedCallers?.[method]?.includes(caller.pluginId))
      for (const parent of [source.signal, provider.signal, connection]) follow(finished, parent)
      const { signal } = finished
      requireAccess(!signal.aborted, 'CANCELLED')
      const dispatch = span(trace)
      this.record(dispatch, { name, ...provider.caller, sessionId: source.sessionId, workspaceId,
        source: 'workbench', target: 'plugin', phase: 'dispatched' })
      deadline = setTimeout(() => {
        timedOut = true
        finished.abort()
      }, REQUEST_TIMEOUT_MS)
      const result = await untilCancelled(Promise.resolve(handler(Object.freeze({ workspaceId }), {
        caller, trace: dispatch, signal,
        open: (command, target) => {
          requireAccess(!signal.aborted, 'CANCELLED')
          requireAccess(command === method && valid(target, ['workspaceId']) && target.workspaceId === workspaceId)
          return this.hooks.open(provider, command, workspaceId, finished, span(dispatch))
        },
        publish: (topic, event) => {
          requireAccess(!signal.aborted, 'CANCELLED')
          requireAccess(event.workspaceId === workspaceId)
          this.publish(provider, topic, event, dispatch)
        }
      })), signal)
      requireAccess(!signal.aborted, 'CANCELLED')
      requireAccess(valid(result, ['instanceId']), 'INVALID_RESULT')
      const instanceId = result.instanceId
      requireAccess(this.hooks.owns(provider, method, { instanceId, workspaceId }), 'CANCELLED')
      this.record(trace, { ...detail, workspaceId, source: 'workbench', target: origin, phase: 'completed',
        outcome: 'ok', durationMs: performance.now() - start })
      return { instanceId }
    } catch (error) {
      const failure = timedOut ? new WorkbenchRequestError('TIMEOUT') :
        error instanceof WorkbenchRequestError ? error : new WorkbenchRequestError('HANDLER_FAILED')
      const cancelled = failure.code === 'CANCELLED'
      this.record(trace, { ...detail, source: 'workbench', target: origin, phase: cancelled ? 'dropped' : 'failed',
        outcome: cancelled ? 'cancelled' : 'error', code: failure.code === 'FORBIDDEN' ? 'UNAUTHORIZED' :
          failure.code === 'HANDLER_FAILED' || failure.code === 'INVALID_RESULT' ? 'INTERNAL' : failure.code,
        durationMs: performance.now() - start })
      throw failure
    } finally {
      clearTimeout(deadline)
      finished.abort()
    }
  }

  private subscribe(target: Binding, topic: Topic, listener: Listener<Topic>) {
    requireAccess(!target.signal.aborted, 'CANCELLED')
    requireAccess(target.manifest.subscribes?.includes(topic))
    const entry = { target, topic, listener }
    const off = () => {
      this.listeners.delete(entry)
      target.signal.removeEventListener('abort', off)
    }
    this.listeners.add(entry)
    target.signal.addEventListener('abort', off, { once: true })
    return off
  }

  private publish(source: Binding, name: Topic, event: Events[Topic], parent?: TraceContext) {
    requireAccess(!source.signal.aborted && this.hooks.active(source), 'CANCELLED')
    requireAccess(this.hooks.connection() && source.manifest.publishes?.includes(name))
    requireAccess(valid(event, ['workspaceId', 'instanceId']), 'INVALID_ARGUMENT')
    const { workspaceId, instanceId } = event
    requireAccess(!source.caller.instanceId || source.caller.instanceId === instanceId)
    requireAccess(this.hooks.owns(source, producers[name], event))
    const payload = Object.freeze({ workspaceId, instanceId })
    const trace = span(parent)
    const delivery = Object.freeze({ caller: source.caller, trace })
    this.record(trace, { name, ...source.caller, workspaceId, source: source.caller.instanceId ? 'panel' : 'plugin',
      target: 'workbench', phase: 'committed' })
    for (const entry of [...this.listeners]) {
      const { target, topic, listener } = entry
      if (source.signal.aborted) break
      if (topic !== name || !this.listeners.has(entry) || target.signal.aborted || !this.hooks.active(target) ||
          (target.workspaceId && target.workspaceId !== workspaceId)) continue
      const failed = (error: unknown) => {
        this.hooks.report(target.caller.pluginId, error)
        this.record(trace, { name, ...target.caller, workspaceId,
          source: 'workbench', target: 'observer', phase: 'failed', outcome: 'error' })
      }
      try {
        const result: unknown = listener(payload, delivery)
        if (result && typeof result === 'object' && 'then' in result) void Promise.resolve(result).catch(failed)
      } catch (error) { failed(error) }
    }
  }
}
