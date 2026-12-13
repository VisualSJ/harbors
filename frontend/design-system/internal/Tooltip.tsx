import { Tooltip as RadixTooltip } from 'radix-ui'
import type { ReactNode } from 'react'

export interface TooltipProviderProps {
  readonly delayDuration?: number
  readonly children: ReactNode
}

export function TooltipProvider({ delayDuration = 280, children }: TooltipProviderProps) {
  return (
    <RadixTooltip.Provider delayDuration={delayDuration} skipDelayDuration={120}>
      {children}
    </RadixTooltip.Provider>
  )
}

export interface TooltipProps {
  readonly content: ReactNode
  readonly side?: 'top' | 'right' | 'bottom' | 'left'
  readonly align?: 'start' | 'center' | 'end'
  readonly disabled?: boolean
  readonly children: ReactNode
}

export function Tooltip({
  content,
  side = 'top',
  align = 'center',
  disabled = false,
  children
}: TooltipProps) {
  if (disabled || content === undefined || content === null || content === '') {
    return <>{children}</>
  }

  return (
    <RadixTooltip.Root>
      <RadixTooltip.Trigger asChild>{children}</RadixTooltip.Trigger>
      <RadixTooltip.Portal>
        <RadixTooltip.Content
          className="hb-tooltip__content"
          side={side}
          align={align}
          sideOffset={6}
          collisionPadding={10}
        >
          {content}
          <RadixTooltip.Arrow className="hb-tooltip__arrow" width={10} height={5} />
        </RadixTooltip.Content>
      </RadixTooltip.Portal>
    </RadixTooltip.Root>
  )
}
