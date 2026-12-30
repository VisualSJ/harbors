import { ArrowDownIcon, useT } from '../../design-system/index.js'

export function JumpToLatest({ visible, onJump }: { visible: boolean; onJump: () => void }) {
  const t = useT()
  return (
    <v-button
      type="button"
      className={`hb-chat__jump-btn${visible ? ' hb-chat__jump-btn--visible' : ''}`}
      aria-label={t('chat.jumpToLatestAria')}
      aria-hidden={!visible ? 'true' : undefined}
      title={t('chat.jumpToLatestTitle')}
      tabIndex={visible ? 0 : -1}
      onPointerDown={(e) => e.preventDefault()}
      onClick={onJump}
    >
      <ArrowDownIcon />
    </v-button>
  )
}
