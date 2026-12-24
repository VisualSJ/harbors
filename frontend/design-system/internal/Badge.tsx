import type { HTMLAttributes, ReactNode } from 'react'
import { hashSeed } from './ScopeIcon.js'

export type BadgeVariant = 'neutral' | 'accent' | 'info' | 'success' | 'warning' | 'danger'

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  readonly variant?: BadgeVariant
  readonly children: ReactNode
}

export function Badge({
  variant = 'neutral',
  className = '',
  children,
  ...rest
}: BadgeProps) {
  const classes = `hb-badge hb-badge--${variant}${className ? ` ${className}` : ''}`
  return (
    <span className={classes} {...rest}>
      {children}
    </span>
  )
}

export const HOST_TONE_COUNT = 6 as const
export type HostTone = 0 | 1 | 2 | 3 | 4 | 5

export interface HostBadgeMeta {
  readonly hostId: string
  readonly name: string
  readonly tone: HostTone
  readonly offline?: boolean
}

export interface HostLabelProps {
  readonly name: string
  readonly title?: string
  readonly tone?: HostTone
  readonly offline?: boolean
  readonly className?: string
}

function normalizeHostSeed(hostId: string | null | undefined): string {
  const trimmed = (hostId ?? '').trim().toLowerCase()
  return trimmed || 'local'
}

export function hashHostTone(hostId: string | null | undefined): HostTone {
  return (hashSeed(normalizeHostSeed(hostId)) % HOST_TONE_COUNT) as HostTone
}

export function allocateHostTones(hostIds: Iterable<string>): ReadonlyMap<string, HostTone> {
  const unique = new Set<string>()
  for (const raw of hostIds) {
    const key = normalizeHostSeed(raw)
    if (key) unique.add(key)
  }
  const sorted = Array.from(unique).sort()
  const used = new Set<HostTone>()
  const assigned = new Map<string, HostTone>()
  for (const key of sorted) {
    let slot = hashHostTone(key)
    if (used.size < HOST_TONE_COUNT) {
      while (used.has(slot)) {
        slot = ((slot + 1) % HOST_TONE_COUNT) as HostTone
      }
    }
    used.add(slot)
    assigned.set(key, slot)
  }
  return assigned
}

export function resolveHostTone(
  hostId: string | null | undefined,
  toneMap?: ReadonlyMap<string, HostTone>
): HostTone {
  const key = normalizeHostSeed(hostId)
  return toneMap?.get(key) ?? hashHostTone(key)
}

export function HostLabel({
  name,
  title = name,
  tone,
  offline = false,
  className = ''
}: HostLabelProps) {
  return (
    <small
      className={`hb-node-label${className ? ` ${className}` : ''}`}
      data-host-tone={!offline && tone !== undefined ? tone : undefined}
      data-offline={offline ? 'true' : undefined}
      title={title}
    >
      {name}
    </small>
  )
}
