import { useEffect, useState, type ComponentType, type ReactNode } from 'react'

import {
  AnchorIcon,
  BookOpenIcon,
  BotIcon,
  BoxIcon,
  BrainIcon,
  BugIcon,
  CodeIcon,
  CompassIcon,
  CpuIcon,
  DatabaseIcon,
  FlameIcon,
  FolderIcon,
  GitBranchIcon,
  GlobeIcon,
  LayersIcon,
  PaletteIcon,
  RocketIcon,
  ShieldIcon,
  SparklesIcon,
  TelescopeIcon,
  TerminalIcon,
  WorkflowIcon,
  WrenchIcon,
  ZapIcon
} from './Icons.js'
import { ActionSurface } from './Overlays.js'
import { useI18n, type I18nKey } from './i18n.js'

export const SCOPE_ICON_KEYS = [
  'anchor',
  'bot',
  'terminal',
  'cpu',
  'sparkles',
  'rocket',
  'box',
  'git-branch',
  'shield',
  'book',
  'wrench',
  'bug',
  'zap',
  'compass',
  'layers',
  'database',
  'globe',
  'folder',
  'code',
  'palette',
  'brain',
  'workflow',
  'flame',
  'telescope'
] as const

export type ScopeIconKey = (typeof SCOPE_ICON_KEYS)[number]

type IconComponent = ComponentType<{ size?: number; strokeWidth?: number; className?: string; 'aria-hidden'?: boolean }>

export const SCOPE_ICONS: Readonly<Record<ScopeIconKey, IconComponent>> = {
  anchor: AnchorIcon,
  bot: BotIcon,
  terminal: TerminalIcon,
  cpu: CpuIcon,
  sparkles: SparklesIcon,
  rocket: RocketIcon,
  box: BoxIcon,
  'git-branch': GitBranchIcon,
  shield: ShieldIcon,
  book: BookOpenIcon,
  wrench: WrenchIcon,
  bug: BugIcon,
  zap: ZapIcon,
  compass: CompassIcon,
  layers: LayersIcon,
  database: DatabaseIcon,
  globe: GlobeIcon,
  folder: FolderIcon,
  code: CodeIcon,
  palette: PaletteIcon,
  brain: BrainIcon,
  workflow: WorkflowIcon,
  flame: FlameIcon,
  telescope: TelescopeIcon
}

const SCOPE_ICON_LABEL_KEYS: Readonly<Record<ScopeIconKey, I18nKey>> = {
  anchor: 'scopeIcon.anchor',
  bot: 'scopeIcon.bot',
  terminal: 'scopeIcon.terminal',
  cpu: 'scopeIcon.cpu',
  sparkles: 'scopeIcon.sparkles',
  rocket: 'scopeIcon.rocket',
  box: 'scopeIcon.box',
  'git-branch': 'scopeIcon.gitBranch',
  shield: 'scopeIcon.shield',
  book: 'scopeIcon.book',
  wrench: 'scopeIcon.wrench',
  bug: 'scopeIcon.bug',
  zap: 'scopeIcon.zap',
  compass: 'scopeIcon.compass',
  layers: 'scopeIcon.layers',
  database: 'scopeIcon.database',
  globe: 'scopeIcon.globe',
  folder: 'scopeIcon.folder',
  code: 'scopeIcon.code',
  palette: 'scopeIcon.palette',
  brain: 'scopeIcon.brain',
  workflow: 'scopeIcon.workflow',
  flame: 'scopeIcon.flame',
  telescope: 'scopeIcon.telescope'
}

const BOT_DEFAULT_POOL: readonly ScopeIconKey[] = [
  'bot',
  'sparkles',
  'brain',
  'compass',
  'zap',
  'shield',
  'rocket',
  'anchor',
  'cpu',
  'wrench',
  'flame',
  'book'
]

const PROJECT_DEFAULT_POOL: readonly ScopeIconKey[] = [
  'code',
  'terminal',
  'git-branch',
  'layers',
  'box',
  'database',
  'globe',
  'workflow',
  'bug',
  'palette',
  'folder',
  'telescope'
]

const SCOPE_ICON_SET = new Set<string>(SCOPE_ICON_KEYS)

export function hashSeed(seed: string): number {
  let hash = 2166136261
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

export function resolveScopeIconKey(
  kind: 'bot' | 'project',
  icon: string | null | undefined,
  seed: string
): ScopeIconKey {
  if (typeof icon === 'string' && SCOPE_ICON_SET.has(icon)) return icon as ScopeIconKey
  const pool = kind === 'bot' ? BOT_DEFAULT_POOL : PROJECT_DEFAULT_POOL
  return pool[hashSeed(`${kind}:${seed.trim().toLowerCase()}`) % pool.length]!
}

export interface ScopeIconProps {
  readonly kind: 'bot' | 'project'
  readonly icon?: string | null
  readonly seed: string
  readonly size?: number
  readonly strokeWidth?: number
  readonly className?: string
}

export function ScopeIcon({
  kind,
  icon,
  seed,
  size = 16,
  strokeWidth = 1.75,
  className
}: ScopeIconProps) {
  const key = resolveScopeIconKey(kind, icon, seed)
  const Icon = SCOPE_ICONS[key]
  return <Icon size={size} strokeWidth={strokeWidth} className={className} aria-hidden />
}

export interface ScopeIconPickerProps {
  readonly kind: 'bot' | 'project'
  readonly value?: string | null
  readonly seed: string
  readonly open?: boolean
  readonly onOpenChange?: (open: boolean) => void
  readonly onSelect: (icon: ScopeIconKey | null) => void
  readonly trigger: ReactNode
  readonly disabled?: boolean
  readonly align?: 'start' | 'center' | 'end'
  readonly side?: 'top' | 'right' | 'bottom' | 'left'
  readonly tooltip?: ReactNode
}

export function ScopeIconPicker({
  kind,
  value,
  seed,
  open,
  onOpenChange,
  onSelect,
  trigger,
  disabled,
  align = 'start',
  side = 'right',
  tooltip
}: ScopeIconPickerProps) {
  const { t } = useI18n()
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const isControlled = open !== undefined
  useEffect(() => {
    if (disabled && !isControlled) setUncontrolledOpen(false)
  }, [disabled, isControlled])
  const actualOpen = !disabled && (isControlled ? open : uncontrolledOpen)
  const setOpen = (next: boolean) => {
    if (disabled) return
    if (!isControlled) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }
  const activeKey = typeof value === 'string' && SCOPE_ICON_SET.has(value) ? (value as ScopeIconKey) : null
  const effectiveKey = resolveScopeIconKey(kind, value, seed)

  const handleChoose = (next: ScopeIconKey | null) => {
    if (!actualOpen) return
    onSelect(next)
    setOpen(false)
  }

  return (
    <ActionSurface
      open={actualOpen}
      onOpenChange={setOpen}
      align={align}
      side={side}
      tooltip={tooltip}
      className="hb-scope-icon-popover"
      trigger={trigger}
    >
      <div
        className="hb-scope-icon-picker"
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className="hb-scope-icon-picker__header">
          <span className="hb-scope-icon-picker__title">{t('scopeIcon.title')}</span>
          {activeKey !== null && (
            <v-button className="hb-btn hb-btn--ghost hb-btn--sm hb-scope-icon-picker__reset"
              size="sm"
              onClick={() => handleChoose(null)}
            >
              {t('scopeIcon.reset')}
            </v-button>
          )}
        </div>
        <div className="hb-scope-icon-picker__grid" role="grid" aria-label={t('scopeIcon.title')}>
          {SCOPE_ICON_KEYS.map((key) => {
            const Icon = SCOPE_ICONS[key]
            const label = t(SCOPE_ICON_LABEL_KEYS[key])
            const isSelected = activeKey === key
            const isEffectiveDefault = activeKey === null && effectiveKey === key
            return (
              <v-button
                key={key}
                type="button"
                className={
                  'hb-scope-icon-picker__option' +
                  (isSelected ? ' hb-scope-icon-picker__option--selected' : '') +
                  (isEffectiveDefault ? ' hb-scope-icon-picker__option--default' : '')
                }
                aria-label={label}
                aria-pressed={String(isSelected || isEffectiveDefault)}
                title={label}
                onClick={() => handleChoose(key)}
              >
                <Icon size={16} strokeWidth={1.75} aria-hidden />
              </v-button>
            )
          })}
        </div>
      </div>
    </ActionSurface>
  )
}
