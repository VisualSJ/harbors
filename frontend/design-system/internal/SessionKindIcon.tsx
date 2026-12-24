import { BotIcon, ChatIcon, TerminalIcon } from './Icons.js'

export type SessionKind = 'chat' | 'bot' | 'project' | 'worker' | 'terminal'

export interface SessionKindIconProps {
  readonly kind: SessionKind
  readonly size?: number
  readonly strokeWidth?: number
  readonly className?: string
}

export function SessionKindIcon({
  kind,
  size = 15,
  strokeWidth,
  className
}: SessionKindIconProps) {
  const Icon =
    kind === 'terminal' ? TerminalIcon : kind === 'worker' ? BotIcon : ChatIcon
  return <Icon size={size} strokeWidth={strokeWidth} className={className} aria-hidden />
}
