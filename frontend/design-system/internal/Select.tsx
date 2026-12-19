import { Select as RadixSelect } from 'radix-ui'
import type { ReactNode } from 'react'
import { CheckIcon, ChevronDownIcon } from './Icons.js'

export interface SelectOptionItem {
  readonly value: string
  readonly label: string
  readonly description?: string
  readonly disabled?: boolean
}

export type SelectVariant = 'default' | 'pill'
export type SelectTone = 'neutral' | 'accent' | 'warning'

export interface SelectProps {
  readonly id?: string
  readonly value: string
  readonly onValueChange: (value: string) => void
  readonly onOpenChange?: (open: boolean) => void
  readonly options: readonly SelectOptionItem[]
  readonly placeholder?: string
  readonly ariaLabel?: string
  readonly title?: string
  readonly disabled?: boolean
  readonly invalid?: boolean
  readonly monospace?: boolean
  readonly variant?: SelectVariant
  readonly tone?: SelectTone
  readonly leadingIcon?: ReactNode
  readonly align?: 'start' | 'center' | 'end'
  readonly side?: 'top' | 'bottom'
  readonly className?: string
}

export function getSelectTriggerClassName(
  variant: SelectVariant = 'default',
  tone: SelectTone = 'neutral',
  options?: {
    readonly invalid?: boolean
    readonly monospace?: boolean
    readonly className?: string
  }
): string {
  const parts = ['hb-radix-select__trigger', `hb-radix-select__trigger--${variant}`]
  if (variant === 'pill' && tone !== 'neutral') {
    parts.push(`hb-radix-select__trigger--${tone}`)
  }
  if (options?.monospace) {
    parts.push('hb-radix-select__trigger--mono')
  }
  if (options?.invalid) {
    parts.push('hb-radix-select__trigger--invalid')
  }
  if (options?.className) {
    parts.push(options.className)
  }
  return parts.join(' ')
}

export function Select({
  id,
  value,
  onValueChange,
  onOpenChange,
  options,
  placeholder,
  ariaLabel,
  title,
  disabled = false,
  invalid = false,
  monospace = false,
  variant = 'default',
  tone = 'neutral',
  leadingIcon,
  align = 'start',
  side = 'bottom',
  className = ''
}: SelectProps) {
  const triggerClass = getSelectTriggerClassName(variant, tone, {
    invalid,
    monospace,
    className
  })

  return (
    <RadixSelect.Root value={value} onValueChange={onValueChange} onOpenChange={onOpenChange} disabled={disabled}>
      <RadixSelect.Trigger
        id={id}
        className={triggerClass}
        aria-label={ariaLabel}
        aria-invalid={invalid ? true : undefined}
        title={title}
      >
        {leadingIcon !== undefined ? (
          <span className="hb-radix-select__leading" aria-hidden="true">
            {leadingIcon}
          </span>
        ) : null}
        <span className="hb-radix-select__value">
          <RadixSelect.Value placeholder={placeholder} />
        </span>
        <RadixSelect.Icon className="hb-radix-select__chevron" aria-hidden="true">
          <ChevronDownIcon size={variant === 'pill' ? 12 : 14} strokeWidth={1.8} />
        </RadixSelect.Icon>
      </RadixSelect.Trigger>

      <RadixSelect.Portal>
        <RadixSelect.Content
          className="hb-radix-select__content"
          position="popper"
          side={side}
          align={align}
          sideOffset={6}
          collisionPadding={10}
        >
          <RadixSelect.Viewport className="hb-radix-select__viewport">
            {options.map((item) => (
              <RadixSelect.Item
                key={item.value}
                value={item.value}
                disabled={item.disabled}
                className="hb-radix-select__item"
              >
                <span className="hb-radix-select__item-check" aria-hidden="true">
                  <RadixSelect.ItemIndicator>
                    <CheckIcon size={13} strokeWidth={2.2} />
                  </RadixSelect.ItemIndicator>
                </span>
                <span className="hb-radix-select__item-body">
                  <RadixSelect.ItemText>{item.label}</RadixSelect.ItemText>
                  {item.description ? (
                    <span className="hb-radix-select__item-desc">{item.description}</span>
                  ) : null}
                </span>
              </RadixSelect.Item>
            ))}
          </RadixSelect.Viewport>
        </RadixSelect.Content>
      </RadixSelect.Portal>
    </RadixSelect.Root>
  )
}
