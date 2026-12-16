import { useCallback, useEffect, useState } from 'react'
import type { RequestParams, RequestResults } from '@harbor/contracts'
import { Banner, Button, Field, Input, Select, Textarea, useT } from '../../design-system/index.js'
import type { SettingsPageProps } from '../../plugin-api/index.js'
import { settings } from '../../state-settings/index.js'

export function MemoryPage({target, bot, status}: SettingsPageProps & {bot?: boolean}) {
  const t = useT()
  const [note, setNote] = useState<RequestResults['memory.manage']>()
  const [revision, setRevision] = useState('')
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
    setRevision(result.value.history?.[0] ?? '')
    setDraft(result.value.text)
    if (input.action !== 'search') setTopic('')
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
          options={[...new Set([...note.files,...(bot ? [] : note.removed ?? []),note.name])].map(value => ({label:note.removed?.includes(value) ? t('memory.removed') + ' · ' + value : value,value}))}
          onValueChange={name => void request({action:'read',name})} />
      </Field>
      <div className="hb-pref-actions">
        <Input value={topic} placeholder={t('memory.search')} disabled={locked} maxLength={80}
          onChange={e => setTopic(e.target.value)} />
        <Button disabled={locked || !topic.trim()} onClick={() =>
          void request({action:'search',text:topic.trim()})}>{t('memory.search')}</Button>
        <Button disabled={locked || !topic.trim()} onClick={() =>
          void request({action:'read',name:topic.trim().replace(/\.md$/, '') + '.md'})}>{t('memory.add')}</Button>
      </div>
      {note.results && <div className="hb-pref-actions">
        {!note.results.length && t('prefs.none')}
        {note.results.map(hit => <Button key={hit.name} disabled={locked}
          onClick={() => void request({action:'read', name:hit.name})}>{hit.name}</Button>)}
      </div>}
      <Field label={t(note.status === 'agent' ? 'memory.agent' : note.status === 'stale' ? 'memory.stale' : note.status === 'verified' ? 'memory.verified' : 'memory.manual')} hint={note.source || t('memory.hint')}>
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
      {!bot && note.name !== 'MEMORY.md' && <div className="hb-pref-actions">
        {note.files.includes(note.name) && <Button disabled={locked} onClick={() =>
          void request({action:note.locked ? 'unlock' : 'lock',name:note.name,version:note.version})}>
          {t(note.locked ? 'memory.unlock' : 'memory.lock')}</Button>}
        {!!note.history?.length && <>
          <Select disabled={locked} value={revision} onValueChange={setRevision}
            options={note.history.map(value => ({value,label:new Date(value.slice(0,24)).toLocaleString()}))} />
          <Button disabled={locked || !revision} onClick={() =>
            void request({action:'restore',name:note.name,revision,version:note.version})}>{t('memory.restore')}</Button>
        </>}
      </div>}
      {!bot && <Button disabled={locked} aria-pressed={note.enabled} onClick={() =>
        void request({action:note.enabled ? 'disable' : 'enable',name:note.name})}>
        {t(note.enabled ? 'memory.enabled' : 'memory.disabled')}</Button>}
      {note.matches.map(associate => <Button key={associate} disabled={locked}
        onClick={() => void request({action:'associate',associate})}>{t('memory.associate')} · {associate}</Button>)}
    </>}
  </div>
}
