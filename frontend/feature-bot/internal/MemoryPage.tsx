import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  hostKey,
  parseMemoryEntries,
  removeMemoryEntry,
  resourceHost,
  toggleMemoryCheckbox,
  type MemoryEntry,
  type RequestParams,
  type RequestResults
} from '@harbor/contracts'
import {
  Badge,
  Banner,
  Field,
  SegmentedControl,
  useT
} from '../../design-system/index.js'
import type { SettingsPageProps } from '../../plugin-api/index.js'
import { botService } from '../../state-bots/index.js'
import { SettingsResources } from '../../state-settings/index.js'
import { PendingMemory, candidates, reviewText, type Candidate } from './PendingMemory.js'
import './bot.css'

type ViewMode = 'pending' | 'checklist' | 'source'

export function MemoryPage({
  target,
  close,
  status,
  hidden = false
}: SettingsPageProps & { bot?: boolean; hidden?: boolean }) {
  const t = useT()
  const checkId = useId()
  const resources = useContext(SettingsResources)
  const [note, setNote] = useState<RequestResults['memory.manage']>()
  const [evoStatus, setEvoStatus] = useState<RequestResults['evolution.status']>()
  const [draft, setDraft] = useState('')
  const [topic, setTopic] = useState('')
  const [view, setView] = useState<ViewMode>()
  const [pending, setPending] = useState<Candidate[]>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [repaired, setRepaired] = useState(false)
  const [restore, setRestore] = useState(false)
  const [resetDraft, setResetDraft] = useState(false)
  const [saved, setSaved] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const mountedRef = useRef(true)
  const targetRef = useRef(target)
  targetRef.current = target
  const noteNameRef = useRef(note?.name)
  noteNameRef.current = note?.name
  const memorySeqRef = useRef(0)
  const evoSeqRef = useRef(0)
  const scanSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setRepaired(false)
    setNote(undefined)
    setPending([])
    setView(undefined)
    setTopic('')
    setResetDraft(false)
    setEvoStatus(undefined)
    setDraft('')
    setRestore(false)
    setSelected([])
    memorySeqRef.current += 1
    evoSeqRef.current += 1
    scanSeqRef.current += 1
    setBusy(false)
    setScanning(false)
    setError('')
    setNotice('')
  }, [target])

  const dirty = Boolean(note && draft !== note.text)
  useEffect(() => status(dirty, busy || scanning), [status, dirty, busy, scanning])

  const loadEvolutionStatus = useCallback(async () => {
    const seq = ++evoSeqRef.current
    const activeTarget = target
    const res = await botService.evolutionStatus(activeTarget)
    if (!mountedRef.current || seq !== evoSeqRef.current || targetRef.current !== activeTarget) return
    if (res.ok) setEvoStatus(res.value)
  }, [target])

  const request = useCallback(
    async (input: Omit<RequestParams<'memory.manage'>, 'bot'>) => {
      const seq = ++memorySeqRef.current
      const activeTarget = target
      setBusy(true)
      if (input.action === 'review' || input.action === 'repair' || input.action === 'restore') setNotice('')
      setConfirm(false)
      setResetDraft(false)
      setSaved(false)
      const result = await botService.memory({ ...input, bot: activeTarget })
      if (!mountedRef.current || seq !== memorySeqRef.current || targetRef.current !== activeTarget) {
        return null
      }
      if (!result.ok) {
        setBusy(false)
        setError(result.error.message)
        return null
      }
      setError('')
      const note = result.value
      // Search matches file names as well as text. All Bot notes have a .md suffix.
      // This gives one versioned snapshot of every topic without a request per file.
      if (input.action !== 'search' && input.action !== 'review') {
        const all = note.files.some(name => name !== note.name)
          ? await botService.memory({ action: 'search', bot: activeTarget, text: '.md' })
          : undefined
        if (!mountedRef.current || seq !== memorySeqRef.current || targetRef.current !== activeTarget) return null
        if (all && !all.ok) setError(all.error.message)
        const rows = candidates(all?.ok && all.value.results ? all.value.results : [note])
        setPending(rows)
        setView(previous => previous ?? (rows.length ? 'pending' : 'checklist'))
      }
      setBusy(false)
      setSelected([])
      setRestore(false)
      setRepaired(input.action === 'repair' || input.action === 'restore')
      setNote(result.value)
      setDraft(result.value.text)
      if (input.action !== 'search') setTopic('')
      setSaved(input.action === 'save')
      return result.value
    },
    [target]
  )

  useEffect(() => {
    void request({ action: 'read' })
    void loadEvolutionStatus()
  }, [request, loadEvolutionStatus])

  const entries = useMemo(() => parseMemoryEntries(draft), [draft])
  async function reviewPending(rows: Candidate[], accept: boolean) {
    if (busy || dirty || scanning || !rows.length || !note) return
    const activeTarget = target
    const seq = ++memorySeqRef.current
    const current = () => mountedRef.current && seq === memorySeqRef.current && targetRef.current === activeTarget
    const files = new Set(rows.map(r => r.file))
    let saved = 0
    let fileName = ''
    let failure = ''
    setBusy(true)
    setNotice('')
    setError('')
    try {
      for (const file of files) {
        fileName = file.name
        const group = rows.filter(r => r.file === file)
        const text = reviewText(file, group, accept)
        if (text === null) throw Error(t('memory.changed'))
        const result = await botService.memory({
          bot: activeTarget, name: file.name, action: 'save', version: file.version, text
        })
        if (!current()) return
        if (!result.ok) throw Error(result.error.message)
        saved += group.length
        if (!accept) {
          for (const row of group) {
            const dismissed = await botService.evolutionDismiss({ bot: activeTarget, text: row.entry.text })
            if (!current()) return
            if (!dismissed.ok) throw Error(dismissed.error.message)
          }
        }
      }
    } catch (err) {
      failure = t('memory.reviewFailed', {
        count: saved, file: fileName, reason: err instanceof Error ? err.message : String(err)
      })
    }
    if (!current()) return
    const refreshed = await request({ action: 'read', name: noteNameRef.current })
    if (!refreshed || !mountedRef.current || seq + 1 !== memorySeqRef.current || targetRef.current !== activeTarget) return
    if (failure) setError(failure)
    void loadEvolutionStatus()
  }
  const visibleEntries = useMemo(() => entries.filter((e) => e.kind !== 'blank'), [entries])

  const handleToggleEntry = useCallback(
    async (entry: MemoryEntry) => {
      if (!note || busy) return
      const activeTarget = target
      const nextText = toggleMemoryCheckbox(draft, entry.lineIndex)
      if (nextText === draft) return
      setDraft(nextText)
      setNotice('')
      const savedNote = await request({
        action: 'save',
        version: note.version,
        name: note.name,
        text: nextText
      })
      if (savedNote && mountedRef.current && targetRef.current === activeTarget) {
        void loadEvolutionStatus()
      }
    },
    [note, busy, draft, request, loadEvolutionStatus, target]
  )

  const handleDismissEntry = useCallback(
    async (entry: MemoryEntry) => {
      if (!note || busy) return
      const activeTarget = target
      const nextText = removeMemoryEntry(draft, entry.lineIndex)
      setDraft(nextText)
      setNotice('')
      const savedNote = await request({
        action: 'save',
        version: note.version,
        name: note.name,
        text: nextText
      })
      if (savedNote && mountedRef.current && targetRef.current === activeTarget) {
        const seq = ++evoSeqRef.current
        const dismissed = await botService.evolutionDismiss({
          bot: activeTarget,
          text: entry.text
        })
        if (!mountedRef.current || seq !== evoSeqRef.current || targetRef.current !== activeTarget) {
          return
        }
        if (dismissed.ok) {
          setEvoStatus(dismissed.value)
        }
      }
    },
    [note, busy, draft, request, target]
  )

  const handleOpenEvidence = useCallback(
    (sessionId: string) => {
      if (!resources?.openSession) return
      const botHost = resourceHost(target)
      const qualified = botHost && !resourceHost(sessionId) ? hostKey(botHost, sessionId) : sessionId
      const outcome = resources.openSession(qualified)
      if (outcome?.status === 'unavailable') {
        setError(
          outcome.reason === 'offline'
            ? t('memory.evidenceSessionOffline')
            : t('memory.evidenceSessionUnavailable')
        )
        return
      }
      close()
    },
    [resources, target, close, t]
  )

  const handleScanNow = useCallback(
    async (resume = false) => {
      if (scanning || busy) return
      const seq = ++scanSeqRef.current
      const activeTarget = target
      setScanning(true)
      setError('')
      setNotice('')
      const res = await botService.evolutionRun({ bot: activeTarget, resume, force: true })
      if (!mountedRef.current || seq !== scanSeqRef.current || targetRef.current !== activeTarget) {
        return
      }
      setScanning(false)
      if (!res.ok) {
        setError(res.error.message)
        return
      }
      if (res.value.addedCount > 0) {
        setNotice(t('memory.evolutionExtracted', { count: res.value.addedCount }))
        setView('pending')
        await request({ action: 'read', name: noteNameRef.current })
        if (!mountedRef.current || seq !== scanSeqRef.current || targetRef.current !== activeTarget) {
          return
        }
      } else if (res.value.status === 'failed' || res.value.status === 'paused') {
        setError(res.value.reason ?? t('memory.evolutionNoSignal'))
      } else {
        setNotice(t('memory.evolutionNoSignal'))
      }
      await loadEvolutionStatus()
    },
    [scanning, busy, target, t, request, loadEvolutionStatus]
  )

  const locked = busy || scanning || dirty

  const reasons = {
    duplicate: 'memory.duplicate', path: 'memory.path', history: 'memory.history',
    policy: 'memory.policy', format: 'memory.format'
  } as const
  const checklistBlocks = useMemo(() => {
    const out: Array<
      | { readonly type: 'entry'; readonly entry: MemoryEntry }
      | { readonly type: 'code'; readonly key: number }
    > = []
    let inCodeRun = false
    for (const entry of visibleEntries) {
      if (entry.inCodeBlock) {
        if (!inCodeRun) {
          out.push({ type: 'code', key: entry.lineIndex })
          inCodeRun = true
        }
        continue
      }
      inCodeRun = false
      out.push({ type: 'entry', entry })
    }
    return out
  }, [visibleEntries])

  return (
    <div className="hb-pref-form" hidden={hidden}>
      {error && <Banner variant="danger">{error}</Banner>}
      {repaired && <Banner variant="info">{t('memory.repaired')}</Banner>}
      {notice && <Banner variant="info">{notice}</Banner>}
      {evoStatus?.paused && (
        <Banner variant="warning">
          <div className="hb-memory-banner-row">
            <span>{t('memory.evolutionPaused', { reason: evoStatus.pausedReason ?? '' })}</span>
            <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={locked} onClick={() => void handleScanNow(true)}>
              {t('memory.evolutionResume')}
            </v-button>
          </div>
        </Banner>
      )}
      {!note && !busy && (
        <v-button className="hb-btn hb-btn--secondary hb-btn--md" onClick={() => void request({ action: 'read' })}>{t('prefs.retry')}</v-button>
      )}
      {note && (
        <>
          <div className="hb-memory-toolbar">
            <SegmentedControl
              ariaLabel={t('memory.file')}
              value={view ?? 'checklist'}
              onChange={(next: ViewMode) => {
                if (locked) return
                setView(next)
                setConfirm(false)
              }}
              size="sm"
              options={[
                { value: 'pending', disabled: locked, label: t('memory.pendingTab', { count: pending.length }) },
                { value: 'checklist', disabled: locked, label: t('memory.viewChecklist') },
                { value: 'source', disabled: locked, label: t('memory.viewSource') }
              ]}
            />
            <div className="hb-memory-toolbar__meta">
              <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                size="sm"
                disabled={busy || scanning || dirty}
                onClick={() => void handleScanNow(false)}
              >
                {scanning ? t('memory.evolutionScanning') : t('memory.evolutionScan')}
              </v-button>
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={locked} onClick={() => {
                setView('checklist')
                void request({ action: 'review', name: note.name, version: note.version })
              }}>{t('memory.review')}</v-button>
            </div>
          </div>

          {view === 'pending' ? (
            <PendingMemory rows={pending} locked={locked} review={reviewPending}
              open={resources?.openSession ? handleOpenEvidence : undefined}
              reload={() => { void request({ action: 'read', name: note.name }); void loadEvolutionStatus() }} />
          ) : <>
          {note.canRestore && <div className="hb-pref-actions">
            <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={locked} onClick={() => restore
              ? void request({ action: 'restore', name: note.name, version: note.version })
              : setRestore(true)}>{t(restore ? 'memory.confirmRestore' : 'memory.restore')}</v-button>
            {restore && <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={() => setRestore(false)}>{t('common.cancel')}</v-button>}
          </div>}
          {note.suggestions && <section className="hb-memory-review">
            <strong>{note.name}</strong>
            <p>{t(note.suggestions.length ? 'memory.reviewHelp' : 'memory.emptyReview')}</p>
            {note.suggestions.map(fix => {
              const id = fix.after !== undefined ? `${checkId}-fix-${fix.id}` : undefined
              const Text = id ? 'label' : 'div'
              return (
                <div className="hb-memory-review__item" key={fix.id}>
                  {id && <v-checkbox id={id} checked={selected.includes(fix.id)}
                    aria-label={t(reasons[fix.kind]) + ' · L' + fix.line}
                    disabled={locked}
                    onchange={({ detail: { checked } }) => setSelected(ids => {
                      if (ids.includes(fix.id) === checked) return ids
                      return checked ? [...ids, fix.id] : ids.filter(item => item !== fix.id)
                    })} />}
                  <Text htmlFor={id} className="hb-memory-review__text">
                    <strong>{t(reasons[fix.kind])} · L{fix.line}</strong>
                    <span>{fix.before}</span>
                    <span>{fix.after === undefined ? t('memory.advice') : '→ ' + (fix.after || t('memory.removeDuplicate'))}</span>
                    {fix.evidence && <small>{fix.evidence}</small>}
                  </Text>
                </div>
              )
            })}
            <div className="hb-pref-actions">
              <v-button className="hb-btn hb-btn--secondary hb-btn--md" disabled={busy} onClick={() => {
                setNote({ ...note, suggestions: undefined })
                setSelected([])
              }}>{t('common.close')}</v-button>
              <v-button className="hb-btn hb-btn--primary hb-btn--md" disabled={locked || !selected.length}
                onClick={() => void request({ action: 'repair', name: note.name, version: note.version, fixes: selected })}>
                {t('memory.apply', { count: selected.length })}
              </v-button>
            </div>
          </section>}
          <Field label={t('memory.file')} hint={note.path}>
            <v-select className="hb-select hb-select--default"
              value={note.name}
              disabled={locked}
              options={[...new Set([...note.files, note.name])].map((value) => ({
                label: value,
                value
              }))}
              onchange={event => {
                const name = event.detail.value
                const field = event.currentTarget as HTMLElementTagNameMap['v-select']
                field.value = note.name
                setNotice('')
                void request({ action: 'read', name })
              }}
            />
          </Field>
          <div className="hb-memory-search-row">
            <v-input className="hb-input"
              value={topic}
              placeholder={t('memory.search')}
              disabled={locked}
              maxlength={80}
              oninput={(e) => setTopic(e.detail.value)}
            />
            <v-button className="hb-btn hb-btn--secondary hb-btn--md"
              disabled={locked || !topic.trim()}
              onClick={() => void request({ action: 'search', text: topic.trim() })}
            >
              {t('memory.search')}
            </v-button>
            <v-button className="hb-btn hb-btn--secondary hb-btn--md"
              disabled={locked || !topic.trim()}
              onClick={() =>
                void request({
                  action: 'read',
                  name: topic.trim().replace(/\.md$/, '') + '.md'
                })
              }
            >
              {t('memory.add')}
            </v-button>
          </div>
          {note.results && (
            <div className="hb-memory-search-results">
              {!note.results.length && <span>{t('prefs.none')}</span>}
              {note.results.map((hit) => (
                <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                  key={hit.name}
                  size="sm"
                  disabled={locked}
                  onClick={() => void request({ action: 'read', name: hit.name })}
                >
                  {hit.name}
                </v-button>
              ))}
            </div>
          )}

          {view === 'checklist' ? (
            <div className="hb-memory-checklist" role="list" aria-label={note.name}>
              {checklistBlocks.length === 0 && (
                <p className="hb-memory-empty">{t('memory.emptyChecklist')}</p>
              )}
              {checklistBlocks.map((block) => {
                if (block.type === 'code') {
                  return (
                    <div key={`code-${block.key}`} className="hb-memory-code-note">
                      {t('memory.codeBlockNote')}
                    </div>
                  )
                }
                const { entry } = block
                if (entry.kind === 'heading') {
                  return (
                    <div key={entry.lineIndex} className="hb-memory-heading">
                      {entry.text}
                    </div>
                  )
                }
                if (entry.kind === 'plain') {
                  return (
                    <div
                      key={entry.lineIndex}
                      className="hb-memory-row hb-memory-row--plain"
                      role="listitem"
                    >
                      <span className="hb-memory-row__text">{entry.text}</span>
                    </div>
                  )
                }
                return (
                  <div
                    key={entry.lineIndex}
                    role="listitem"
                    className={`hb-memory-row ${entry.pending ? 'hb-memory-row--pending' : 'hb-memory-row--checked'}`}
                  >
                    <div className="hb-memory-row__label">
                      <v-checkbox
                        id={`${checkId}-line-${entry.lineIndex}`}
                        className="hb-memory-row__checkbox"
                        checked={entry.checked}
                        disabled={busy || scanning}
                        onchange={() => void handleToggleEntry(entry)}
                      />
                      <label htmlFor={`${checkId}-line-${entry.lineIndex}`} className="hb-memory-row__body">
                        <span className="hb-memory-row__text">{entry.text}</span>
                        <span className="hb-memory-row__badges">
                          {entry.pending && (
                            <Badge variant="warning">{t('memory.pendingBadge')}</Badge>
                          )}
                          {entry.isReplacement && (
                            <Badge variant="info">{t('memory.replacesBadge')}</Badge>
                          )}
                        </span>
                      </label>
                    </div>
                    <div className="hb-memory-row__actions">
                      {entry.evidenceSessionId && resources?.openSession && (
                        <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                          size="sm"
                          disabled={dirty || busy || scanning}
                          onClick={() => handleOpenEvidence(entry.evidenceSessionId!)}
                        >
                          {t('memory.openSourceSession')}
                        </v-button>
                      )}
                      {entry.pending && (
                        <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                          size="sm"
                          aria-label={t('memory.dismiss')}
                          title={t('memory.dismiss')}
                          disabled={busy || scanning}
                          onClick={() => void handleDismissEntry(entry)}
                        >
                          ✕
                        </v-button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <Field label={t('memory.manual')} hint={t('memory.hint')}>
              <textarea className="hb-textarea hb-textarea--mono"
                rows={12}
                value={draft}
                disabled={busy || scanning}
                onChange={(e) => {
                  setResetDraft(false)
                  setDraft(e.target.value)
                  setConfirm(false)
                  setSaved(false)
                }}
              />
            </Field>
          )}

          <div className="hb-pref-actions">
            <v-button className="hb-btn hb-btn--secondary hb-btn--md"
              disabled={busy || scanning}
              onClick={() => {
                if (dirty && !resetDraft) {
                  setResetDraft(true)
                  return
                }
                setNotice('')
                void request({ action: 'read', name: note.name })
                void loadEvolutionStatus()
              }}
            >
              {t(resetDraft ? 'prefs.discard' : 'prefs.retry')}
            </v-button>
            {resetDraft && <v-button className="hb-btn hb-btn--ghost hb-btn--md" onClick={() => setResetDraft(false)}>{t('prefs.keepEditing')}</v-button>}
            {note.name !== 'MEMORY.md' && note.files.includes(note.name) && (
              <v-button className="hb-btn hb-btn--danger hb-btn--md"
                disabled={locked}
                onClick={() =>
                  confirm
                    ? void request({ action: 'delete', version: note.version, name: note.name })
                    : setConfirm(true)
                }
              >
                {t(confirm ? 'memory.confirm' : 'memory.remove')}
              </v-button>
            )}
            {view === 'source' && (
              <v-button className="hb-btn hb-btn--primary hb-btn--md"
                disabled={busy || scanning || !dirty}
                onClick={() =>
                  void request({
                    action: 'save',
                    version: note.version,
                    name: note.name,
                    text: draft
                  }).then((okNote) => {
                    if (okNote) void loadEvolutionStatus()
                  })
                }
              >
                {t(saved ? 'memory.saved' : 'common.save')}
              </v-button>
            )}
          </div>
          </>}
        </>
      )}
    </div>
  )
}
