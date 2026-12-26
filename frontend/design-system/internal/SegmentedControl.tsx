import { connectRadioGroup } from './elements.js'
import { useRef, type KeyboardEvent, type ReactNode } from 'react'

export type SegmentedControlSize = 'sm' | 'md'

export interface SegmentedOption<T extends string = string> {
  readonly value: T
  readonly label: ReactNode
  readonly badge?: ReactNode
  readonly disabled?: boolean
  readonly title?: string
}

export interface SegmentedControlProps<T extends string = string> {
  readonly options: readonly SegmentedOption<T>[]
  readonly value: T
  readonly onChange: (value: T) => void
  readonly ariaLabel: string
  readonly size?: SegmentedControlSize
  readonly fullWidth?: boolean
  readonly className?: string
}

export function getNextSegmentedValue<T extends string>(
  options: readonly SegmentedOption<T>[],
  currentValue: T,
  key: string
): T | null {
  const enabled = options.filter((option) => !option.disabled)
  if (enabled.length === 0) return null

  const currentIdx = enabled.findIndex((option) => option.value === currentValue)

  if (key === 'Home') {
    return enabled[0]?.value ?? null
  }
  if (key === 'End') {
    return enabled[enabled.length - 1]?.value ?? null
  }
  if (key === 'ArrowRight' || key === 'ArrowDown') {
    const nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % enabled.length
    return enabled[nextIdx]?.value ?? null
  }
  if (key === 'ArrowLeft' || key === 'ArrowUp') {
    const nextIdx =
      currentIdx < 0 ? enabled.length - 1 : (currentIdx - 1 + enabled.length) % enabled.length
    return enabled[nextIdx]?.value ?? null
  }
  return null
}

export function SegmentedControl<T extends string = string>({
  options,
  value,
  onChange,
  ariaLabel,
  size = 'md',
  fullWidth = false,
  className = ''
}: SegmentedControlProps<T>) {
  const buttonRefs = useRef<Record<string, HTMLButtonElement | null>>({})

  const firstEnabledValue = options.find((opt) => !opt.disabled)?.value
  const hasActiveEnabled = options.some((opt) => opt.value === value && !opt.disabled)

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return
    const nextValue = getNextSegmentedValue(options, value, event.key)
    if (nextValue === null) return
    event.preventDefault()
    if (nextValue !== value) {
      onChange(nextValue)
    }
    buttonRefs.current[nextValue]?.focus()
  }

  const classes = [
    'hb-segmented',
    `hb-segmented--${size}`,
    fullWidth ? 'hb-segmented--full' : '',
    className
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div ref={connectRadioGroup} role="radiogroup" aria-label={ariaLabel} className={classes}>
      {options.map((option) => {
        const isActive = option.value === value
        const isFocusable = isActive || (!hasActiveEnabled && option.value === firstEnabledValue)

        return (
          <button
            key={option.value}
            ref={(el) => {
              buttonRefs.current[option.value] = el
            }}
            type="button"
            role="radio"
            aria-checked={isActive}
            disabled={option.disabled}
            title={option.title}
            tabIndex={option.disabled ? -1 : isFocusable ? 0 : -1}
            className={`hb-segmented__option${isActive ? ' hb-segmented__option--active' : ''}`}
            onClick={() => {
              if (!option.disabled && option.value !== value) {
                onChange(option.value)
              }
            }}
            onKeyDown={handleKeyDown}
          >
            <span className="hb-segmented__label">{option.label}</span>
            {option.badge !== undefined && option.badge !== null && option.badge !== false ? (
              <span className="hb-segmented__badge">{option.badge}</span>
            ) : null}
          </button>
        )
      })}
    </div>
  )
}
