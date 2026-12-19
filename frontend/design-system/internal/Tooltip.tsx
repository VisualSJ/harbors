import { Tooltip as RadixTooltip } from 'radix-ui'
import { createContext, useContext, useState, type ReactNode } from 'react'

const TooltipProviderPresentContext = createContext(false)

export interface TooltipProviderProps {
  readonly delayDuration?: number
  readonly children: ReactNode
}

export function TooltipProvider({ delayDuration = 220, children }: TooltipProviderProps) {
  return (
    <TooltipProviderPresentContext.Provider value={true}>
      <RadixTooltip.Provider delayDuration={delayDuration} skipDelayDuration={140}>
        {children}
      </RadixTooltip.Provider>
    </TooltipProviderPresentContext.Provider>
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
  const hasProvider = useContext(TooltipProviderPresentContext)
  const [open, setOpen] = useState(false)
  if (content === undefined || content === null || content === '') {
    return <>{children}</>
  }

  const root = (
    <RadixTooltip.Root open={!disabled && open} onOpenChange={setOpen}>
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

  return hasProvider ? root : <TooltipProvider>{root}</TooltipProvider>
}
