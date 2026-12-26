import type { AgentStatus, SessionId } from '@harbor/contracts'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Badge,
  Banner,
  EmptyState,
  PanelHeader,
  StatusDot,
  useHarborTheme,
  useT,
  type StatusDotTone,
  type TranslatorFn
} from '../../design-system/index.js'
import { useTerminalPreferences } from './terminal-preferences.js'
import {
  subscribePtyChunks,
  useTerminalsStore
} from '../../state-terminals/index.js'
import { terminalAppearance, updateTerminalAppearance } from './appearance.js'
import './terminal.css'

export interface TerminalPaneProps {
  readonly sessionId: SessionId | null
  readonly hostOffline?: boolean
  readonly visible?: boolean
  readonly focused?: boolean
  readonly connectionKey?: string
  readonly reconnectEpoch?: number
  readonly createTerminal?: (options: ConstructorParameters<typeof Terminal>[0]) => {
    readonly terminal: Terminal
    readonly fitAddon: FitAddon
  }
}

function decodeBase64Bytes(encoded: string): Uint8Array {
  if (!encoded) return new Uint8Array(0)
  const raw = atob(encoded)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return bytes
}

function statusLabel(status: AgentStatus, t: TranslatorFn): string {
  switch (status) {
    case 'running':
      return t('status.running')
    case 'waiting_approval':
      return t('status.waitingApproval')
    case 'waiting_input':
      return t('status.waitingInput')
    case 'dormant':
      return t('status.dormant')
    case 'error':
      return t('status.error')
    case 'exited':
      return t('status.exited')
    case 'idle':
    default:
      return t('status.idle')
  }
}

function statusToTone(status: AgentStatus): { readonly tone: StatusDotTone; readonly pulse: boolean } {
  switch (status) {
    case 'running':
      return { tone: 'running', pulse: true }
    case 'waiting_approval':
    case 'waiting_input':
      return { tone: 'warning', pulse: true }
    case 'error':
      return { tone: 'error', pulse: false }
    case 'dormant':
    case 'exited':
      return { tone: 'muted', pulse: false }
    case 'idle':
    default:
      return { tone: 'idle', pulse: false }
  }
}

function safeFitTerminal(
  terminal: Terminal,
  fitAddon: FitAddon,
  container: HTMLDivElement
): boolean {
  if (!container.isConnected || container.clientWidth <= 0 || container.clientHeight <= 0) {
    return false
  }
  if (!terminal.element || !terminal.element.isConnected) {
    return false
  }
  try {
    const proposed = fitAddon.proposeDimensions()
    if (!proposed || proposed.cols <= 0 || proposed.rows <= 0) {
      return false
    }
    fitAddon.fit()
    return true
  } catch {
    return false
  }
}

export const TERMINAL_AUX_KEYS = [
  ['Esc', '\x1b'],
  ['Tab', '\t'],
  ['Ctrl+C', '\x03'],
  ['↑', '\x1b[A'],
  ['↓', '\x1b[B'],
  ['←', '\x1b[D'],
  ['→', '\x1b[C']
] as const

function isMobileViewport(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof window.innerWidth === 'number' && window.innerWidth > 0 && window.innerWidth <= 760) return true
  return Boolean(window.matchMedia?.('(max-width: 760px)').matches)
}

function setInputMode(term: Terminal, writable: boolean) {
  term.options.disableStdin = !writable
  term.options.cursorBlink = writable
  // disableStdin alone still allows the hidden textarea to summon a phone keyboard.
  if (term.textarea) {
    term.textarea.readOnly = !writable
    term.textarea.inputMode = writable ? 'text' : 'none'
    term.textarea.tabIndex = writable ? 0 : -1
  }
}

export function TerminalPane({
  sessionId,
  hostOffline = false,
  visible = true,
  focused = true,
  connectionKey = 'default',
  reconnectEpoch = 0,
  createTerminal
}: TerminalPaneProps) {
  const t = useT()
  const { theme } = useHarborTheme()
  const preferences = useTerminalPreferences()
  const appearance = useMemo(() => terminalAppearance(preferences, theme), [preferences, theme])
  const appearanceRef = useRef(appearance)
  const createTerminalRef = useRef(createTerminal)
  createTerminalRef.current = createTerminal

  const containerRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const syncRef = useRef<(() => void) | null>(null)
  const reattachRef = useRef<(() => void) | null>(null)
  const ownerRef = useRef<symbol | null>(null)
  const lastEpochRef = useRef(reconnectEpoch)
  const latestEpochRef = useRef(reconnectEpoch)
  latestEpochRef.current = reconnectEpoch
  const [dims, setDims] = useState<{ readonly cols: number; readonly rows: number } | null>(null)
  const [mobileViewport, setMobileViewport] = useState(isMobileViewport)
  const [touchUnlocked, setTouchUnlocked] = useState(false)

  useEffect(() => {
    setTouchUnlocked(false)
  }, [sessionId, connectionKey])

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return
    const query = window.matchMedia('(max-width: 760px)')
    const sync = () => {
      const matches = isMobileViewport()
      setMobileViewport(matches)
      if (!matches) setTouchUnlocked(false)
    }
    query.addEventListener?.('change', sync)
    window.addEventListener('resize', sync)
    return () => {
      query.removeEventListener?.('change', sync)
      window.removeEventListener('resize', sync)
    }
  }, [])

  const session = useTerminalsStore((s) =>
    sessionId ? s.sessions.find((item) => item.sessionId === sessionId) : undefined
  )
  const canAttach = !hostOffline && (session?.capabilities?.includes('attach') ?? session?.status !== 'exited')
  const fgPgid = useTerminalsStore((s) =>
    sessionId ? s.fgPgidBySession[sessionId] : undefined
  )
  const control = useTerminalsStore(s => sessionId ? s.controlBySession[sessionId] : undefined)
  const remote = useTerminalsStore(s => s.isRemote())
  const touchMode = remote || mobileViewport
  const serverWritable = control?.writable === true
  const writable = serverWritable && (remote || !mobileViewport || touchUnlocked)
  const view = useRef({ visible, focused, control, writable, cols: session?.cols, rows: session?.rows })
  const changeTerminalControl = useTerminalsStore(s => s.changeTerminalControl)
  const attachSession = useTerminalsStore((s) => s.attachSession)
  const detachSession = useTerminalsStore((s) => s.detachSession)
  const sendInput = useTerminalsStore((s) => s.sendInput)
  const resizeTerminal = useTerminalsStore((s) => s.resizeTerminal)

  // Update the existing xterm without detaching, replaying output or taking
  // focus. The existing sizing path only sends PTY sizes for visible writers.
  useLayoutEffect(() => {
    appearanceRef.current = appearance
    const term = termRef.current
    if (term) updateTerminalAppearance(term, appearance, () => syncRef.current?.())
  }, [appearance])

  // Tab switches and movement only affect measurement and focus. Keep the
  // xterm instance, scrollback, event stream and input binding alive.
  useLayoutEffect(() => {
    const previous = view.current
    view.current = { visible, focused, control, writable, cols: session?.cols, rows: session?.rows }
    if (visible) syncRef.current?.()
    const term = termRef.current
    if (!term) return
    setInputMode(term, writable)
    if (!visible || !focused || !writable) term.blur()
    // Returning control from another device must never move local focus.
    else if (!touchMode && (!previous.control || !previous.focused || !previous.visible) &&
        document.activeElement === document.body) term.focus()
  }, [visible, focused, touchMode, writable, control, session?.cols, session?.rows])

  useLayoutEffect(() => {
    const container = containerRef.current
    if (!sessionId || !container || !connectionKey || !canAttach) return

    lastEpochRef.current = latestEpochRef.current
    const owner = Symbol(sessionId)
    ownerRef.current = owner
    let sizedRevision: number | undefined
    let disposed = false
    let terminal: Terminal | null = null
    let fitAddon: FitAddon | null = null
    let dataDisposable: { dispose: () => void } | null = null
    let unsubChunks: (() => void) | null = null
    let resizeTimer: ReturnType<typeof setTimeout> | null = null
    let frame = 0
    let lastAppliedSeq: number | undefined
    let attachToken = 0
    let attaching = false
    const buffered: { seq: number; data: Uint8Array }[] = []

    function attach(id: SessionId, initial: boolean) {
      if (disposed || !terminal) return
      const term = terminal
      const token = ++attachToken
      attaching = true
      buffered.length = 0
      const afterSeq = initial ? undefined : lastAppliedSeq
      void attachSession(id, term.cols, term.rows, owner, afterSeq).then(snapshot => {
        if (disposed || token !== attachToken || terminal !== term) return
        if (snapshot) {
          if (
            snapshot.cols > 0 &&
            snapshot.rows > 0 &&
            (term.cols !== snapshot.cols || term.rows !== snapshot.rows)
          ) {
            term.resize(snapshot.cols, snapshot.rows)
            setDims({ cols: term.cols, rows: term.rows })
          }
          if (snapshot.control?.writable) sizedRevision = snapshot.control.revision
          if (snapshot.mode === 'delta') {
            if (snapshot.deltaBase64) term.write(decodeBase64Bytes(snapshot.deltaBase64))
          } else {
            if (!initial) term.reset()
            if (snapshot.snapshotAnsi) term.write(snapshot.snapshotAnsi)
          }
          lastAppliedSeq = snapshot.seq
        }
        attaching = false
        for (const chunk of buffered) {
          if (!snapshot || chunk.seq > snapshot.seq) {
            term.write(chunk.data)
            lastAppliedSeq = Math.max(lastAppliedSeq ?? -1, chunk.seq)
          }
        }
        buffered.length = 0
      })
    }

    function mount(canvas: HTMLDivElement, id: SessionId) {
      const termOptions = {
        disableStdin: true,
        ...appearanceRef.current,
        lineHeight: 1.28,
        scrollback: 5000
      }
      const injected = createTerminalRef.current?.(termOptions)
      const term = injected?.terminal ?? new Terminal(termOptions)
      const fit = injected?.fitAddon ?? new FitAddon()
      if (!injected) term.loadAddon(fit)
      term.open(canvas)
      setInputMode(term, false)
      if (!safeFitTerminal(term, fit, canvas)) {
        term.dispose()
        return
      }
      terminal = term
      fitAddon = fit
      termRef.current = term
      setDims({ cols: term.cols, rows: term.rows })

      unsubChunks = subscribePtyChunks(id, chunk => {
        if (disposed) return
        if (!attaching) {
          term.write(chunk.data)
          lastAppliedSeq = Math.max(lastAppliedSeq ?? -1, chunk.seq)
        } else {
          buffered.push(chunk)
        }
      })
      dataDisposable = term.onData(data => {
        if (!disposed && view.current.visible && view.current.focused && view.current.writable) {
          sendInput(id, data, owner)
        }
      })
      reattachRef.current = () => attach(id, false)
      attach(id, true)
    }

    const syncSize = () => {
      if (disposed || !view.current.visible || !container.isConnected ||
          container.clientWidth <= 0 || container.clientHeight <= 0) return
      if (!terminal || !fitAddon) {
        mount(container, sessionId)
        return
      }
      const { control, writable: isWritable, cols, rows } = view.current
      if (!control) return
      if (!isWritable) {
        // Read-only mirrors keep the PTY's actual grid. Overflow scrolls locally.
        if (cols && rows && (terminal.cols !== cols || terminal.rows !== rows)) {
          terminal.resize(cols, rows)
          setDims({ cols, rows })
        }
        return
      }
      const before = { cols: terminal.cols, rows: terminal.rows }
      if (!safeFitTerminal(terminal, fitAddon, container)) return
      // Reclaiming control must re-publish our size even if the local box
      // has not moved since the other device took control.
      if (sizedRevision === control.revision && terminal.cols === before.cols && terminal.rows === before.rows) return
      sizedRevision = control.revision
      setDims({ cols: terminal.cols, rows: terminal.rows })
      void resizeTerminal(sessionId, terminal.cols, terminal.rows, owner)
    }

    const schedule = () => {
      if (frame || disposed) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        syncSize()
      })
    }
    syncRef.current = schedule
    const observer = new ResizeObserver(() => {
      if (disposed || !view.current.visible) return
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeTimer = setTimeout(schedule, 60)
    })
    observer.observe(container)
    // StrictMode's probe unmounts before the first frame.
    schedule()

    return () => {
      disposed = true
      syncRef.current = null
      reattachRef.current = null
      termRef.current = null
      ownerRef.current = null
      window.cancelAnimationFrame(frame)
      if (resizeTimer) clearTimeout(resizeTimer)
      observer.disconnect()
      unsubChunks?.()
      if (terminal) void detachSession(sessionId, owner)
      for (const resource of [dataDisposable, terminal]) {
        try {
          resource?.dispose()
        } catch (error) {
          console.error('Terminal disposal failed', sessionId, error)
        }
      }
    }
  }, [attachSession, canAttach, connectionKey, detachSession, resizeTerminal, sendInput, sessionId])

  // On same-daemon reconnect, re-attach incrementally with afterSeq while keeping
  // the live xterm instance, scrollback buffer, selection, and touch lock intact.
  useEffect(() => {
    if (reconnectEpoch === lastEpochRef.current) return
    lastEpochRef.current = reconnectEpoch
    if (!reconnectEpoch) return
    reattachRef.current?.()
  }, [reconnectEpoch])

  if (!sessionId) {
    return (
      <v-panel padding="none" className="hb-panel">
        <PanelHeader title={t('terminal.title')} />
        <div className="hb-panel__body">
          <EmptyState
            icon=">_"
            title={t('terminal.noSessionTitle')}
            description={t('terminal.noSessionDesc')}
          />
        </div>
      </v-panel>
    )
  }

  if (hostOffline) {
    return (
      <v-panel padding="none" className="hb-panel">
        <PanelHeader title={session?.title || sessionId}
          subtitle={session?.cwd} />
        <div className="hb-panel__body">
          <Banner layout="strip" variant="info">
            {t('nodes.hostOfflineReadonly')}
          </Banner>
          <EmptyState icon=">_" title={t('session.terminalOffline')} description={t('nodes.hostOfflineReadonly')} />
        </div>
      </v-panel>
    )
  }

  if (!canAttach) {
    return (
      <v-panel padding="none" className="hb-panel">
        <PanelHeader title={session?.title || sessionId}
          subtitle={session?.cwd} />
        <div className="hb-panel__body">
          <EmptyState icon=">_" title={t('session.terminalOffline')} description={t('session.terminalHistory')} />
        </div>
      </v-panel>
    )
  }

  const currentStatus = session?.status ?? 'idle'
  const indicator = statusToTone(currentStatus)
  const currentStatusLabel = statusLabel(currentStatus, t)

  const handleFitNow = () => {
    if (!visible) return
    syncRef.current?.()
    if (focused && writable) termRef.current?.focus()
  }

  const handleControl = () => {
    if (!visible) return
    if (!remote && mobileViewport && serverWritable && !control?.remoteControlled) {
      const next = !touchUnlocked
      setTouchUnlocked(next)
      if (next && focused) termRef.current?.focus()
      return
    }
    const owner = ownerRef.current
    if (!owner || !control) return
    void changeTerminalControl(sessionId, serverWritable ? 'release' : 'take', owner)
  }

  const modeBadgeLabel =
    session?.agentMode === 'structured' ? t('mode.chat') : t('mode.terminal')

  return (
    <v-panel padding="none" className="hb-panel">
      <PanelHeader title={
        <span className="hb-terminal__title-row">
          <StatusDot tone={indicator.tone} pulse={indicator.pulse} title={currentStatusLabel} />
          <span>{session?.title || sessionId}</span>
        </span>
      }
        subtitle={session?.cwd}
        actions={
        <>
          <div
            className="hb-terminal__meta hb-tabular"
            title={fgPgid ? t('terminal.fgPgidTitle', { pgid: fgPgid }) : undefined}
          >
            {dims ? (
              <span>
                {dims.cols}×{dims.rows}
              </span>
            ) : null}
          </div>
          {session?.agentKind ? (
            <Badge variant="accent">
              {session.agentKind} ({modeBadgeLabel})
            </Badge>
          ) : null}
          {writable && (
            <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={handleFitNow}>
              {t('terminal.fit')}
            </v-button>
          )}
        </>
      } />
      <div className="hb-panel__body">
        <div className="hb-terminal" style={{ backgroundColor: appearance.theme.background }}>
          {(touchMode || (control && !serverWritable)) && (
            <div className="hb-terminal__control">
              <span role="status">
                {t(writable ? 'terminal.inputHint' : control?.remoteControlled ? 'terminal.controlledRemotely' : 'terminal.viewOnly')}
              </span>
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={!control}
                onClick={handleControl}>
                {t(!touchMode ? 'terminal.reclaimControl' : writable ? 'terminal.releaseControl' : 'terminal.takeControl')}
              </v-button>
            </div>
          )}
          <div ref={containerRef} className="hb-terminal__canvas" data-readonly={!!control && !writable} />
          {touchMode && writable && (
            <div className="hb-terminal__keys" role="toolbar" aria-label={t('terminal.title')}>
              {TERMINAL_AUX_KEYS.map(([key, data]) => (
                <v-button className="hb-btn hb-btn--ghost hb-btn--sm" key={key} size="sm"
                  onPointerDown={e => e.preventDefault()}
                  onClick={() => {
                    const owner = ownerRef.current
                    if (visible && (owner || !remote)) {
                      if (owner) sendInput(sessionId, data, owner)
                    }
                  }}>
                  {key}
                </v-button>
              ))}
            </div>
          )}
        </div>
      </div>
    </v-panel>
  )
}
