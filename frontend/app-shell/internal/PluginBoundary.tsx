import { Component, type ReactNode } from 'react'

export class PluginBoundary extends Component<{ children: ReactNode; fallback: ReactNode }> {
  override state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  override render() { return this.state.failed ? this.props.fallback : this.props.children }
}
