import { useState, type FormEvent } from 'react'
import { Banner, Button, Field, Input, Modal, useI18n } from '../../design-system/index.js'
import { sharedProtocolClient, type ConnectionSnapshot } from '../../protocol-client/index.js'

export interface ConnectionModalProps {
  readonly open: boolean
  readonly conn: ConnectionSnapshot
  readonly onClose: () => void
}

export function ConnectionModal({ open, conn, onClose }: ConnectionModalProps) {
  const { t } = useI18n()
  const [wsUrlInput, setWsUrlInput] = useState(() => sharedProtocolClient.getConfig().wsUrl)
  const [tokenInput, setTokenInput] = useState(() => sharedProtocolClient.getConfig().token)

  const handleConnectSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const res = await sharedProtocolClient.connect({
      wsUrl: wsUrlInput.trim(),
      token: tokenInput.trim()
    })
    if (res.ok) {
      onClose()
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('conn.modalTitle')}
      size="sm"
      onSubmit={(e) => void handleConnectSubmit(e)}
      footer={
        <>
          {conn.state === 'connected' ? (
            <Button
              variant="danger"
              onClick={() => {
                sharedProtocolClient.disconnect()
                onClose()
              }}
            >
              {t('conn.disconnect')}
            </Button>
          ) : null}
          <Button variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" type="submit">
            {t('conn.connect')}
          </Button>
        </>
      }
    >
      <Field label={t('conn.wsUrlLabel')} htmlFor="hb-conn-ws-url" required>
        <Input
          id="hb-conn-ws-url"
          monospace
          value={wsUrlInput}
          onChange={(e) => setWsUrlInput(e.target.value)}
          placeholder={t('conn.wsUrlPlaceholder')}
          required
        />
      </Field>
      <Field
        label={t('conn.tokenLabel')}
        htmlFor="hb-conn-token"
        hint={t('conn.tokenHint')}
        required
      >
        <Input
          id="hb-conn-token"
          type="password"
          monospace
          value={tokenInput}
          onChange={(e) => setTokenInput(e.target.value)}
          placeholder={t('conn.tokenPlaceholder')}
          required
        />
      </Field>
      {conn.error ? <Banner variant="danger">{conn.error}</Banner> : null}
    </Modal>
  )
}
