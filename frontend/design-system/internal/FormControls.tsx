import {
  forwardRef,
  useEffect,
  useRef,
  type InputHTMLAttributes,
  type ReactNode,
  type TextareaHTMLAttributes
} from 'react'

export interface FieldProps {
  readonly label: ReactNode
  readonly htmlFor?: string
  readonly hint?: ReactNode
  readonly error?: ReactNode
  readonly required?: boolean
  readonly className?: string
  readonly children: ReactNode
}

export function Field({
  label,
  htmlFor,
  hint,
  error,
  required = false,
  className = '',
  children
}: FieldProps) {
  return (
    <div className={`hb-field${className ? ` ${className}` : ''}`}>
      <label className="hb-field__label" htmlFor={htmlFor}>
        <span>{label}</span>
        {required ? (
          <span className="hb-field__required" aria-hidden="true">
            *
          </span>
        ) : null}
      </label>
      {children}
      {error !== undefined && error !== null && error !== false ? (
        <div className="hb-field__error" role="alert">
          {error}
        </div>
      ) : hint !== undefined && hint !== null && hint !== false ? (
        <div className="hb-field__hint">{hint}</div>
      ) : null}
    </div>
  )
}

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  readonly invalid?: boolean
  readonly monospace?: boolean
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { invalid = false, monospace = false, className = '', 'aria-invalid': ariaInvalid, ...rest },
  ref
) {
  const isInvalid = invalid || ariaInvalid === true || ariaInvalid === 'true'
  const classes = [
    'hb-input',
    monospace ? 'hb-input--mono' : '',
    isInvalid ? 'hb-input--invalid' : '',
    className
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <input
      ref={ref}
      className={classes}
      aria-invalid={isInvalid ? true : undefined}
      {...rest}
    />
  )
})

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  readonly invalid?: boolean
  readonly monospace?: boolean
  readonly autoResize?: boolean
  readonly maxAutoHeight?: number
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  {
    invalid = false,
    monospace = false,
    autoResize = false,
    maxAutoHeight = 180,
    className = '',
    value,
    'aria-invalid': ariaInvalid,
    ...rest
  },
  forwardedRef
) {
  const localRef = useRef<HTMLTextAreaElement | null>(null)
  const isInvalid = invalid || ariaInvalid === true || ariaInvalid === 'true'

  useEffect(() => {
    if (!autoResize) return
    const el = localRef.current
    if (!el) return
    el.style.height = 'auto'
    const nextHeight = Math.min(el.scrollHeight, maxAutoHeight)
    el.style.height = `${Math.max(nextHeight, 34)}px`
  }, [autoResize, maxAutoHeight, value])

  const classes = [
    'hb-textarea',
    monospace ? 'hb-textarea--mono' : '',
    isInvalid ? 'hb-textarea--invalid' : '',
    className
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <textarea
      ref={(node) => {
        localRef.current = node
        if (typeof forwardedRef === 'function') {
          forwardedRef(node)
        } else if (forwardedRef) {
          forwardedRef.current = node
        }
      }}
      className={classes}
      value={value}
      aria-invalid={isInvalid ? true : undefined}
      {...rest}
    />
  )
})
