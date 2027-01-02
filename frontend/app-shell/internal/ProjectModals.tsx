import { sessionFromReply, sharedProtocolClient } from '../../protocol-client/index.js'
import { resourceHost, RPC_METHOD, isTemporaryOrigin, type SessionRecord, type WorkspaceInfo } from '@harbor/contracts'
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  Banner,
  Field,
  Modal,
  ScopeIcon,
  ScopeIconPicker,
  SegmentedControl,
  useI18n,
  type ScopeIconKey,
  type SegmentedOption
} from '../../design-system/index.js'
import { useWorkspacesStore } from '../../state-workspaces/index.js'
import { DirectoryInput } from './DirectoryInput.js'

type AddProjectMode = 'register' | 'worktree' | 'temporary'

export interface AddProjectModalProps {
  host?: string
  hostField?: import('react').ReactNode
  readonly open: boolean
  readonly canBrowse: boolean
  readonly unavailable?: boolean
  readonly onClose: () => void
  readonly onTemporary?: (session: SessionRecord) => void
  readonly onCreated: () => void
}

export function AddProjectModal({ host,hostField,
  open,
  canBrowse,
  unavailable = false,
  onClose,
  onTemporary, onCreated
}: AddProjectModalProps) {
  const { t } = useI18n()
  const [addProjectMode, setAddProjectMode] = useState<AddProjectMode>('register')
  const latest = useRef({ host, onTemporary, onCreated, unavailable })
  latest.current = { host, onTemporary, onCreated, unavailable }
  const seqRef = useRef(0)
  const mountedRef = useRef(false)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false; seqRef.current++ }
  }, [host, open])
  const [failure, setFailure] = useState('')
  const [repoPathInput, setRepoPathInput] = useState('')
  const [wsNameInput, setWsNameInput] = useState('')
  const [baseRefInput, setBaseRefInput] = useState('')
  const [wsIcon, setWsIcon] = useState<ScopeIconKey | null>(null)

  const workspaceError = useWorkspacesStore((s) => s.error)
  const clearWorkspaceError = useWorkspacesStore((s) => s.clearError)
  const registerWorkspace = useWorkspacesStore((s) => s.registerWorkspace)
  const createWorkspace = useWorkspacesStore((s) => s.createWorkspace)

  useEffect(() => {
    if (open) {
      setAddProjectMode('register')
      setWsIcon(null)
    }
  }, [open])

  const addProjectModes = useMemo<readonly SegmentedOption<AddProjectMode>[]>(
    () => [
      { value: 'register', label: t('projectModal.openFolder') },
      { value: 'worktree', label: t('projectModal.newWorktree') },
      ...(onTemporary ? [{ value: 'temporary' as const, label: t('projectModal.temporary') }] : [])
    ],
    [t, onTemporary]
  )

  const canSubmitProject = !unavailable && (
    addProjectMode !== 'worktree'
      ? repoPathInput.trim().length > 0
      : repoPathInput.trim().length > 0 && wsNameInput.trim().length > 0
  )

  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const handleClose = () => {
    if (pending.current) return
    clearWorkspaceError()
    setFailure('')
    if (addProjectMode === 'temporary') setRepoPathInput('')
    onClose()
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (pending.current || !canSubmitProject) return
    const repoPath = addProjectMode === 'temporary' ? repoPathInput : repoPathInput.trim()
    const name = wsNameInput.trim()
    pending.current = true
    setBusy(true)
    clearWorkspaceError()
    setFailure('')
    const seq = ++seqRef.current
    const connection = sharedProtocolClient.getConnectionSnapshot()
    const current = () => mountedRef.current && seq === seqRef.current && host === latest.current.host &&
      !latest.current.unavailable && connection === sharedProtocolClient.getConnectionSnapshot()
    try {
      if (addProjectMode === 'temporary') {
        const reply = await sharedProtocolClient.callHost<unknown>(host ?? '', RPC_METHOD.AGENT_CREATE, {
          temporaryDirectory: repoPath, mode: 'structured', lazy: true, useDefaultAgent: true
        })
        if (!current()) return
        if (!reply.ok) return setFailure(reply.error.message)
        const session = sessionFromReply(reply.value)
        if (!session || resourceHost(session.sessionId) !== (host ?? '') ||
            !isTemporaryOrigin(session)) {
          return setFailure(t('pageSession.createProjectChatFailed'))
        }
        setRepoPathInput('')
        latest.current.onTemporary?.(session)
        return
      }
      const created = await (addProjectMode === 'register'
        ? registerWorkspace({ host, repoPath, name: name || undefined, icon: wsIcon })
        : createWorkspace({ host, repoPath, name, baseRef: baseRefInput.trim() || undefined, icon: wsIcon }))
      if (created && current()) {
        setWsNameInput('')
        setBaseRefInput('')
        setWsIcon(null)
        latest.current.onCreated()
      }
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title={t('projectModal.title')}
      size="sm"
      onSubmit={(e) => void handleSubmit(e)}
      footer={
        <>
          <v-button className="hb-btn hb-btn--ghost hb-btn--md" disabled={busy} onClick={handleClose}>
            {t('common.cancel')}
          </v-button>
          <v-button className="hb-btn hb-btn--primary hb-btn--md" type="submit" disabled={busy || !canSubmitProject}>
            {addProjectMode === 'temporary' ? t('projectModal.once') : addProjectMode === 'register'
              ? t('projectModal.promote')
              : t('projectModal.createWorktree')}
          </v-button>
        </>
      }
    >
      {hostField}
      {unavailable && <Banner variant="info">{t('botModal.hostUnavailable')}</Banner>}
      {failure && <Banner variant="danger">{failure}</Banner>}
      <SegmentedControl
        ariaLabel={t('projectModal.modeAria')}
        fullWidth
        options={addProjectModes}
        value={addProjectMode}
        onChange={(nextMode) => {
          clearWorkspaceError()
          if (busy) return
          setFailure('')
          setAddProjectMode(nextMode)
        }}
      />

      <p className="hb-modal-mode-hint">
        {addProjectMode === 'temporary' ? t('projectModal.onceHint') : addProjectMode === 'register'
          ? t('projectModal.registerHint')
          : t('projectModal.worktreeHint')}
      </p>

      {addProjectMode !== 'worktree' ? (
        <>
          <Field label={t('projectModal.folderPathLabel')} htmlFor="hb-ws-repo-path" required>
            <DirectoryInput host={host}
              value={repoPathInput}
              onChange={setRepoPathInput}
              placeholder={t('projectModal.folderPathPlaceholder')}
              canBrowse={canBrowse && !unavailable}
            />
          </Field>
          {addProjectMode === 'register' && <Field
            label={t('projectModal.displayNameLabel')}
            htmlFor="hb-ws-name"
            hint={t('projectModal.displayNameHint')}
          >
            <div className="hb-scope-name-field">
              <ScopeIconPicker
                kind="project"
                value={wsIcon}
                seed={wsNameInput || repoPathInput || 'project'}
                onSelect={setWsIcon}
                side="bottom"
                align="start"
                tooltip={t('scopeIcon.title')}
                trigger={
                  <v-button className="hb-btn hb-btn--secondary hb-btn--md hb-scope-icon-field-btn"
                    size="md"
                    aria-label={t('scopeIcon.title')}
                  >
                    <ScopeIcon kind="project" icon={wsIcon} seed={wsNameInput || repoPathInput || 'project'} size={17} />
                  </v-button>
                }
              />
              <v-input className="hb-input"
                id="hb-ws-name"
                value={wsNameInput}
                oninput={(e) => setWsNameInput(e.detail.value)}
                placeholder={t('projectModal.displayNamePlaceholder')}
              />
            </div>
          </Field>}
        </>
      ) : (
        <>
          <Field label={t('projectModal.repoPathLabel')} htmlFor="hb-ws-repo-path" required>
            <DirectoryInput host={host}
              value={repoPathInput}
              onChange={setRepoPathInput}
              placeholder={t('projectModal.repoPathPlaceholder')}
              canBrowse={canBrowse && !unavailable}
            />
          </Field>
          <Field label={t('projectModal.branchNameLabel')} htmlFor="hb-ws-name" required>
            <div className="hb-scope-name-field">
              <ScopeIconPicker
                kind="project"
                value={wsIcon}
                seed={wsNameInput || repoPathInput || 'project'}
                onSelect={setWsIcon}
                side="bottom"
                align="start"
                tooltip={t('scopeIcon.title')}
                trigger={
                  <v-button className="hb-btn hb-btn--secondary hb-btn--md hb-scope-icon-field-btn"
                    size="md"
                    aria-label={t('scopeIcon.title')}
                  >
                    <ScopeIcon kind="project" icon={wsIcon} seed={wsNameInput || repoPathInput || 'project'} size={17} />
                  </v-button>
                }
              />
              <v-input className="hb-input hb-input--mono"
                id="hb-ws-name"
                value={wsNameInput}
                oninput={(e) => setWsNameInput(e.detail.value)}
                placeholder={t('projectModal.branchNamePlaceholder')}
                required
              />
            </div>
          </Field>
          <Field
            label={t('projectModal.baseBranchLabel')}
            htmlFor="hb-ws-base-ref"
            hint={t('projectModal.baseBranchHint')}
          >
            <v-input className="hb-input hb-input--mono"
              id="hb-ws-base-ref"
              value={baseRefInput}
              oninput={(e) => setBaseRefInput(e.detail.value)}
              placeholder={t('projectModal.baseBranchPlaceholder')}
            />
          </Field>
        </>
      )}

      {workspaceError ? <Banner variant="danger">{workspaceError}</Banner> : null}
    </Modal>
  )
}

export interface RemoveProjectModalProps {
  readonly workspace: WorkspaceInfo | null
  readonly error: string | null
  readonly onClose: () => void
  readonly onConfirm: () => Promise<void>
}

export function RemoveProjectModal({
  workspace,
  error,
  onClose,
  onConfirm
}: RemoveProjectModalProps) {
  const { t } = useI18n()

  return (
    <Modal
      open={workspace !== null}
      onClose={onClose}
      title={t('removeProjectModal.title')}
      subtitle={workspace?.name}
      surface="security"
      size="sm"
      footer={
        <>
          <v-button className="hb-btn hb-btn--ghost hb-btn--md" onClick={onClose}>
            {t('common.cancel')}
          </v-button>
          <v-button className="hb-btn hb-btn--danger hb-btn--md" onClick={() => void onConfirm()}>
            {t('common.remove')}
          </v-button>
        </>
      }
    >
      {workspace ? (
        <p className="hb-confirm-copy">
          {workspace.isMainWorktree
            ? t('removeProjectModal.mainCopy', { name: workspace.name })
            : t('removeProjectModal.worktreeCopy', {
                name: workspace.name,
                branch: workspace.branch
              })}
        </p>
      ) : null}
      {error ? <Banner variant="danger">{error}</Banner> : null}
    </Modal>
  )
}

export function RegisterSessionModal({ session, host, unavailable, onClose }: {
  session: SessionRecord
  host: string
  unavailable: boolean
  onClose: () => void
}) {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  const mountedRef = useRef(false)
  const seqRef = useRef(0)
  const latest = useRef({ session, onClose })
  latest.current = { session, onClose }
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false; seqRef.current++ }
  }, [session.sessionId])
  async function confirm() {
    if (pending.current || unavailable) return
    const seq = ++seqRef.current
    const { sessionId } = session
    pending.current = true
    setBusy(true)
    const created = await useWorkspacesStore.getState().registerWorkspace({
      host: resourceHost(sessionId), sessionId, confirmRegistration: true
    })
    if (!mountedRef.current || seq !== seqRef.current || latest.current.session.sessionId !== sessionId) return
    pending.current = false
    setBusy(false)
    if (created) latest.current.onClose()
    else setError(useWorkspacesStore.getState().error || t('pageSession.projectUnavailable'))
  }
  return <Modal open onClose={() => { if (!pending.current) onClose() }}
    title={t('projectModal.promote')} surface="security" size="sm" footer={<>
      <v-button className="hb-btn hb-btn--ghost hb-btn--md" disabled={busy} onClick={onClose}>{t('common.cancel')}</v-button>
      <v-button className="hb-btn hb-btn--primary hb-btn--md" disabled={busy || unavailable}
        onClick={() => void confirm()}>{t('projectModal.promote')}</v-button>
    </>}>
    <p className="hb-confirm-copy">{t('projectModal.promoteHint', { host })}</p>
    <p className="hb-confirm-copy">{session.cwd}</p>
    {unavailable && <Banner variant="info">{t('botModal.hostUnavailable')}</Banner>}
    {error && <Banner variant="danger">{error}</Banner>}
  </Modal>
}
