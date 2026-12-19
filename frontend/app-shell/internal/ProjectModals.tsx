import type { WorkspaceInfo } from '@harbor/contracts'
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  Banner,
  Button,
  Field,
  Input,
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

type AddProjectMode = 'register' | 'worktree'

export interface AddProjectModalProps {
  host?: string
  hostField?: import('react').ReactNode
  readonly open: boolean
  readonly canBrowse: boolean
  readonly onClose: () => void
  readonly onCreated: () => void
}

export function AddProjectModal({ host,hostField,
  open,
  canBrowse,
  onClose,
  onCreated
}: AddProjectModalProps) {
  const { t } = useI18n()
  const [addProjectMode, setAddProjectMode] = useState<AddProjectMode>('register')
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
      { value: 'worktree', label: t('projectModal.newWorktree') }
    ],
    [t]
  )

  const canSubmitProject =
    addProjectMode === 'register'
      ? repoPathInput.trim().length > 0
      : repoPathInput.trim().length > 0 && wsNameInput.trim().length > 0

  const handleClose = () => {
    clearWorkspaceError()
    onClose()
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const trimmedPath = repoPathInput.trim()
    if (!trimmedPath) return

    clearWorkspaceError()
    if (addProjectMode === 'register') {
      const created = await registerWorkspace({host,
        repoPath: trimmedPath,
        name: wsNameInput.trim() || undefined,
        icon: wsIcon
      })
      if (created) {
        setWsNameInput('')
        setBaseRefInput('')
        setWsIcon(null)
        onCreated()
      }
      return
    }

    const trimmedName = wsNameInput.trim()
    if (!trimmedName) return
    const created = await createWorkspace({host,
      repoPath: trimmedPath,
      name: trimmedName,
      baseRef: baseRefInput.trim() || undefined,
      icon: wsIcon
    })
    if (created) {
      setWsNameInput('')
      setBaseRefInput('')
      setWsIcon(null)
      onCreated()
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
          <Button variant="ghost" onClick={handleClose}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" type="submit" disabled={!canSubmitProject}>
            {addProjectMode === 'register'
              ? t('projectModal.openFolder')
              : t('projectModal.createWorktree')}
          </Button>
        </>
      }
    >
      {hostField}
      <SegmentedControl
        ariaLabel={t('projectModal.modeAria')}
        fullWidth
        options={addProjectModes}
        value={addProjectMode}
        onChange={(nextMode) => {
          clearWorkspaceError()
          setAddProjectMode(nextMode)
        }}
      />

      <p className="hb-modal-mode-hint">
        {addProjectMode === 'register'
          ? t('projectModal.registerHint')
          : t('projectModal.worktreeHint')}
      </p>

      {addProjectMode === 'register' ? (
        <>
          <Field label={t('projectModal.folderPathLabel')} htmlFor="hb-ws-repo-path" required>
            <DirectoryInput host={host}
              value={repoPathInput}
              onChange={setRepoPathInput}
              placeholder={t('projectModal.folderPathPlaceholder')}
              canBrowse={canBrowse}
            />
          </Field>
          <Field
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
                  <Button
                    variant="secondary"
                    size="md"
                    className="hb-scope-icon-field-btn"
                    aria-label={t('scopeIcon.title')}
                  >
                    <ScopeIcon kind="project" icon={wsIcon} seed={wsNameInput || repoPathInput || 'project'} size={17} />
                  </Button>
                }
              />
              <Input
                id="hb-ws-name"
                value={wsNameInput}
                onChange={(e) => setWsNameInput(e.target.value)}
                placeholder={t('projectModal.displayNamePlaceholder')}
              />
            </div>
          </Field>
        </>
      ) : (
        <>
          <Field label={t('projectModal.repoPathLabel')} htmlFor="hb-ws-repo-path" required>
            <DirectoryInput host={host}
              value={repoPathInput}
              onChange={setRepoPathInput}
              placeholder={t('projectModal.repoPathPlaceholder')}
              canBrowse={canBrowse}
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
                  <Button
                    variant="secondary"
                    size="md"
                    className="hb-scope-icon-field-btn"
                    aria-label={t('scopeIcon.title')}
                  >
                    <ScopeIcon kind="project" icon={wsIcon} seed={wsNameInput || repoPathInput || 'project'} size={17} />
                  </Button>
                }
              />
              <Input
                id="hb-ws-name"
                monospace
                value={wsNameInput}
                onChange={(e) => setWsNameInput(e.target.value)}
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
            <Input
              id="hb-ws-base-ref"
              monospace
              value={baseRefInput}
              onChange={(e) => setBaseRefInput(e.target.value)}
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
          <Button variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button variant="danger" onClick={() => void onConfirm()}>
            {t('common.remove')}
          </Button>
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
