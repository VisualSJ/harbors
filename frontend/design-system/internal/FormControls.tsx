import type { ReactNode } from 'react'
import { bindField, bindForm } from '@itharbors/ui-primitives/behaviors/form'
import { bindTextarea } from '@itharbors/ui-primitives/behaviors/textarea'

export function connectForm(form: HTMLFormElement | null) {
  if (form) return bindForm(form).dispose
}

export function resizeTextarea(field: HTMLTextAreaElement | null) {
  if (field) return bindTextarea(field, { maxHeight: 180 }).dispose
}

function associateField(root: HTMLDivElement | null) {
  const field = root?.querySelector<HTMLElement>('v-input,v-select,v-switch,v-checkbox,v-number,textarea,input')
  if (!root || !field) return
  return bindField(field, {
    label: root.querySelector<HTMLLabelElement>('.hb-field__label') ?? undefined,
    description: root.querySelector<HTMLElement>('.hb-field__hint') ?? undefined,
    error: root.querySelector<HTMLElement>('.hb-field__error') ?? undefined
  }).dispose
}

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
    <div ref={node => associateField(node)} className={`hb-field${className ? ` ${className}` : ''}`}>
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
