// Native tool approvals remain bound to their adapter's unforgeable request.
export interface SessionInteraction {
  readonly id: string
  readonly kind: 'confirm' | 'review'
  readonly text: string
  readonly choices?: readonly { question: string; options: readonly string[]; reason?: string }[]
  readonly checkpoint?: boolean
  readonly missingDelivery?: boolean
  readonly commit?: string
  readonly version?: number
  readonly busy?: boolean
}
