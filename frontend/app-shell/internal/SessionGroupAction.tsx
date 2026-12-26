import { useState } from 'react'
import type { SessionRecord } from '@harbor/contracts'
import { ArchiveIcon, Banner, Modal, Tooltip, TrashIcon, useT } from '../../design-system/index.js'
import { sharedProtocolClient, type ConnectionSnapshot } from '../../protocol-client/index.js'

interface Props {
  rows: readonly Pick<SessionRecord, 'sessionId' | 'capabilities' | 'management'>[]
  action: 'archive' | 'delete'
  name: string
  busy: boolean
  canMutate: (id: string) => boolean
  run: (ids: readonly string[], action: 'archive' | 'delete') => void
}

export function SessionGroupAction({ rows, action, name, busy, canMutate, run }: Props) {
  const t = useT()
  const [pending, setPending] = useState<{ ids: string[]; connection: ConnectionSnapshot } | null>(null)
  const ids = rows.filter(row =>
    (row.management === 'archived') === (action === 'delete') &&
    row.capabilities?.includes(action) && canMutate(row.sessionId)
  ).map(row => row.sessionId)
  if (!ids.length && !pending) return null

  const eligible = new Set(ids)
  const current = sharedProtocolClient.getConnectionSnapshot()
  const cancel = () => setPending(null)
  const label = ids.length
    ? t(action === 'archive' ? 'session.archiveAllCount' : 'session.deleteAllCount', { count: ids.length })
    : t(action === 'archive' ? 'session.archiveAll' : 'session.deleteAll')
  const Icon = action === 'archive' ? ArchiveIcon : TrashIcon
  return (
    <>
      <Tooltip content={label}>
        <v-button className={`hb-btn hb-btn--ghost hb-btn--sm ${`hb-session-group-action${action === 'delete' ? ' hb-session-group-action--danger' : ''}`}`}
          size="sm"
          aria-label={label}
          disabled={busy || !ids.length}
          onClick={() => {
            if (action === 'archive') run(ids, action)
            else setPending({ ids, connection: current })
          }}
        >
          <Icon size={13.5} aria-hidden />
        </v-button>
      </Tooltip>
      {pending && (
        <Modal open title={t('session.deleteAll')} onClose={cancel}
          footer={<>
            <v-button className="hb-btn hb-btn--secondary hb-btn--md" onClick={cancel}>{t('common.cancel')}</v-button>
            <v-button className="hb-btn hb-btn--danger hb-btn--md"
              disabled={busy || pending.connection !== current || pending.ids.some(id => !eligible.has(id))}
              onClick={() => {
                cancel()
                if (pending.connection === sharedProtocolClient.getConnectionSnapshot()) run(pending.ids, 'delete')
              }}>
              {t('session.confirmDelete')}
            </v-button>
          </>}>
          <Banner variant="warning">
            {t('session.deleteGroupWarning', { count: pending.ids.length, name })}
          </Banner>
        </Modal>
      )}
    </>
  )
}
