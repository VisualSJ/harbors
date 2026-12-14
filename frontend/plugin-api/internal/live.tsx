import { Component, createContext, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore,
  type ComponentType, type ReactNode } from 'react'
import type { PluginId } from '@harbor/contracts'

interface Release {
  views: Record<string, unknown>
  revision: string
  fail: () => void
}
const releases = new Map<PluginId, Release>()
const listeners = new Set<() => void>()
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function replaceViews(id: PluginId, release?: Release) {
  if (release) releases.set(id, release)
  else releases.delete(id)
  for (const listener of listeners) listener()
}

const Drafts = createContext<Map<string, unknown> | null>(null)

// Keep only explicitly named values in the enclosing view, never in storage.
export function useReleaseState<T>(key: string, initial: T) {
  const drafts = useContext(Drafts)
  const state = useState<T>(() => drafts?.has(key) ? drafts.get(key) as T : initial)
  useLayoutEffect(() => { drafts?.set(key, state[0]) }, [drafts, key, state[0]])
  return state
}

class Guard extends Component<{ children: ReactNode; fail: () => void }> {
  override state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  override componentDidCatch() { this.props.fail() }
  override render() { return this.state.failed ? null : this.props.children }
}

export function liveView<P extends object>(id: PluginId, name: string, builtin: ComponentType<P>) {
  return function LiveView(props: P) {
    const drafts = useRef(new Map<string, unknown>())
    const release = useSyncExternalStore(subscribe, () => releases.get(id), () => undefined)
    const View = release ? release.views[name] as ComponentType<P> : builtin
    const child = <View {...props} />
    return <Drafts.Provider value={drafts.current}>
      {release ? <Guard key={release.revision} fail={release.fail}>{child}</Guard> : child}
    </Drafts.Provider>
  }
}
