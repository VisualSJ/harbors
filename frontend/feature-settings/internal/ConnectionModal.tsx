import { useState, type FormEvent } from 'react'
import { Banner, Button, Field, Input, useI18n } from '../../design-system/index.js'
import { settings, type ConnectionSnapshot } from '../../state-settings/index.js'

export interface ConnectionModalProps {
  readonly conn: ConnectionSnapshot
  readonly onClose: () => void
}

export function ConnectionPage({ conn, onClose }: ConnectionModalProps) {
  const { t } = useI18n()
  const [wsUrlInput, setWsUrlInput] = useState(() => settings.connection().wsUrl)
  const [tokenInput, setTokenInput] = useState(() => settings.connection().token)

  const handleConnectSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const res = await settings.connect({
      wsUrl: wsUrlInput.trim(),
      token: tokenInput.trim()
    })
    if (res.ok) {
      onClose()
    }
  }

  return (
    <form className="hb-pref-form" onSubmit={e => void handleConnectSubmit(e)}>
      <Field
        label={t('conn.wsUrlLabel')}
        htmlFor="hb-conn-ws-url"
        hint={t('conn.wsUrlHint')}
        required
      >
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
      <div className="hb-pref-actions">
          {conn.state === 'connected' ? (
            <Button
              variant="danger"
              onClick={() => {
                settings.disconnect()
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
      </div>
    </form>
  )
}
