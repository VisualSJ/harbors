import './agent-picker.css'
import type { AgentCatalogEntry, AgentPluginDiagnostic } from '@harbor/contracts'
import { Badge, Button, EmptyState, useI18n } from '../../design-system/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { formatRejectedAdapterOptions } from './selection.js'

interface Props {
  readonly catalog: readonly AgentCatalogEntry[]
  readonly selected: AgentCatalogEntry | null
  readonly label: string
  readonly host?: string
  readonly rejected?: readonly AgentPluginDiagnostic[]
  readonly onSelect: (entry: AgentCatalogEntry) => void
}

// The Bot form supplies only structured entries. Both forms use the same discovery and retry UI.
export function AgentPicker({ catalog, selected, label, host = '', rejected, onSelect }: Props) {
  const { locale, t } = useI18n()
  const loading = useAgentsStore(s => s.loadingCatalog)
  const loadCatalog = useAgentsStore(s => s.loadCatalog)
  const storeRejected = useAgentsStore(s => s.pluginsByHost[host || '']?.snapshot?.rejected)
  const rejectedOptions = formatRejectedAdapterOptions(rejected ?? storeRejected, t)
  if (!catalog.length && !rejectedOptions.length) {
    return (
      <EmptyState compact
        title={loading ? t('agentModal.discoveringTitle') : t('agentModal.noAgentsTitle')}
        description={loading ? t('agentModal.discoveringDesc') : t('agentModal.noAgentsDesc')}
        actions={!loading && (
          <Button size="sm" variant="secondary" onClick={() => void loadCatalog()}>
            {t('agentModal.retryDiscovery')}
          </Button>
        )}
      />
    )
  }
  return (
    <div
      className="hb-agent-picker"
      role="radiogroup"
      aria-label={label}
    >
      {catalog.map((entry) => {
        const isSelected = entry.kind === selected?.kind
        return (
          <button
            key={entry.kind}
            type="button"
            role="radio"
            aria-checked={isSelected}
            className={`hb-agent-option${
              isSelected ? ' hb-agent-option--selected' : ''
            }${!entry.installed ? ' hb-agent-option--uninstalled' : ''}`}
            onClick={() => onSelect(entry)}
          >
            <div className="hb-agent-option__top">
              <span className="hb-agent-option__name">{entry.displayName}</span>
              <div className="hb-agent-option__badges">
                {entry.source === 'plugin' ? (
                  <Badge variant="accent">{t('agentModal.pluginBadge')}</Badge>
                ) : null}
                {entry.installed ? (
                  <Badge variant="success">{t('agent.ready')}</Badge>
                ) : (
                  <Badge variant="neutral">{t(entry.kind === 'acp' ? 'agent.configure' : 'agent.missing')}</Badge>
                )}
              </div>
            </div>
            <span className="hb-agent-option__desc">{locale === 'zh' ? entry.descriptionZh ?? entry.description : entry.description}</span>
          </button>
        )
      })}
      {rejectedOptions.map((item) => (
        <button
          key={item.value}
          type="button"
          disabled
          aria-disabled="true"
          className="hb-agent-option hb-agent-option--rejected"
        >
          <div className="hb-agent-option__top">
            <span className="hb-agent-option__name">{item.label}</span>
          </div>
          <span className="hb-agent-option__desc">{item.description}</span>
        </button>
      ))}
    </div>
  )
}
