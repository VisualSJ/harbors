import type { AgentCatalogEntry } from '@harbor/contracts'
import { Badge, Button, EmptyState, useI18n } from '../../design-system/index.js'
import { useAgentsStore } from '../../state-agents/index.js'

const descriptionsZh = new Map([
  ['antigravity', 'Google 编程助手，支持多轮对话和工具审批'],
  ['claude', 'Anthropic 编程助手，用于分析和修改代码'],
  ['codex', 'OpenAI 编程助手，可编辑代码并执行终端命令'],
  ['acp', '连接兼容 ACP 的本地编程助手'],
  ['generic', '在交互式终端中运行命令行编程工具']
])

interface Props {
  readonly catalog: readonly AgentCatalogEntry[]
  readonly selected: AgentCatalogEntry | null
  readonly label: string
  readonly onSelect: (entry: AgentCatalogEntry) => void
}

// The Bot form supplies only structured entries. Both forms use the same discovery and retry UI.
export function AgentPicker({ catalog, selected, label, onSelect }: Props) {
  const { locale, t } = useI18n()
  const loading = useAgentsStore(s => s.loadingCatalog)
  const loadCatalog = useAgentsStore(s => s.loadCatalog)
  if (!catalog.length) {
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
                  <Badge variant="success">{t('agentModal.installedBadge')}</Badge>
                ) : (
                  <Badge variant="neutral">{t('agentModal.notInstalledBadge')}</Badge>
                )}
              </div>
            </div>
            <span className="hb-agent-option__desc">{locale === 'zh' && entry.source !== 'plugin'
              ? descriptionsZh.get(entry.kind) ?? entry.description : entry.description}</span>
          </button>
        )
      })}
    </div>
  )
}
