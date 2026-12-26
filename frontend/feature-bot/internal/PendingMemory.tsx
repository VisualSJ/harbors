import { useId, useState } from 'react'
import {
  parseMemoryEntries, removeMemoryEntry, toggleMemoryCheckbox,
  type MemoryEntry, type RequestResults
} from '@harbor/contracts'
import { Badge, useT } from '../../design-system/index.js'

type Note = RequestResults['memory.manage']
export type MemoryFile = Pick<Note, 'name' | 'text' | 'version'>
export interface Candidate {
  key: string
  file: MemoryFile
  entry: MemoryEntry
}

export function candidates(files: MemoryFile[]): Candidate[] {
  return files.flatMap(file => parseMemoryEntries(file.text)
    .filter(entry => entry.pending)
    .map(entry => ({ file, entry, key: [file.name, file.version, entry.lineIndex].join(':') })))
}

// Accepting a replacement may remove an earlier line. Resolve subsequent rows
// against the remaining pending lines, never against a shifted absolute offset.
export function reviewText(file: MemoryFile, rows: Candidate[], accept: boolean) {
  let text = file.text
  const pending = parseMemoryEntries(text).filter(e => e.pending)
  for (const { entry } of [...rows].sort((a, b) => b.entry.lineIndex - a.entry.lineIndex)) {
    const index = pending.findIndex(e => e.lineIndex === entry.lineIndex)
    const current = parseMemoryEntries(text).filter(e => e.pending)[index]
    if (!current || current.rawLine !== entry.rawLine) return null
    text = accept ? toggleMemoryCheckbox(text, current.lineIndex, true)
      : removeMemoryEntry(text, current.lineIndex)
  }
  return text
}

export function PendingMemory({ rows, locked, review, open, reload }: {
  rows: Candidate[]
  locked: boolean
  review: (rows: Candidate[], accept: boolean) => void
  open?: (session: string) => void
  reload: () => void
}) {
  const t = useT()
  const checkId = useId()
  const [selection, setSelection] = useState(new Set<string>())
  const chosen = rows.filter(row => selection.has(row.key))
  const count = chosen.length
  return <>
    <div className="hb-memory-toolbar">
      {rows.length > 0 && <span className="hb-memory-select-all">
        <v-checkbox id={checkId} disabled={locked} checked={count === rows.length}
          indeterminate={count > 0 && count < rows.length}
          onchange={({ detail: { checked } }) => setSelection(new Set(checked ? rows.map(r => r.key) : []))} />
        <label htmlFor={checkId}>{t('memory.selectAll')}</label>
      </span>}
      <div className="hb-memory-toolbar__meta">
        <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" disabled={locked} onClick={reload}>{t('prefs.retry')}</v-button>
        {count > 0 && <>
          <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={locked} onClick={() => review(chosen, true)}>{t('memory.acceptMany', { count })}</v-button>
          <v-button className="hb-btn hb-btn--danger hb-btn--sm" size="sm" disabled={locked} onClick={() => review(chosen, false)}>{t('memory.rejectMany', { count })}</v-button>
        </>}
      </div>
    </div>
    {!rows.length && <p className="hb-memory-empty">{t('memory.noPending')}</p>}
    <div className="hb-memory-checklist">
      {rows.map((row, index) => {
        const id = checkId + '-' + index
        const { entry, key, file } = row
        const session = entry.evidenceSessionId
        return <div className="hb-memory-row hb-memory-candidate" key={key}>
          <div className="hb-memory-row__label">
            <v-checkbox id={id} className="hb-memory-row__checkbox" disabled={locked}
              checked={selection.has(key)} onchange={({ detail: { checked } }) => {
                setSelection(previous => {
                  const next = new Set(previous)
                  if (checked) next.add(key)
                  else next.delete(key)
                  return next
                })
              }} />
            <label htmlFor={id} className="hb-memory-row__body">
              <span className="hb-memory-row__text">{entry.text}</span>
              <span className="hb-memory-row__badges">
                <small>{file.name} · L{entry.lineNumber}</small>
                {entry.isReplacement && <Badge variant="info">{t('memory.replacesBadge')}</Badge>}
              </span>
            </label>
          </div>
          <div className="hb-memory-row__actions">
            {session && open && <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" disabled={locked} title={session}
              onClick={() => open(session)}>{t('memory.openSourceSession')}</v-button>}
            <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={locked} onClick={() => review([row], true)}>{t('memory.accept')}</v-button>
            <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" disabled={locked} onClick={() => review([row], false)}>{t('memory.reject')}</v-button>
          </div>
        </div>
      })}
    </div>
  </>
}
