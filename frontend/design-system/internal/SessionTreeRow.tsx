import type { ComponentProps, ReactNode } from 'react'
import { SessionKindIcon, type SessionKind } from './SessionKindIcon.js'
import { StatusIcon, type StatusDotTone } from './StatusDot.js'

type Props = ComponentProps<'v-button'> & {
  kind: SessionKind
  leadingIcon?: ReactNode
  tone?: StatusDotTone
  pulse?: boolean
  statusTitle?: string
  children: ReactNode
}

// Navigation and trailing actions belong to the host tree. Keep the session
// type, live status and text together in a single keyboard target.
export function SessionTreeRow({ kind, leadingIcon, tone, pulse, statusTitle, children, ...button }: Props) {
  return (
    <v-button type="button" {...button}>
      <StatusIcon tintIcon={leadingIcon == null} tone={tone} pulse={pulse} title={statusTitle}>
        {leadingIcon ?? <SessionKindIcon kind={kind} size={16} />}
      </StatusIcon>
      {children}
    </v-button>
  )
}
