import { useContext, useEffect, useRef, useState } from 'react'
import type { DefaultsRow } from '@harbor/contracts'
import { Banner, Button, Field, Input, TrashIcon, useT } from '../../design-system/index.js'
import type { SettingsPageProps } from '../../plugin-api/index.js'
import { DefaultsContext, settings, useDefaults } from '../../state-settings/index.js'
import './agent.css'

function isValidRootInput(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('\0') || /^(?:[A-Za-z]:)?[\\/]+$/.test(trimmed)) return false
  return (
    trimmed.startsWith('/') ||
    trimmed === '~' ||
    trimmed.startsWith('~/') ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  )
}

export function ResourceRootsPage({ target, status }: SettingsPageProps) {
  const t = useT()
  const host = target
  const local = useContext(DefaultsContext)
  const remote = useDefaults(host ? host : '', host)
  const activeDefaults = host ? remote : local
  const data = activeDefaults?.data
  const error = activeDefaults?.error ?? ''
  const reload = () => activeDefaults?.reload()

  const [inputValue, setInputValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [saved, setSaved] = useState(false)

  const mountedRef = useRef(true)
  const hostRef = useRef(host)
  hostRef.current = host
  const saveSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    saveSeqRef.current += 1
    setBusy(false)
    setFailure('')
    setSaved(false)
    setInputValue('')
  }, [host])

  const dirty = inputValue.trim().length > 0
  useEffect(() => {
    status(dirty, busy)
  }, [status, dirty, busy])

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

  async function saveRoots(nextRoots: string[]): Promise<boolean> {
    if (busy) return false
    const seq = ++saveSeqRef.current
    const activeHost = host
    setBusy(true)
    setFailure('')
    setSaved(false)
    const nextValues = { ...currentRow.values }
    if (nextRoots.length > 0) {
      nextValues.resourceRoots = nextRoots
    } else {
      delete nextValues.resourceRoots
    }
    const result = await settings.save({ ...currentRow, values: nextValues }, activeHost)
    if (!mountedRef.current || seq !== saveSeqRef.current || hostRef.current !== activeHost) {
      return false
    }
    setBusy(false)
    if (!result.ok) {
      setFailure(result.error.code === 'CONFLICT' ? t('prefs.conflict') : result.error.message)
      reload()
      return false
    }
    setSaved(true)
    reload()
    return true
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
    const ok = await saveRoots([...roots, trimmed])
    if (ok) {
      setInputValue('')
    }
  }

  async function handleRemove(dir: string) {
    await saveRoots(roots.filter((item) => item !== dir))
  }

  return (
    <div className="hb-pref-form">
      <p>{t('prefs.resourceRootsDesc')}</p>
      <Field label={t('prefs.resourceRootsAdd')} hint={t('prefs.resourceRootsEnvHint')}>
        <div className="hb-resource-roots__add">
          <Input
            value={inputValue}
            disabled={busy}
            placeholder={t('prefs.resourceRootsPlaceholder')}
            maxLength={4096}
            onChange={(e) => {
              setInputValue(e.target.value)
              setSaved(false)
              if (failure) setFailure('')
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void handleAdd()
              }
            }}
          />
          <Button
            variant="primary"
            disabled={busy || !inputValue.trim()}
            onClick={() => void handleAdd()}
          >
            {t('prefs.resourceRootsAdd')}
          </Button>
        </div>
      </Field>
      {failure && <Banner variant="warning">{failure}</Banner>}
      {saved && !failure && (
        <span role="status" className="hb-resource-roots__status">
          {t('common.saved')}
        </span>
      )}
      {roots.length === 0 ? (
        <p className="hb-resource-roots__empty">{t('prefs.resourceRootsEmpty')}</p>
      ) : (
        <ul className="hb-resource-roots__list">
          {roots.map((dir) => (
            <li key={dir} className="hb-resource-roots__item">
              <code className="hb-resource-roots__path" title={dir}>
                {dir}
              </code>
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
