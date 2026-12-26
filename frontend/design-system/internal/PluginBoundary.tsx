import { Component, type ReactNode } from 'react'
import { isDynamicChunkLoadError, tryAutoReloadForStaleChunk } from './chunk-reload.js'

export interface PluginBoundaryProps {
  readonly children: ReactNode
  readonly fallback: ReactNode
  readonly staleChunkFallback?: ReactNode
}

interface PluginBoundaryState {
  readonly failed: boolean
  readonly staleChunk: boolean
}

export class PluginBoundary extends Component<PluginBoundaryProps, PluginBoundaryState> {
  override state: PluginBoundaryState = { failed: false, staleChunk: false }

  static getDerivedStateFromError(error: unknown): PluginBoundaryState {
    return { failed: true, staleChunk: isDynamicChunkLoadError(error) }
  }

  override componentDidCatch(error: unknown): void {
    if (isDynamicChunkLoadError(error)) {
      tryAutoReloadForStaleChunk()
    }
  }

  override render() {
    if (!this.state.failed) return this.props.children
    if (this.state.staleChunk && this.props.staleChunkFallback !== undefined) {
      return this.props.staleChunkFallback
    }
    return this.props.fallback
  }
}
