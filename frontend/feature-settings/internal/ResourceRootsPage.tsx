import { useContext, useState } from 'react'
import type { DefaultsRow } from '@harbor/contracts'
import { Banner, Button, Field, Input, Select, TrashIcon, useT } from '../../design-system/index.js'
import { DefaultsContext, SettingsResources, settings, useDefaults } from '../../state-settings/index.js'
import type { SettingsPageProps } from '../../plugin-api/index.js'

function isValidRootInput(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('\0')) return false
  return trimmed.startsWith('/') || trimmed === '~' || trimmed.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(trimmed)
}

export function ResourceRootsPage(_props: SettingsPageProps) {
  const t = useT()
  const resources = useContext(SettingsResources)
  const [selectedHost, setSelectedHost] = useState('')
  const host = selectedHost
  const local = useContext(DefaultsContext)!
  const remote = useDefaults(host, host)
  const { data, error, reload } = host ? remote : local

  const [inputValue, setInputValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [saved, setSaved] = useState(false)

  if (!data) {
    return error ? (
      <Banner variant="danger" action={<Button onClick={reload}>{t('prefs.retry')}</Button>}>
        {error}
      </Banner>
    ) : (
      <p role="status">{t('workbench.loading')}</p>
    )
  }

  const stored = data.rows.find((row) => row.scope === 'global' && row.id === '')
  const currentRow: DefaultsRow = stored ?? { scope: 'global', id: '', version: 0, values: {} }
  const roots = currentRow.values.resourceRoots ?? []

  async function saveRoots(nextRoots: string[]) {
    if (busy) return
    setBusy(true)
    setFailure('')
    setSaved(false)
    const nextValues = { ...currentRow.values }
    if (nextRoots.length > 0) {
      nextValues.resourceRoots = nextRoots
    } else {
      delete nextValues.resourceRoots
    }
    const result = await settings.save({ ...currentRow, values: nextValues }, host)
    setBusy(false)
    if (!result.ok) {
      setFailure(result.error.code === 'CONFLICT' ? t('prefs.conflict') : result.error.message)
      reload()
      return
    }
    setSaved(true)
    reload()
  }

  async function handleAdd() {
    const trimmed = inputValue.trim()
    if (!isValidRootInput(trimmed)) {
      setFailure(t('prefs.resourceRootsInvalidPath'))
      return
    }
    if (roots.includes(trimmed)) {
      setInputValue('')
      setFailure('')
      return
    }
    await saveRoots([...roots, trimmed])
    setInputValue('')
  }

  async function handleRemove(target: string) {
    await saveRoots(roots.filter((item) => item !== target))
  }

  return (
    <div className="hb-pref-form">
      <p>{t('prefs.resourceRootsDesc')}</p>
      {resources?.hosts && resources.hosts.length > 1 && (
        <Field label={t('prefs.targetHost')}>
          <Select
            value={host || 'local'}
            disabled={busy}
            options={resources.hosts.map((h) => ({ value: h.id || 'local', label: h.name }))}
            onValueChange={(v) => {
              setFailure('')
              setSaved(false)
              setSelectedHost(v === 'local' ? '' : v)
            }}
          />
        </Field>
      )}
      <Field label={t('prefs.resourceRootsAdd')} hint={t('prefs.resourceRootsEnvHint')}>
        <div className="hb-resource-roots__add">
          <Input
            value={inputValue}
            disabled={busy}
            placeholder={t('prefs.resourceRootsPlaceholder')}
            maxLength={4096}
            onChange={(e) => {
              setInputValue(e.target.value)
              if (failure) setFailure('')
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void handleAdd()
              }
            }}
          />
          <Button variant="primary" disabled={busy || !inputValue.trim()} onClick={() => void handleAdd()}>
            {t('prefs.resourceRootsAdd')}
          </Button>
        </div>
      </Field>
      {failure && <Banner variant="warning">{failure}</Banner>}
      {saved && !failure && <span role="status" className="hb-resource-roots__status">{t('common.saved')}</span>}
      {roots.length === 0 ? (
        <p className="hb-resource-roots__empty">{t('prefs.resourceRootsEmpty')}</p>
      ) : (
        <ul className="hb-resource-roots__list">
          {roots.map((dir) => (
            <li key={dir} className="hb-resource-roots__item">
              <code className="hb-resource-roots__path" title={dir}>{dir}</code>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                aria-label={`${t('prefs.resourceRootsRemove')} ${dir}`}
                onClick={() => void handleRemove(dir)}
              >
                <TrashIcon size={14} aria-hidden />
                {t('prefs.resourceRootsRemove')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
