import { useCallback, useEffect, useState } from 'react'
import type { RequestParams, RequestResults } from '@harbor/contracts'
import { Banner, Button, Field, Input, Select, Textarea, useT } from '../../design-system/index.js'
import type { SettingsPageProps } from '../../plugin-api/index.js'
import { settings } from '../../state-settings/index.js'

export function MemoryPage({target, bot, status}: SettingsPageProps & {bot?: boolean}) {
  const t = useT()
  const [note, setNote] = useState<RequestResults['memory.manage']>()
  const [draft, setDraft] = useState('')
  const [topic, setTopic] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const dirty = !!note && draft !== note.text
  useEffect(() => status(dirty, busy), [status, dirty, busy])

  const request = useCallback(async (input: RequestParams<'memory.manage'>) => {
    setBusy(true)
    setConfirm(false)
    setSaved(false)
    const result = await settings.memory({...input, ...(bot ? {bot:target} : {workspace:target})})
    setBusy(false)
    setError(result.ok ? '' : result.error.message)
    if (!result.ok) return
    setNote(result.value)
    setDraft(result.value.text)
    setTopic('')
    setSaved(input.action === 'save')
  }, [bot, target])
  useEffect(() => { void request({action:'read'}) }, [request])
  const locked = busy || dirty
  return <div className="hb-pref-form">
    {error && <Banner variant="danger">{error}</Banner>}
    {!note && !busy && <Button onClick={() => void request({action:'read'})}>{t('prefs.retry')}</Button>}
    {note && <>
      <Field label={t('memory.file')} hint={note.path}>
        <Select value={note.name} disabled={locked}
          options={[...new Set([...note.files,note.name])].map(value => ({label:value,value}))}
          onValueChange={name => void request({action:'read',name})} />
      </Field>
      <div className="hb-pref-actions">
        <Input value={topic} placeholder={t('memory.add')} disabled={locked} maxLength={80}
          onChange={e => setTopic(e.target.value)} />
        <Button disabled={locked || !topic.trim()} onClick={() =>
          void request({action:'read',name:topic.trim().replace(/\.md$/, '') + '.md'})}>{t('memory.add')}</Button>
      </div>
      <Field label={t(note.status === 'stale' ? 'memory.stale' : note.status === 'verified' ? 'memory.verified' : 'memory.manual')} hint={t('memory.hint')}>
        <Textarea monospace rows={12} value={draft} disabled={busy}
          onChange={e => { setDraft(e.target.value); setConfirm(false); setSaved(false) }} />
      </Field>
      <div className="hb-pref-actions">
        <Button disabled={busy} onClick={() => void request({action:'read',name:note.name})}>{t('prefs.retry')}</Button>
        {note.name !== 'MEMORY.md' && note.files.includes(note.name) &&
          <Button variant="danger" disabled={locked} onClick={() => confirm
            ? void request({action:'delete',version:note.version,name:note.name}) : setConfirm(true)}>
            {t(confirm ? 'memory.confirm' : 'memory.remove')}</Button>}
        <Button variant="primary" disabled={busy || !dirty} onClick={() =>
          void request({action:'save',version:note.version,name:note.name,text:draft})}>
          {t(saved ? 'memory.saved' : 'common.save')}</Button>
      </div>
      {!bot && <Button disabled={locked} aria-pressed={note.enabled} onClick={() =>
        void request({action:note.enabled ? 'disable' : 'enable',name:note.name})}>
        {t(note.enabled ? 'memory.enabled' : 'memory.disabled')}</Button>}
      {note.matches.map(associate => <Button key={associate} disabled={locked}
        onClick={() => void request({action:'associate',associate})}>{t('memory.associate')} · {associate}</Button>)}
    </>}
  </div>
}
