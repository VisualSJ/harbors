import { Badge, Button, useI18n, useT } from '../../design-system/index.js'
import type { AgentApprovalModel } from '../../state-agents/index.js'
import { formatApprovalPreview, ShieldIcon } from './chat-helpers.js'

export interface ApprovalDockProps {
  readonly approvals: readonly AgentApprovalModel[]
  readonly busy: boolean
  readonly disabled?: boolean
  readonly onDecision: (requestId: string, decision: 'allow' | 'deny') => void
}

export function ApprovalDock({ approvals, busy, disabled = false, onDecision }: ApprovalDockProps) {
  const t = useT()
  const { locale } = useI18n()
  if (approvals.length === 0) return null
  const isDisabled = busy || disabled

  return (
    <div className="hb-chat__approval-dock" role="region" aria-label={t('chat.approvalsAria')}>
      {approvals.map((item) => {
        const preview = formatApprovalPreview(item.detail)
        return (
          <div key={item.requestId} className="hb-chat__approval-card">
            <div className="hb-chat__approval-header">
              <div className="hb-chat__approval-heading">
                <span className="hb-chat__approval-icon">
                  <ShieldIcon />
                </span>
                <Badge variant="warning">{locale === 'zh' ? '待授权' : 'Authorization'} · {item.action}</Badge>
                <strong className="hb-chat__approval-title" title={item.title}>
                  {item.title}
                </strong>
              </div>
              <div className="hb-chat__approval-actions">
                <Button
                  size="sm"
                  variant="ghost"
                  className="hb-chat__deny-btn"
                  disabled={isDisabled}
                  onClick={() => onDecision(item.requestId, 'deny')}
                >
                  {t('chat.deny')}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={isDisabled}
                  onClick={() => onDecision(item.requestId, 'allow')}
                >
                  {t('chat.allow')}
                </Button>
              </div>
            </div>
            {preview ? <pre className="hb-chat__approval-preview">{preview}</pre> : null}
          </div>
        )
      })}
    </div>
  )
}
