import { useCallback, useMemo, useSyncExternalStore } from 'react'

export type HarborLocale = 'zh' | 'en'

const LOCALE_STORAGE_KEY = 'harbor.locale'
const FALLBACK_LOCALE: HarborLocale = 'en'

export const EN_MESSAGES = {
  // Common
  'common.cancel': 'Cancel',
  'common.close': 'Close',
  'common.copy': 'Copy',
  'common.copied': 'Copied',
  'common.dismiss': 'Dismiss',
  'common.remove': 'Remove',
  'common.refresh': 'Refresh',
  'common.refreshing': 'Refreshing…',
  'common.save': 'Save',
  'common.saving': 'Saving…',
  'common.saved': 'Saved',
  'common.open': 'Open',

  // Theme & Locale toggles
  'theme.ariaLabel': 'Color theme',
  'theme.dark': 'Dark',
  'theme.graphite': 'Graphite',
  'theme.pearl': 'Pearl',
  'theme.darkTitle': 'Graphite dark theme',
  'theme.warm': 'Warm',
  'theme.warmTitle': 'Pearl light theme',
  'locale.ariaLabel': 'Display language',
  'locale.zh': '中文',
  'locale.zhTitle': '切换为中文',
  'locale.en': 'EN',
  'locale.enTitle': 'Switch to English',

  // SplitPane
  'splitPane.resizeHint': 'Drag to resize · Double-click to reset',

  // Topbar & Navigation
  'chat.outcomeUnknown': 'Result unconfirmed. Check the conversation and pending approvals before trying again. Nothing was resent.',
  'history.cliMissing': 'The agent is unavailable. Local history is still readable. Check again after installation.',
  'chat.openDiff': 'View changes in this project',
  'chat.diffUnavailable': 'Could not open Diff. Check that the plugin is enabled and the project is available.',
  'dev.title': 'Developer Tools',
  'dev.feed': 'Messages',
  'dev.runtime': 'Runtime',
  'dev.pause': 'Pause',
  'dev.resume': 'Resume',
  'dev.clear': 'Clear view',
  'dev.filter': 'Filter by method, ID or error code',
  'dev.failures': 'Failures',
  'dev.waiting': 'No matching messages',
  'dev.dropped': 'Dropped {count}',
  'dev.chain': 'Trace timeline',
  'dev.hint': 'Select a message to inspect its trace.',
  'dev.unavailable': 'Daemon diagnostics unavailable',
  'dev.plugins': 'Plugins',
  'dev.panels': 'Panel instances',
  'dev.visible': 'Visible',
  'dev.hidden': 'Hidden',
  'dev.subscriptions': 'Subscriptions',
  'dev.sessions': 'Sessions',
  'dev.connections': 'Connections',
  'dev.performance': 'Timed spans in this view',
  'dev.errors': 'Errors or unconfirmed',
  'dev.samples': 'Samples',
  'dev.unknown': 'Unknown',
  'dev.privacy': 'Metadata only. Missing stages are unknown. Clearing affects this view only.',
  'dev.more': 'Show more',
  'dev.back': 'Back to messages',
  'dev.request': 'Requested',
  'dev.received': 'Received',
  'dev.dispatched': 'Dispatched',
  'dev.committed': 'Committed',
  'dev.sent': 'Sent',
  'dev.applied': 'Applied',
  'dev.completed': 'Completed',
  'dev.failed': 'Failed',
  'dev.stream': 'Stream',
  'dev.discard': 'Dropped',
  'dev.cancelled': 'Cancelled',
  'nav.workspaceViews': 'Workspace views',
  'nav.preferences': 'Language and theme',
  'layout.splitRight': 'Split right',
  'layout.splitBelow': 'Split below',
  'layout.maximize': 'Maximize',
  'layout.restore': 'Restore',
  'layout.tabActions': 'Tab actions',
  'layout.closeTab': 'Close tab',
  'layout.reopenTab': 'Reopen · {label}',
  'layout.moveLeft': 'Move tab left',
  'layout.moveRight': 'Move tab right',
  'layout.merge': 'Move to adjacent group',
  'layout.resize': 'Resize groups',
  'layout.beside': 'Open to the right',
  'layout.reset': 'Reset layout',
  'layout.tools': 'Layout and plugins',
  'layout.enable': 'Enable {label}',
  'layout.disable': 'Disable {label}',
  'layout.expand': 'Show sidebar',
  'layout.collapse': 'Hide sidebar',
  'layout.noSessions': 'No matching sessions',
  'layout.syncFailed': 'Could not verify workspace resources. Reconnect to retry.',
  'workbench.close': 'Close {label}',
  'workbench.failed': 'Could not open {label}',
  'workbench.retry': 'Retry',
  'workbench.loading': 'Loading panel…',
  'nav.tasks': 'Tasks',
  'nav.recurring': 'Recurring tasks',
  'nav.agentChat': 'Agent Chat',
  'nav.terminal': 'Terminal',
  'nav.split': 'Split',
  'nav.diff': 'Diff',

  // Connection
  'conn.connected': 'Connected',
  'conn.connecting': 'Connecting',
  'conn.error': 'Error',
  'conn.disconnected': 'Disconnected',
  'conn.settings': 'Connection Settings',
  'conn.reconnect': 'Reconnect',
  'conn.local': 'Local service',
  'conn.localTitle': 'Connect this browser',
  'conn.localHint': 'This browser will be able to read and write files and run commands on this computer. Confirm once to connect automatically next time.',
  'conn.localApprove': 'Authorize this browser',
  'conn.localCheck': 'Allow access in the system dialog only if the codes match.',
  'conn.localDenied': 'Access was denied or the request expired.',
  'conn.localBusy': 'Another request is waiting for confirmation. Try again after it closes.',
  'conn.launch': 'Open this workbench with harbor start in a local terminal to authorize this browser.',
  'conn.retrying': 'Local service unavailable. Reconnecting automatically…',

  // LAN access
  'lan.title': 'LAN access',
  'lan.enable': 'Enable LAN access',
  'lan.enabled': 'LAN access is on',
  'lan.disable': 'Disable LAN access',
  'lan.host': 'Computer IP address',
  'lan.hostHint': 'Choose the address on the same trusted network as your phone.',
  'lan.noHost': 'No available LAN address',
  'lan.risk': 'Approved devices have full access to your workspaces and can run commands as you. Only approve devices you trust.',
  'lan.trust': 'Trust the certificate first',
  'lan.install': 'Send this public CA file to your phone over a trusted channel. Check the SHA-256 fingerprint before installing and trusting it. Never bypass browser warnings.',
  'lan.custom': 'Make sure your phone trusts the configured certificate. Never bypass browser warnings.',
  'lan.qr': 'Harbors HTTPS address',
  'lan.open': 'Open Harbors on your phone',
  'lan.scan': 'On the same LAN, scan the QR code or enter this address. Request access in the browser.',
  'lan.manual': 'The QR code could not load. Enter the address in your phone browser and request access.',
  'lan.stopHint': 'Disabling access disconnects all devices. Their grants remain valid until revoked or expired.',
  'lan.pending': 'Pending ({count})',
  'lan.confirm': 'Check the code on your phone. Deny any request you did not make, even if you recognize the name.',
  'lan.deny': 'Deny',
  'lan.allow': 'Allow',
  'lan.devices': 'Approved devices ({count})',
  'lan.approved': 'Approved {time}',
  'lan.expires': 'Expires {time}',
  'lan.revoke': 'Revoke access',
  'lan.pair': 'Connect this browser',
  'lan.checking': 'Checking device access…',
  'lan.insecure': 'Open the HTTPS address in a current browser that trusts the computer’s certificate. Do not bypass security warnings.',
  'lan.instructions': 'Request access, then approve it on your computer under LAN access. Only pair a trusted browser.',
  'lan.name': 'Device name',
  'lan.request': 'Request access',
  'lan.sending': 'Sending request…',
  'lan.waiting': 'Waiting for approval',
  'lan.verify': 'On your computer, open LAN access. Allow only the request with this code.',
  'lan.denied': 'The computer denied this request.',
  'lan.expired': 'This request expired. Request access again.',
  'lan.stopped': 'The computer stopped LAN access. After it is enabled again, open the new address on the computer.',
  'lan.ended': 'This browser no longer has access. Request access again to reconnect.',
  'lan.unavailable': 'Could not verify access. Check your network and LAN access on the computer. Retrying…',
  'lan.reconnecting': 'Reconnecting to the computer…',

  // Sidebar
  'sidebar.bots': 'Bots',
  'sidebar.addBot': 'Add bot',
  'sidebar.noBotsTitle': 'No bots yet',
  'sidebar.noBotsDesc': 'Create a Bot with long-term memory to orchestrate project sessions.',
  'sidebar.removeBotAria': 'Remove bot {name}',
  'sidebar.removeBotTitle': 'Remove {name}',
  'sidebar.botManagedCount': '{agentKind} · {count} Workers',
  'sidebar.botSubtitleIdle': '{agentKind} · Long-term memory',
  'sidebar.createdByBotBadge': 'Bot',
  'sidebar.createdByBotTooltip': 'Started by Bot: {name}',
  'sidebar.projects': 'Projects',
  'sidebar.projectNewSession': 'New session in {name}',
  'sidebar.projectExpand': 'Show sessions in {name}',
  'sidebar.projectCollapse': 'Hide sessions in {name}',
  'sidebar.addProject': 'Add project',
  'sidebar.noProjectsTitle': 'No projects yet',
  'sidebar.noProjectsDesc': 'Open a folder or create a Git branch worktree.',
  'sidebar.mainBadge': 'main',
  'sidebar.removeProjectAria': 'Remove project {name}',
  'sidebar.removeProjectTitle': 'Remove {name}',
  'sidebar.sessions': 'Sessions',
  'sidebar.addTerm': '+ Term',
  'sidebar.addAgent': '+ Agent',
  'sidebar.exitedCount': '{count} exited',
  'sidebar.archiveExited': 'Archive exited',
  'sidebar.noProjectSelectedTitle': 'No project selected',
  'sidebar.noSessionsDesc': 'Launch an agent or open a terminal in this workspace.',
  'sidebar.noProjectSelectedDesc': 'Open a project to start sessions.',
  'session.agent': 'Agents',
  'session.terminal': 'Terminals',
  'session.archived': 'Archived',
  'session.archivedBots': 'Archived Bot sessions',
  'session.details': 'Session details',
  'session.detectedCli': 'Detected CLI · {name}',
  'session.adapter': 'Agent · {name}',
  'session.externalId': 'External session · {id}',
  'session.manage': 'Manage session {title}',
  'session.title': 'Session name',
  'session.rename': 'Rename',
  'session.archive': 'Archive',
  'session.archiveHint': 'Archiving closes this session’s panels and keeps its history.',
  'session.hibernateHint': 'Archiving will hibernate this agent first, close its panels and keep its history.',
  'session.archiveFailed': '{count} sessions could not be archived. Check their current status and try again.',
  'session.stopFirst': 'End the process before archiving. Closing a tab keeps it running.',
  'session.busy': 'Finish the current task, input or approval before archiving.',
  'session.legacy': 'This server does not advertise session actions. Update the daemon to manage sessions.',
  'session.unavailable': 'Archiving is currently unavailable.',
  'session.stop': 'End process',
  'session.confirmStop': 'Confirm end process',
  'session.stopWarning': 'End the process for “{title}”? Any unsaved work in the process may be lost. Session history will be kept.',
  'session.restore': 'Restore',
  'session.restoreHint': 'Restoring returns the session to the list. Processes and commands remain stopped.',
  'session.delete': 'Delete permanently',
  'session.confirmDelete': 'Confirm permanent deletion',
  'session.deleteWarning': 'Permanently delete “{title}” and its Harbors history? This cannot be undone. Project files and external CLI history will stay intact.',
  'session.conflict': 'The session is busy or its status changed. Check the available actions and try again.',
  'session.botOwner': 'This main session is managed by its Bot. Removing the Bot will archive it. End the process first if it cannot hibernate.',
  'session.botHistory': 'This Bot has been removed. Its main session is available for review only.',
  'session.history': 'Session history',
  'session.noHistory': 'No conversation history recorded.',
  'session.terminalOffline': 'Terminal process is offline',
  'session.terminalHistory': 'Shell output is not stored. A stopped shell cannot be resumed.',
  'session.runtime.starting': 'Starting',
  'session.runtime.online': 'Online',
  'session.runtime.dormant': 'Hibernated',
  'session.runtime.stopped': 'Stopped',
  'session.runtime.exited': 'Exited',
  'session.runtime.failed': 'Failed',
  'session.activity.idle': 'Idle',
  'session.activity.running': 'Running',
  'session.activity.waiting_approval': 'Awaiting approval',
  'session.activity.waiting_input': 'Awaiting input',

  // Welcome
  'welcome.title': 'Welcome to Harbors',
  'welcome.desc':
    'Open a local project folder to run AI coding agents, interactive terminals, and live Git diffs side by side.',
  'welcome.openProject': 'Open a Project',
  'welcome.createBot': 'Create a Bot',

  // Bots & Long-Term Memory
  'history.loading': 'Loading history…',
  'history.earlier': 'Load earlier messages',
  'history.incomplete': 'Some events are missing, damaged or too large. Available history is shown.',
  'history.partial': 'The first turn continues on the previous page.',
  'history.replayGap': 'Output was lost during restart. Check the result before continuing.',
  'history.failed': 'Could not load history.',
  'history.approvals': 'Saved approvals ({count})',
  'history.allowed': 'Allowed',
  'history.denied': 'Denied',
  'history.pending': 'No recorded decision',
  'history.readonly': 'Local history only. This session cannot be resumed.',
  'history.pendingCount': 'Waiting for approval ({count})',
  'history.empty': 'No local messages yet.',
  'settings.title': 'Settings',
  'plugins.title': 'Plugin versions',
  'prefs.botRun': 'Bot defaults',
  'prefs.global': 'Agent defaults',
  'prefs.project': 'Project defaults',
  'memory.project': 'Project memory',
  'memory.bot': 'Bot notes',
  'memory.file': 'Markdown file',
  'memory.add': 'New topic',
  'memory.remove': 'Delete topic',
  'memory.confirm': 'Confirm deletion',
  'memory.enabled': 'Automatic learning on',
  'memory.disabled': 'Automatic learning off',
  'memory.associate': 'Use existing memory',
  'memory.manual': 'Manual',
  'memory.verified': 'Verified',
  'memory.stale': 'Configuration changed. Verify before reuse.',
  'memory.saved': 'Saved',
  'memory.hint': 'Use a short topic name. Avoid credentials and one-time permissions.',
  'prefs.worker': 'Project Workers',
  'prefs.runtime': 'Run defaults',
  'prefs.device': 'This browser',
  'prefs.service': 'System',
  'prefs.search': 'Search settings',
  'prefs.none': 'No matches',
  'prefs.noTarget': 'Create a project or Bot first.',
  'prefs.inherit': 'Inherit',
  'prefs.factory': 'Built-in default',
  'prefs.identity': 'Bot creation choice',
  'prefs.source': 'Source',
  'prefs.agent': 'Default Agent',
  'prefs.model': 'Default model',
  'prefs.effort': 'Reasoning effort',
  'prefs.hint': 'Applies to new conversations only. Open sessions keep their choices.',
  'prefs.workerHint': 'Overrides the target project when this Bot starts a Worker.',
  'prefs.conflict': 'Changed elsewhere. Reload before saving.',
  'prefs.restore': 'Restore defaults',
  'prefs.back': 'All settings',
  'prefs.offline': 'Connect to the service to edit these settings.',
  'prefs.auto': 'Agent default',
  'prefs.fromProject': 'Target project',
  'prefs.never': 'No models available. Check the selected agent’s local model catalog.',
  'prefs.retry': 'Reload',
  'prefs.resetHint': 'Apply current defaults to this session only',
  'prefs.session': 'Current session',

  'settings.scope': 'Changes apply immediately in this browser.',
  'settings.appearance': 'Appearance',
  'settings.font': 'Font',
  'settings.size': 'Font size',
  'settings.palette': 'Color scheme',
  'settings.auto': 'Follow theme',
  'settings.resetTerminal': 'Use defaults',
  'settings.defaultFont': 'Default monospace',
  'settings.preview': 'Terminal preview',
  'settings.fontHint': 'Uses fonts installed on this device. Missing fonts fall back to monospace.',
  'bot.settings': 'Bot settings',
  'bot.settingsTitle': 'Bot settings · {name}',
  'bot.profile': 'Profile',
  'bot.persona': 'Persona',
  'bot.purpose': 'Description',
  'bot.profileHint': 'This description is for the workbench. Edit Persona to change the instructions in SOUL.md.',
  'bot.agentHint': 'The provider is tied to the main session. Create a new Bot to use a different provider.',
  'bot.keepEditing': 'Keep editing',
  'bot.discard': 'Discard changes',
  'bot.confirmDiscard': 'Close without saving your changes?',
  'bot.profileConflict': 'The profile changed on another client. Load the latest profile before editing it.',
  'bot.useLatest': 'Load profile',
  'bot.memoryButton': 'Memory',
  'bot.memoryButtonTitle': 'Inspect and edit SOUL.md & MEMORY.md',
  'bot.mainChat': 'Main chat',
  'bot.newChat': 'New conversation',
  'bot.chats': 'Chats',
  'bot.startWorker': 'Start Worker',
  'bot.unknownOrigin': 'Unknown source',
  'bot.archiveOthers': 'Archive the other conversations before removing this Bot. Project Workers will be retained.',
  'bot.managedButton': 'Worker ({count})',
  'bot.managedTitle': 'Managed Project Sessions',
  'bot.managedEmpty':
    'No Workers in this conversation yet. Workers are started automatically by the Bot.',
  'bot.emptyDesc':
    'This Bot keeps durable memory in MEMORY.md and can start, message, and hibernate sessions in your projects.',
  'bot.starter1':
    'Remember in MEMORY.md that we prefer concise TypeScript and strict module boundaries',
  'bot.starter2':
    'List all registered projects and summarize what active or hibernated sessions exist',
  'bot.starter3':
    'Open a session in a project to inspect its architecture, summarize findings, and hibernate it',
  'botModal.title': 'Create Bot',
  'botModal.creating': 'Creating…',
  'botModal.hint':
    'Each Bot gets an isolated home directory (~/.harbor/bots/) with SOUL.md, MEMORY.md, and automatic project session orchestration.',
  'botModal.nameLabel': 'Bot Name',
  'botModal.namePlaceholder': 'e.g. Repo Steward or Release Bot',
  'botModal.purposeLabel': 'Responsibilities & Persona',
  'botModal.purposeHint': 'Written to SOUL.md — defines what this Bot focuses on',
  'botModal.purposePlaceholder':
    'Maintain architecture conventions in memory and delegate coding or test tasks to project sessions.',
  'botModal.agentLabel': 'Underlying Agent CLI',
  'removeBotModal.title': 'Remove Bot',
  'removeBotModal.copy':
    'Remove Bot "{name}" and archive its home directory? The main session will be archived. Project sessions will remain intact.',
  'botMemoryModal.title': 'Long-Term Memory · {name}',
  'botMemoryModal.tabAria': 'Bot memory files',
  'botMemoryModal.tabMemory': 'MEMORY.md (Memory)',
  'botMemoryModal.tabSoul': 'SOUL.md (Persona)',
  'botMemoryModal.memoryHint':
    'The Bot reads and updates MEMORY.md automatically during chat. You can also edit it directly here.',
  'botMemoryModal.soulHint':
    'Defines this Bot’s identity, responsibilities, and session cleanup rules.',
  'botMemoryModal.notesBadge': '{count} topic notes in memory/',
  'botMemoryModal.loading': 'Loading memory files…',
  'projectEmpty.noSessionTitle': 'Select or start a session',
  'projectEmpty.noSessionDesc':
    'Each session is either an interactive Agent chat or a Terminal in "{name}".',

  // Relative time
  'time.now': 'now',
  'time.minutes': '{count}m',
  'time.hours': '{count}h',
  'time.days': '{count}d',

  // Modes & Session subtitles
  'mode.chat': 'Chat',
  'mode.terminal': 'Terminal',
  'mode.classicTerminal': 'Classic Terminal',
  'mode.interactiveChat': 'Interactive Chat (Recommended)',
  'session.subtitleAgentExited': '{agentKind} · Exited',
  'session.subtitleAgentDormant': '{agentKind} · Hibernated',
  'session.subtitleTerminalExited': 'Terminal · Exited',
  'session.subtitleAgentMode': '{agentKind} · {mode}',
  'session.subtitleTerminal': 'Terminal',

  // Agent Status
  'status.idle': 'Idle',
  'status.dormant': 'Hibernated',
  'status.running': 'Running',
  'status.waitingApproval': 'Waiting Approval',
  'status.waitingInput': 'Waiting Input',
  'status.error': 'Error',
  'status.exited': 'Exited',

  // Add Project Modal
  'projectModal.title': 'Add Project',
  'projectModal.modeAria': 'Add project mode',
  'projectModal.openFolder': 'Open Folder',
  'projectModal.newWorktree': 'New Branch Worktree',
  'projectModal.createWorktree': 'Create Worktree',
  'projectModal.registerHint': 'Open any existing local project directory immediately.',
  'projectModal.worktreeHint':
    'Create an isolated Git branch copy so parallel agents never conflict.',
  'projectModal.folderPathLabel': 'Folder Path',
  'projectModal.browse': 'Browse',
  'projectModal.home': 'Home',
  'projectModal.up': 'Up',
  'projectModal.choose': 'Use this folder',
  'projectModal.emptyFolder': 'No visible subfolders',
  'projectModal.folderError': 'Cannot read folder. Check the path and permissions.',
  'projectModal.moreFolders': 'More',
  'projectModal.prevFolders': 'Back',
  'projectModal.loadingFolders': 'Loading…',
  'projectModal.folderPathPlaceholder': '/path/to/my-project',
  'projectModal.displayNameLabel': 'Display Name',
  'projectModal.displayNameHint': 'Optional friendly label (defaults to folder name)',
  'projectModal.displayNamePlaceholder': 'my-project',
  'projectModal.repoPathLabel': 'Repository Path',
  'projectModal.repoPathPlaceholder': '/path/to/git/repo',
  'projectModal.branchNameLabel': 'Workspace / Branch Name',
  'projectModal.branchNamePlaceholder': 'feat-agent-ui',
  'projectModal.baseBranchLabel': 'Base Branch',
  'projectModal.baseBranchHint': 'Optional branch or commit ref',
  'projectModal.baseBranchPlaceholder': 'main',

  // Remove Project Confirmation Modal
  'removeProjectModal.title': 'Remove Project',
  'removeProjectModal.mainCopy':
    'Remove "{name}" from Harbors? Sessions will close. Files will stay on disk.',
  'removeProjectModal.worktreeCopy':
    'Remove worktree "{name}" ({branch}) from Harbors? Sessions will close. Files and the Git worktree will be kept.',

  // Launch Agent Modal
  'agentModal.title': 'Launch Agent',
  'agentModal.launching': 'Launching…',
  'agentModal.subtitle': 'Project: {name}',
  'agentModal.modeAria': 'Launch or import agent session',
  'agentModal.tabNew': 'New Session',
  'agentModal.tabImport': 'Import Existing',
  'agentModal.importLoadingTitle': 'Scanning local CLI sessions…',
  'agentModal.importLoadingDesc':
    'Checking Antigravity and Codex conversation history for this project.',
  'agentModal.importEmptyTitle': 'No external sessions found',
  'agentModal.importEmptyDesc':
    'Conversations started in external CLI tools for this workspace directory will appear here.',
  'agentModal.importRefresh': 'Rescan',
  'agentModal.importButton': 'Import & Resume',
  'agentModal.importing': 'Importing…',
  'agentModal.agentLabel': 'Agent',
  'agentModal.discoveringTitle': 'Discovering available agents…',
  'agentModal.discoveringDesc': 'Checking installed CLIs and adapter plugins from the daemon.',
  'agentModal.noAgentsTitle': 'No agents found',
  'agentModal.noAgentsDesc': 'Ensure the Harbor daemon is running and reload the catalog.',
  'agentModal.retryDiscovery': 'Retry Discovery',
  'agentModal.pickerAria': 'Select agent adapter',
  'agentModal.pluginBadge': 'plugin',
  'agentModal.installedBadge': 'Installed',
  'agentModal.notInstalledBadge': 'Not installed',
  'agentModal.notInstalledTitle': '{name} is not installed yet',
  'agentModal.copyInstallCmdAria': 'Copy install command for {name}',
  'agentModal.copyBinaryAria': 'Copy binary name for {name}',
  'agentModal.installCmdNote':
    'Run this command to install, or set a custom binary in Advanced Options below.',
  'agentModal.installFallbackPrefix': 'Install ',
  'agentModal.installFallbackSuffix': ' or set a custom command in Advanced Options below.',
  'agentModal.firstMessageLabel': 'First Message',
  'agentModal.firstMessageHint': 'Optional — leave blank to open an empty chat',
  'agentModal.firstMessagePlaceholder': 'Inspect the repo and summarize architecture',
  'agentModal.advancedOptions': 'Advanced Options',
  'agentModal.customBadge': 'Custom',
  'agentModal.interactionModeLabel': 'Interaction Mode',
  'agentModal.ptyOnlyHint': '{name} runs in Classic Terminal mode only.',
  'agentModal.commandOverrideLabel': 'Command Override',
  'agentModal.commandOverrideDefaultHint': 'Default command: {cmd}',
  'agentModal.commandOverrideFallbackHint': 'Specify a custom executable path or wrapper script',
  'agentModal.commandOverridePlaceholder': 'e.g. /usr/local/bin/codex or node script.mjs',

  // Agent Chat Pane
  'chat.title': 'Agent Chat',
  'chat.noSessionTitle': 'No agent session selected',
  'chat.noSessionDesc': 'Start an AI agent or pick an active session in the sidebar.',
  'chat.startAgent': 'Start Agent',
  'chat.startNewAgent': 'Start New Agent',
  'chat.terminalSessionTitle': 'This is a terminal session',
  'chat.terminalSessionDesc':
    'Switch to Terminal view to interact with the shell, or start an AI agent for chat and tool approvals.',
  'chat.openTerminal': 'Open Terminal',
  'chat.terminalButton': 'Terminal',
  'chat.pendingApprovalsCount': '{count} approval',
  'chat.classicTerminalBanner':
    'This session is running in Classic Terminal mode. Open Terminal to interact directly.',
  'chat.readyInWorkspace': 'Ready in {workspace}',
  'chat.readyForPrompt': 'Ready for your prompt',
  'chat.runningInClassicTerminal': 'Running in Classic Terminal',
  'chat.structuredEmptyDesc':
    'Send a prompt below to stream reasoning, tool runs, and inline approvals.',
  'chat.classicTerminalEmptyDesc':
    'Switch to Terminal view to interact directly with this agent session.',
  'chat.startersAria': 'Starter prompts',
  'chat.starter1': 'Inspect the repository structure and summarize key modules',
  'chat.starter2': 'Run the test suite and diagnose any failures',
  'chat.starter3': 'Review current uncommitted changes and suggest improvements',
  'chat.jumpToLatestAria': 'Jump to latest message',
  'chat.jumpToLatestTitle': 'Jump to latest',
  'chat.sessionEndedBanner': 'This session has ended and can no longer receive messages.',
  'chat.placeholderExited': 'Session ended — start a new agent to continue',
  'chat.placeholderDormant': 'Continue chatting… session will resume automatically on send',
  'chat.placeholderRunning': 'Agent is working… click Stop to interrupt',
  'chat.prompt': 'Ask the agent…',
  'chat.resumePrompt': 'Ask to resume…',
  'chat.placeholderReady': 'Ask the agent… (Enter to send, Shift+Enter for newline)',
  'chat.send': 'Send',
  'chat.attach': 'Choose files',
  'chat.attachHint': 'Choose, paste or drop files',
  'chat.uploading': 'Uploading…',
  'chat.uploadFailed': 'Upload failed',
  'chat.uploadInvalid': 'Check file name and format',
  'chat.uploadAuth': 'Reconnect and retry',
  'chat.uploadSession': 'Session unavailable',
  'chat.uploadLarge': 'File too large',
  'chat.uploadBusy': 'Retry later',
  'chat.uploadServer': 'Server error. Retry later',
  'chat.attachmentPath': 'Agent needs file access',
  'chat.retryUpload': 'Retry upload',
  'chat.attachmentCount': 'Up to {count} attachments per message',
  'chat.attachmentSize': 'Maximum size per item is {size} MiB',
  'chat.attachmentTotal': 'Attachments cannot exceed {size} MiB in total',
  'chat.attachmentType': 'Unsupported or empty file',
  'chat.noImages': 'This session does not support images',
  'chat.noFiles': 'This session does not support files',
  'chat.previewImage': 'Enlarge image',
  'chat.downloadFile': 'Download file',
  'chat.attachmentUnavailable': 'Attachment unavailable',
  'chat.loadingImage': 'Loading image…',
  'chat.stop': 'Interrupt',
  'chat.hibernate': 'Hibernate',
  'chat.hibernateTitle':
    'Free background process memory (conversation stays resumable on next message)',
  'chat.copyResponseAria': 'Copy response',
  'chat.copyCodeAria': 'Copy code',
  'chat.reviewDiff': 'Review Diff',
  'chat.worker.completed': 'Worker finished · {title}',
  'chat.worker.failed': 'Worker failed · {title}',
  'chat.worker.waiting_input': 'Worker needs input · {title}',
  'chat.interrupted': 'Interrupted',
  'chat.interruptedByRestart': 'Interrupted by restart',
  'chat.continue': 'Continue',
  'chat.continuePrompt': 'Please continue from where you were interrupted.',
  'chat.failed': 'Failed',
  'chat.usage': '{inTokens} in · {outTokens} out',
  'chat.usageCache': ' · {cacheTokens} cache',
  'chat.thinking': 'Thinking…',
  'chat.approvalsAria': 'Pending tool approvals',
  'chat.deny': 'Deny',
  'chat.allow': 'Allow',
  'chat.configToolbarAria': 'Session configuration',
  'chat.configCategoryModel': 'Model',
  'chat.configCategoryThought': 'Thinking / Speed',
  'chat.configCategoryMode': 'Safety & Permissions',
  'chat.configThoughtLow': 'Fast (Low)',
  'chat.configThoughtMedium': 'Balanced (Medium)',
  'chat.configThoughtHigh': 'Deep (High)',
  'chat.cliDefault': 'CLI default',
  'chat.configThoughtXhigh': 'Extra high',
  'chat.configModeDefault': 'Ask first',
  'chat.configModeDefaultDesc': 'Ask before edits and shell commands',
  'chat.configModeAcceptEdits': 'Accept edits',
  'chat.configModeAcceptEditsDesc': 'Approve workspace file edits automatically',
  'chat.configModeAuto': 'Auto (Safe)',
  'chat.configModeAutoDesc': 'Approve edits and safe commands; ask before risky actions',
  'chat.configModePlan': 'Plan only',
  'chat.configModePlanDesc': 'Plan carefully before executing changes',
  'chat.imagePreviewLoading': 'Loading image preview…',
  'chat.imagePreviewError': 'Unable to load image preview ({path})',
  'chat.imageZoomAria': 'Preview {name} full size',
  'chat.imageOpenOriginal': 'Open',
  'chat.imageLightboxTitle': 'Image Preview',

  // Reasoning Disclosure
  'reasoning.thought': 'Thought',
  'reasoning.thoughtSeconds': 'Thought for {seconds}s',
  'reasoning.thoughtMinutesSeconds': 'Thought for {mins}m {secs}s',
  'reasoning.thoughtMinutes': 'Thought for {mins}m',

  // Tool Activity Run
  'tool.verbRan': 'Ran',
  'tool.verbRead': 'Read',
  'tool.verbWrote': 'Wrote',
  'tool.verbEdited': 'Edited',
  'tool.verbSearched': 'Searched',
  'tool.verbUsed': 'Used',
  'tool.countReadSingular': '{count} read',
  'tool.countReadPlural': '{count} reads',
  'tool.countSearchSingular': '{count} search',
  'tool.countSearchPlural': '{count} searches',
  'tool.countEditSingular': '{count} edit',
  'tool.countEditPlural': '{count} edits',
  'tool.countCommandSingular': '{count} command',
  'tool.countCommandPlural': '{count} commands',
  'tool.countGenericSingular': '{count} tool',
  'tool.countGenericPlural': '{count} tools',
  'tool.statusRunning': 'Running',
  'tool.statusFailed': 'Failed',
  'tool.statusCompleted': 'Completed',
  'tool.runningEllipsis': 'Running…',
  'tool.inputCommand': 'Command',
  'tool.inputLabel': 'Input',
  'tool.outputLabel': 'Output',
  'tool.stepsCount': '{count} steps',

  // Terminal Pane
  'terminal.takeControl': 'Take control',
  'terminal.releaseControl': 'Release control',
  'terminal.reclaimControl': 'Reclaim control',
  'terminal.viewOnly': 'View only',
  'terminal.controlledRemotely': 'Remote control active',
  'terminal.inputHint': 'Tap terminal to type',
  'terminal.title': 'Terminal',
  'terminal.noSessionTitle': 'No terminal session selected',
  'terminal.noSessionDesc': 'Create a terminal or select a session from the sidebar.',
  'terminal.fgPgidTitle': 'Foreground process group: {pgid}',
  'terminal.switchToAgent': 'Agent Chat',
  'terminal.fit': 'Fit',

  // Diff Viewer Pane
  'diff.title': 'Git Diff',
  'diff.errorTitle': 'Could not load changes',
  'diff.titleWithName': 'Diff · {name}',
  'diff.noWorkspaceTitle': 'No workspace selected',
  'diff.noWorkspaceDesc':
    'Select a Git worktree in the sidebar to inspect its working tree diff.',
  'diff.filesCountSingular': '{count} file',
  'diff.filesCountPlural': '{count} files',
  'diff.loadingTitle': 'Loading git diff…',
  'diff.cleanTitle': 'Working tree is clean',
  'diff.cleanDesc': 'Refresh to see changes after editing files.',
  'diff.noPatchTitle': 'No unified patch available',
  'diff.noPatchDesc': 'No unified patch available for this file ({status}).',
  'diff.noFileTitle': 'No file selected',
  'diff.noFileDesc': 'Select a changed file to inspect its unified diff.',
  'diff.statusAdded': 'added',
  'diff.statusDeleted': 'deleted',
  'diff.statusRenamed': 'renamed',
  'diff.statusUntracked': 'untracked',
  'diff.statusModified': 'modified'
} as const

export type I18nKey = keyof typeof EN_MESSAGES

export const ZH_MESSAGES: Readonly<Record<I18nKey, string>> = {
  // Common
  'common.cancel': '取消',
  'common.close': '关闭',
  'common.copy': '复制',
  'common.copied': '已复制',
  'common.dismiss': '关闭',
  'common.remove': '移除',
  'common.refresh': '刷新',
  'common.refreshing': '刷新中…',
  'common.save': '保存',
  'common.saving': '保存中…',
  'common.saved': '已保存',
  'common.open': '查看',

  // Theme & Locale toggles
  'theme.ariaLabel': '界面主题',
  'theme.dark': '暗色',
  'theme.graphite': '石墨',
  'theme.pearl': '珍珠白',
  'theme.darkTitle': '石墨深色主题',
  'theme.warm': '暖色',
  'theme.warmTitle': '珍珠白浅色主题',
  'locale.ariaLabel': '界面语言',
  'locale.zh': '中文',
  'locale.zhTitle': '切换为中文',
  'locale.en': 'EN',
  'locale.enTitle': 'Switch to English',

  // SplitPane
  'splitPane.resizeHint': '拖动调整宽度 · 双击重置',

  // Topbar & Navigation
  'chat.outcomeUnknown': '操作结果待确认。请先核对会话记录和待审批项，系统没有自动重发。',
  'history.cliMissing': '当前 Agent 不可用，仍可查阅本地历史。安装后可重新检测。',
  'chat.openDiff': '查看本项目变更',
  'chat.diffUnavailable': '无法打开代码变更，请确认插件已启用且项目仍可用。',
  'dev.title': '开发者工具',
  'dev.feed': '消息',
  'dev.runtime': '运行时',
  'dev.pause': '暂停',
  'dev.resume': '继续',
  'dev.clear': '清空视图',
  'dev.filter': '按方法、标识或错误码筛选',
  'dev.failures': '仅异常',
  'dev.waiting': '暂无匹配的消息',
  'dev.dropped': '已丢弃 {count}',
  'dev.chain': '调用链时间线',
  'dev.hint': '选择一条消息查看调用链。',
  'dev.unavailable': '后台诊断暂不可用',
  'dev.plugins': '插件',
  'dev.panels': '面板实例',
  'dev.visible': '可见',
  'dev.hidden': '隐藏',
  'dev.subscriptions': '订阅',
  'dev.sessions': '会话',
  'dev.connections': '连接',
  'dev.performance': '当前视图耗时采样',
  'dev.errors': '异常或待确认',
  'dev.samples': '样本',
  'dev.unknown': '未知',
  'dev.privacy': '仅显示元数据。没有观测到的阶段保持未知。清空仅影响此视图。',
  'dev.more': '显示更多',
  'dev.back': '返回消息',
  'dev.request': '请求',
  'dev.received': '收到',
  'dev.dispatched': '分发',
  'dev.committed': '已提交',
  'dev.sent': '已发出',
  'dev.applied': '已应用',
  'dev.completed': '完成',
  'dev.failed': '失败',
  'dev.stream': '流',
  'dev.discard': '丢弃',
  'dev.cancelled': '已取消',
  'nav.workspaceViews': '工作区视图',
  'nav.preferences': '语言与主题',
  'layout.splitRight': '向右拆分',
  'layout.splitBelow': '向下拆分',
  'layout.maximize': '最大化',
  'layout.restore': '还原',
  'layout.tabActions': '标签操作',
  'layout.closeTab': '关闭标签',
  'layout.reopenTab': '重新打开 · {label}',
  'layout.moveLeft': '标签左移',
  'layout.moveRight': '标签右移',
  'layout.merge': '移入相邻组',
  'layout.resize': '调整分组大小',
  'layout.beside': '在右侧打开',
  'layout.reset': '重置布局',
  'layout.tools': '布局与插件',
  'layout.enable': '启用{label}',
  'layout.disable': '停用{label}',
  'layout.expand': '展开侧栏',
  'layout.collapse': '折叠侧栏',
  'layout.noSessions': '暂无对应会话',
  'layout.syncFailed': '无法核对工作区资源，请重新连接后重试。',
  'workbench.close': '关闭{label}',
  'workbench.failed': '无法打开{label}',
  'workbench.retry': '重试',
  'workbench.loading': '正在加载面板…',
  'nav.tasks': '任务中心',
  'nav.recurring': '循环任务',
  'nav.agentChat': 'Agent 对话',
  'nav.terminal': '终端',
  'nav.split': '分屏',
  'nav.diff': '代码变更',

  // Connection
  'conn.connected': '已连接',
  'conn.connecting': '连接中',
  'conn.error': '连接异常',
  'conn.disconnected': '未连接',
  'conn.settings': '连接设置',
  'conn.reconnect': '重新连接',
  'conn.local': '本机服务',
  'conn.localTitle': '连接本机工作台',
  'conn.localHint': '允许后，此浏览器可以读写本机文件、执行命令。首次确认后，今后将自动连接。',
  'conn.localApprove': '授权此浏览器',
  'conn.localCheck': '请核对系统弹窗中的数字。仅在两处一致时点击「允许」。',
  'conn.localDenied': '已拒绝或确认超时，未授权此浏览器。',
  'conn.localBusy': '另一个请求正在等待确认，请在处理后重试。',
  'conn.launch': '此浏览器尚未授权或授权已失效。请在本机终端运行 harbor start 重新打开工作台。',
  'conn.retrying': '暂时无法连接本机服务，正在自动重连…',

  // LAN access
  'lan.title': '局域网访问',
  'lan.enable': '开启局域网访问',
  'lan.enabled': '局域网访问已开启',
  'lan.disable': '关闭局域网访问',
  'lan.host': '电脑 IP 地址',
  'lan.hostHint': '请选择与手机处于同一可信局域网的地址。',
  'lan.noHost': '没有可用的局域网地址',
  'lan.risk': '获准设备可完全访问工作区，并以你的身份执行终端命令。只允许你信任的设备访问。',
  'lan.trust': '首次使用请先信任证书',
  'lan.install': '通过可信渠道把此 CA 公钥证书文件传到手机。核对下方 SHA-256 指纹后，再安装并信任证书。请勿绕过浏览器的安全警告。',
  'lan.custom': '请确认手机信任已配置的证书。请勿绕过浏览器的安全警告。',
  'lan.qr': 'Harbors 的 HTTPS 地址',
  'lan.open': '在手机上打开 Harbors',
  'lan.scan': '连接同一局域网后，用手机相机扫码或手动输入此地址，在浏览器中申请访问。',
  'lan.manual': '二维码加载失败。请在手机浏览器中手动输入上方地址并申请访问。',
  'lan.stopHint': '关闭后会断开所有远程连接。已授权设备在撤销或到期前保留访问权限。',
  'lan.pending': '待确认（{count}）',
  'lan.confirm': '请核对手机上显示的验证码。即使名称熟悉，也要拒绝非本人发起的申请。',
  'lan.deny': '拒绝',
  'lan.allow': '允许',
  'lan.devices': '已授权设备（{count}）',
  'lan.approved': '授权于 {time}',
  'lan.expires': '到期时间 {time}',
  'lan.revoke': '撤销授权',
  'lan.pair': '连接此浏览器',
  'lan.checking': '正在检查设备授权…',
  'lan.insecure': '请在支持安全连接的新版浏览器中打开 HTTPS 地址，确认手机已信任电脑证书。请勿绕过安全警告。',
  'lan.instructions': '发起申请后，在电脑的「局域网访问」中确认。仅在你信任的浏览器中申请。',
  'lan.name': '设备名称',
  'lan.request': '申请访问',
  'lan.sending': '正在申请…',
  'lan.waiting': '等待电脑确认',
  'lan.verify': '在电脑上打开「局域网访问」，只允许验证码相同的申请。',
  'lan.denied': '电脑已拒绝本次申请。',
  'lan.expired': '本次申请已过期，请重新申请。',
  'lan.stopped': '电脑已关闭局域网访问。重新开启后，请用手机打开电脑上显示的新地址。',
  'lan.ended': '此浏览器的授权已失效。如需重新连接，请再次申请。',
  'lan.unavailable': '暂时无法验证授权，正在重试。请检查网络和电脑的局域网访问设置。',
  'lan.reconnecting': '正在重新连接电脑…',

  // Sidebar
  'sidebar.bots': 'Bots',
  'sidebar.addBot': '添加 Bot',
  'sidebar.noBotsTitle': '暂无 Bot',
  'sidebar.noBotsDesc': '创建拥有长期记忆的 Bot，跨项目开关和调度会话。',
  'sidebar.removeBotAria': '移除 Bot {name}',
  'sidebar.removeBotTitle': '移除 {name}',
  'sidebar.botManagedCount': '{agentKind} · {count} 个 Worker',
  'sidebar.botSubtitleIdle': '{agentKind} · 长期记忆',
  'sidebar.createdByBotBadge': 'Bot',
  'sidebar.createdByBotTooltip': '由 Bot 调度创建：{name}',
  'sidebar.projects': '项目',
  'sidebar.projectNewSession': '在 {name} 中新建会话',
  'sidebar.projectExpand': '展开 {name} 的会话',
  'sidebar.projectCollapse': '收起 {name} 的会话',
  'sidebar.addProject': '添加项目',
  'sidebar.noProjectsTitle': '暂无项目',
  'sidebar.noProjectsDesc': '打开本地目录或创建 Git 分支工作树。',
  'sidebar.mainBadge': '主目录',
  'sidebar.removeProjectAria': '移除项目 {name}',
  'sidebar.removeProjectTitle': '移除 {name}',
  'sidebar.sessions': '会话',
  'sidebar.addTerm': '+ 终端',
  'sidebar.addAgent': '+ Agent',
  'sidebar.exitedCount': '{count} 个已结束',
  'sidebar.archiveExited': '归档已结束',
  'sidebar.noProjectSelectedTitle': '未选择项目',
  'sidebar.noSessionsDesc': '在此工作区启动 Agent 或打开终端。',
  'sidebar.noProjectSelectedDesc': '打开项目以开始会话。',
  'session.agent': 'Agent',
  'session.terminal': '终端',
  'session.archived': '已归档',
  'session.archivedBots': '已归档的 Bot 会话',
  'session.details': '会话详情',
  'session.detectedCli': '探测到的 CLI · {name}',
  'session.adapter': 'Agent · {name}',
  'session.externalId': '外部会话 · {id}',
  'session.manage': '管理会话 {title}',
  'session.title': '会话名称',
  'session.rename': '重命名',
  'session.archive': '归档',
  'session.archiveHint': '归档会关闭这个会话的面板，保留历史记录。',
  'session.hibernateHint': '归档时会先休眠 Agent，再关闭面板并保留历史记录。',
  'session.archiveFailed': '{count} 个会话归档失败，请核对状态后重试。',
  'session.stopFirst': '请先结束进程再归档。关闭标签页会保留进程。',
  'session.busy': '请先完成当前任务、输入或审批，再归档。',
  'session.legacy': '当前守护进程未提供会话操作能力，更新后可管理会话。',
  'session.unavailable': '当前无法归档此会话。',
  'session.stop': '结束进程',
  'session.confirmStop': '确认结束进程',
  'session.stopWarning': '确定结束“{title}”的进程？进程中未保存的工作可能丢失。会话历史将保留。',
  'session.restore': '恢复',
  'session.restoreHint': '恢复仅将会话移回列表，不会启动进程或重跑命令。',
  'session.delete': '永久删除',
  'session.confirmDelete': '确认永久删除',
  'session.deleteWarning': '确定永久删除“{title}”及其在 Harbors 中的历史？此操作无法撤销。工作区文件和外部 CLI 历史将保留。',
  'session.conflict': '会话正在使用或状态已改变，请核对可用操作后重试。',
  'session.botOwner': '此主会话由 Bot 管理，移除 Bot 时会归档。若无法休眠，请先结束进程。',
  'session.botHistory': '此 Bot 已移除，保留主会话供查阅。',
  'session.history': '会话历史',
  'session.noHistory': '暂无对话历史。',
  'session.terminalOffline': '终端进程已离线',
  'session.terminalHistory': 'Harbors 不保存终端输出。已结束的 Shell 无法恢复。',
  'session.runtime.starting': '启动中',
  'session.runtime.online': '在线',
  'session.runtime.dormant': '已休眠',
  'session.runtime.stopped': '已停止',
  'session.runtime.exited': '已退出',
  'session.runtime.failed': '运行失败',
  'session.activity.idle': '空闲',
  'session.activity.running': '执行中',
  'session.activity.waiting_approval': '等待审批',
  'session.activity.waiting_input': '等待输入',

  // Welcome
  'welcome.title': '欢迎使用 Harbors',
  'welcome.desc':
    '打开本地项目目录，在同一界面并行运行 AI 编程 Agent、交互式终端和实时 Git 代码变更。',
  'welcome.openProject': '打开项目',
  'welcome.createBot': '创建 Bot',

  // Bots & Long-Term Memory
  'history.loading': '正在读取历史…',
  'history.earlier': '加载更早的消息',
  'history.incomplete': '部分记录缺失、损坏或过大，已显示可读取的内容。',
  'history.partial': '首轮对话还有更早的内容。',
  'history.replayGap': '重启期间输出超出缓存，部分记录已丢失。请核对执行结果后再继续。',
  'history.failed': '读取历史失败。',
  'history.approvals': '历史审批（{count}）',
  'history.allowed': '已允许',
  'history.denied': '已拒绝',
  'history.pending': '未记录决定',
  'history.readonly': '当前会话无法续聊，仍可查看本地历史。',
  'history.pendingCount': '待审批（{count}）',
  'history.empty': '暂无本地消息。',
  'settings.title': '设置',
  'plugins.title': '插件版本',
  'prefs.botRun': 'Bot 默认配置',
  'prefs.global': 'Agent 默认配置',
  'prefs.project': '项目默认配置',
  'memory.project': '项目记忆',
  'memory.bot': 'Bot 主题记忆',
  'memory.file': 'Markdown 文件',
  'memory.add': '新建主题',
  'memory.remove': '删除主题',
  'memory.confirm': '确认删除',
  'memory.enabled': '自动总结已开启',
  'memory.disabled': '自动总结已关闭',
  'memory.associate': '关联已有记忆',
  'memory.manual': '人工维护',
  'memory.verified': '已验证',
  'memory.stale': '配置已变化，复用前请重新验证。',
  'memory.saved': '已保存',
  'memory.hint': '主题名请保持简短。不要保存凭据或临时授权。',
  'prefs.worker': '项目 Worker',
  'prefs.runtime': '运行配置',
  'prefs.device': '当前浏览器',
  'prefs.service': '系统',
  'prefs.search': '搜索设置',
  'prefs.none': '未找到相关设置',
  'prefs.noTarget': '请先创建对应的项目或 Bot。',
  'prefs.inherit': '继承上层配置',
  'prefs.factory': '内置默认值',
  'prefs.identity': '创建 Bot 时的选择',
  'prefs.source': '来源',
  'prefs.agent': '默认 Agent',
  'prefs.model': '默认模型',
  'prefs.effort': '推理强度',
  'prefs.hint': '只影响新会话，已有会话保留各自的运行配置。',
  'prefs.workerHint': '此 Bot 派发 Worker 时覆盖目标项目的默认配置。',
  'prefs.conflict': '其他设备已修改，请重新加载后再保存。',
  'prefs.restore': '恢复默认配置',
  'prefs.back': '全部设置',
  'prefs.offline': '请连接后台服务后再编辑这些设置。',
  'prefs.auto': '跟随 Agent',
  'prefs.fromProject': '目标项目',
  'prefs.never': '暂无可用模型，请检查所选 Agent 的本地模型列表。',
  'prefs.retry': '重新加载',
  'prefs.resetHint': '仅将当前默认配置应用到此会话',
  'prefs.session': '当前会话',

  'settings.scope': '更改即时生效，保存在当前浏览器。',
  'settings.appearance': '界面外观',
  'settings.font': '终端字体',
  'settings.size': '字号',
  'settings.palette': '终端配色',
  'settings.auto': '跟随界面',
  'settings.resetTerminal': '恢复终端默认值',
  'settings.defaultFont': '默认等宽字体',
  'settings.preview': '终端预览',
  'settings.fontHint': '使用设备已安装的字体，缺少时自动使用等宽替代字体。',
  'bot.settings': 'Bot 设置',
  'bot.settingsTitle': 'Bot 设置 · {name}',
  'bot.profile': '基本资料',
  'bot.persona': '角色设定',
  'bot.purpose': '职责简介',
  'bot.profileHint': '简介用于工作台展示。要修改 SOUL.md 中的行为指令，请打开「角色设定」。',
  'bot.agentHint': '驱动与主会话绑定。如需使用其他驱动，请新建 Bot。',
  'bot.keepEditing': '继续编辑',
  'bot.discard': '放弃更改',
  'bot.confirmDiscard': '还有未保存的更改，确认放弃并关闭吗？',
  'bot.profileConflict': '其他客户端已修改基本资料，请载入最新资料后再编辑。',
  'bot.useLatest': '载入最新资料',
  'bot.memoryButton': '长期记忆',
  'bot.memoryButtonTitle': '查看与编辑 SOUL.md 角色设定和 MEMORY.md 长期记忆',
  'bot.mainChat': '主会话',
  'bot.newChat': '新建会话',
  'bot.chats': '会话',
  'bot.startWorker': '启动 Worker',
  'bot.unknownOrigin': '来源会话未知',
  'bot.archiveOthers': '请先归档该 Bot 的其他会话。项目 Worker 将独立保留。',
  'bot.managedButton': 'Worker ({count})',
  'bot.managedTitle': '当前会话的 Worker',
  'bot.managedEmpty': '当前会话还没有 Worker，Bot 执行项目任务时会自动创建。',
  'bot.emptyDesc': '该 Bot 拥有持久化的 MEMORY.md 长期记忆，可按需在任意项目中开启、跟进并休眠会话。',
  'bot.starter1': '在 MEMORY.md 中记住：我们偏好简洁的 TypeScript 与严格的模块边界隔离',
  'bot.starter2': '列出当前已注册的所有项目，并汇总各项目下的会话状态',
  'bot.starter3': '在项目中开启一个会话检查架构并汇报结论，完成后将其休眠',
  'botModal.title': '创建 Bot',
  'botModal.creating': '创建中…',
  'botModal.hint':
    '每个 Bot 拥有独立主目录（~/.harbor/bots/），内置 SOUL.md、MEMORY.md 与跨项目会话调度能力。',
  'botModal.nameLabel': 'Bot 名称',
  'botModal.namePlaceholder': '例如：架构管家 / 测试巡检 Bot',
  'botModal.purposeLabel': '职责与设定',
  'botModal.purposeHint': '将写入 SOUL.md，定义该 Bot 的核心职责与行事风格',
  'botModal.purposePlaceholder':
    '负责沉淀项目长期规范与决策记忆，并按需调度各项目内的会话完成代码检查与开发任务。',
  'botModal.agentLabel': '底层驱动 Agent',
  'removeBotModal.title': '移除 Bot',
  'removeBotModal.copy':
    '确定移除 Bot“{name}”并归档其主目录？主会话将归档，已创建的项目会话将保留。',
  'botMemoryModal.title': '长期记忆 · {name}',
  'botMemoryModal.tabAria': 'Bot 记忆文件',
  'botMemoryModal.tabMemory': 'MEMORY.md（长期记忆）',
  'botMemoryModal.tabSoul': 'SOUL.md（角色设定）',
  'botMemoryModal.memoryHint':
    'Bot 会在对话中自动读取并更新 MEMORY.md，你也可以在此直接检视或手动修改。',
  'botMemoryModal.soulHint': '定义该 Bot 的身份职责、工作方式与会话收尾休眠规范。',
  'botMemoryModal.notesBadge': 'memory/ 下含 {count} 篇专题笔记',
  'botMemoryModal.loading': '正在读取记忆文件…',
  'projectEmpty.noSessionTitle': '选择或新建一个会话',
  'projectEmpty.noSessionDesc':
    '在“{name}”中新建 Agent 对话或打开终端，点击左侧会话即可直接呈现对应视图。',

  // Relative time
  'time.now': '刚刚',
  'time.minutes': '{count}分钟前',
  'time.hours': '{count}小时前',
  'time.days': '{count}天前',

  // Modes & Session subtitles
  'mode.chat': '对话',
  'mode.terminal': '终端',
  'mode.classicTerminal': '经典终端',
  'mode.interactiveChat': '交互式对话（推荐）',
  'session.subtitleAgentExited': '{agentKind} · 已结束',
  'session.subtitleAgentDormant': '{agentKind} · 已休眠',
  'session.subtitleTerminalExited': '终端 · 已结束',
  'session.subtitleAgentMode': '{agentKind} · {mode}',
  'session.subtitleTerminal': '终端',

  // Agent Status
  'status.idle': '空闲',
  'status.dormant': '已休眠',
  'status.running': '运行中',
  'status.waitingApproval': '等待审批',
  'status.waitingInput': '等待输入',
  'status.error': '错误',
  'status.exited': '已结束',

  // Add Project Modal
  'projectModal.title': '添加项目',
  'projectModal.modeAria': '添加项目方式',
  'projectModal.openFolder': '打开目录',
  'projectModal.newWorktree': '新建分支工作树',
  'projectModal.createWorktree': '创建工作树',
  'projectModal.registerHint': '立即打开任意已有的本地项目目录。',
  'projectModal.worktreeHint': '创建独立的 Git 分支副本，让多个 Agent 并行开发互不冲突。',
  'projectModal.folderPathLabel': '目录路径',
  'projectModal.browse': '浏览',
  'projectModal.home': '主目录',
  'projectModal.up': '上一级',
  'projectModal.choose': '选择此目录',
  'projectModal.emptyFolder': '没有可见的子目录',
  'projectModal.folderError': '无法读取目录，请检查路径和权限。',
  'projectModal.moreFolders': '下一页',
  'projectModal.prevFolders': '上一页',
  'projectModal.loadingFolders': '读取中…',
  'projectModal.folderPathPlaceholder': '/path/to/my-project',
  'projectModal.displayNameLabel': '显示名称',
  'projectModal.displayNameHint': '可选备注名称（默认使用目录名）',
  'projectModal.displayNamePlaceholder': 'my-project',
  'projectModal.repoPathLabel': '仓库路径',
  'projectModal.repoPathPlaceholder': '/path/to/git/repo',
  'projectModal.branchNameLabel': '工作区 / 分支名称',
  'projectModal.branchNamePlaceholder': 'feat-agent-ui',
  'projectModal.baseBranchLabel': '基准分支',
  'projectModal.baseBranchHint': '可选分支或提交引用',
  'projectModal.baseBranchPlaceholder': 'main',

  // Remove Project Confirmation Modal
  'removeProjectModal.title': '移除项目',
  'removeProjectModal.mainCopy':
    '确定从 Harbors 移除“{name}”？将关闭相关会话，保留本地文件。',
  'removeProjectModal.worktreeCopy':
    '确定从 Harbors 移除工作树“{name}”（{branch}）？将关闭相关会话，保留本地文件和 Git 工作树。',

  // Launch Agent Modal
  'agentModal.title': '启动 Agent',
  'agentModal.launching': '启动中…',
  'agentModal.subtitle': '项目：{name}',
  'agentModal.modeAria': '新建或导入 Agent 会话',
  'agentModal.tabNew': '新建会话',
  'agentModal.tabImport': '导入已有会话',
  'agentModal.importLoadingTitle': '正在扫描本机 CLI 历史会话…',
  'agentModal.importLoadingDesc': '正在检测当前项目目录下的 Antigravity 与 Codex 历史对话。',
  'agentModal.importEmptyTitle': '未发现可导入的外部会话',
  'agentModal.importEmptyDesc':
    '在外部终端针对当前工作区使用 agy 或 codex 产生的历史对话会自动显示在这里。',
  'agentModal.importRefresh': '重新扫描',
  'agentModal.importButton': '导入并续聊',
  'agentModal.importing': '导入中…',
  'agentModal.agentLabel': '选择 Agent',
  'agentModal.discoveringTitle': '正在检测可用 Agent…',
  'agentModal.discoveringDesc': '正在从守护进程检测已安装的 CLI 工具与适配器插件。',
  'agentModal.noAgentsTitle': '未发现可用 Agent',
  'agentModal.noAgentsDesc': '请确认 Harbor 守护进程正在运行，然后重新加载列表。',
  'agentModal.retryDiscovery': '重新检测',
  'agentModal.pickerAria': '选择 Agent 适配器',
  'agentModal.pluginBadge': '插件',
  'agentModal.installedBadge': '已安装',
  'agentModal.notInstalledBadge': '未安装',
  'agentModal.notInstalledTitle': '{name} 尚未安装',
  'agentModal.copyInstallCmdAria': '复制 {name} 的安装命令',
  'agentModal.copyBinaryAria': '复制 {name} 的命令名称',
  'agentModal.installCmdNote':
    '运行此命令进行安装，或在下方“高级选项”中指定自定义可执行文件。',
  'agentModal.installFallbackPrefix': '请安装 ',
  'agentModal.installFallbackSuffix': '，或在下方“高级选项”中指定自定义命令。',
  'agentModal.firstMessageLabel': '首条消息',
  'agentModal.firstMessageHint': '可选 — 留空则直接打开空对话',
  'agentModal.firstMessagePlaceholder': '检查仓库结构并总结核心架构',
  'agentModal.advancedOptions': '高级选项',
  'agentModal.customBadge': '已自定义',
  'agentModal.interactionModeLabel': '交互模式',
  'agentModal.ptyOnlyHint': '{name} 仅支持在经典终端模式下运行。',
  'agentModal.commandOverrideLabel': '自定义命令',
  'agentModal.commandOverrideDefaultHint': '默认命令：{cmd}',
  'agentModal.commandOverrideFallbackHint': '指定自定义可执行文件路径或包装脚本',
  'agentModal.commandOverridePlaceholder': '例如：/usr/local/bin/codex 或 node script.mjs',

  // Agent Chat Pane
  'chat.title': 'Agent 对话',
  'chat.noSessionTitle': '未选择 Agent 会话',
  'chat.noSessionDesc': '启动一个 AI Agent，或在左侧边栏选择一个活跃会话。',
  'chat.startAgent': '启动 Agent',
  'chat.startNewAgent': '新建 Agent',
  'chat.terminalSessionTitle': '当前为终端会话',
  'chat.terminalSessionDesc':
    '切换到终端视图与 Shell 交互，或启动 AI Agent 进行对话和工具审批。',
  'chat.openTerminal': '打开终端',
  'chat.terminalButton': '终端',
  'chat.pendingApprovalsCount': '{count} 项待审批',
  'chat.classicTerminalBanner':
    '当前会话正在经典终端模式下运行，请打开终端视图直接交互。',
  'chat.readyInWorkspace': '已在 {workspace} 就绪',
  'chat.readyForPrompt': '已就绪，请输入指令',
  'chat.runningInClassicTerminal': '正在经典终端中运行',
  'chat.structuredEmptyDesc': '在下方发送消息，即可实时查看思考过程、工具调用和内联审批。',
  'chat.classicTerminalEmptyDesc': '切换到终端视图以直接与该 Agent 会话交互。',
  'chat.startersAria': '快捷提示词',
  'chat.starter1': '检查仓库结构并总结核心模块',
  'chat.starter2': '运行测试套件并排查失败项',
  'chat.starter3': '审查当前未提交的代码变更并给出改进建议',
  'chat.jumpToLatestAria': '跳至最新消息',
  'chat.jumpToLatestTitle': '跳至最新',
  'chat.sessionEndedBanner': '当前会话已结束，无法继续发送消息。',
  'chat.placeholderExited': '会话已结束，请新建 Agent 继续',
  'chat.placeholderDormant': '继续提问…发送时将自动唤醒并恢复上下文',
  'chat.placeholderRunning': 'Agent 正在工作中…点击停止可中断',
  'chat.prompt': '向 Agent 提问…',
  'chat.resumePrompt': '继续提问，发送后唤醒…',
  'chat.placeholderReady': '向 Agent 提问…（Enter 发送，Shift+Enter 换行）',
  'chat.send': '发送',
  'chat.attach': '选择文件',
  'chat.attachHint': '选择、粘贴或拖入文件',
  'chat.uploading': '上传中…',
  'chat.uploadFailed': '上传失败',
  'chat.uploadInvalid': '检查文件名和格式',
  'chat.uploadAuth': '请重新连接后重试',
  'chat.uploadSession': '会话不可用',
  'chat.uploadLarge': '文件过大',
  'chat.uploadBusy': '请稍后重试',
  'chat.uploadServer': '服务异常，请稍后重试',
  'chat.attachmentPath': '需 Agent 有权限读取文件',
  'chat.retryUpload': '重试上传',
  'chat.attachmentCount': '每条消息最多添加 {count} 个附件',
  'chat.attachmentSize': '单个附件不能超过 {size} MiB',
  'chat.attachmentTotal': '附件总大小不能超过 {size} MiB',
  'chat.attachmentType': '文件类型不支持或文件为空',
  'chat.noImages': '当前会话不支持图片',
  'chat.noFiles': '当前会话不支持普通文件',
  'chat.previewImage': '放大预览图片',
  'chat.downloadFile': '下载文件',
  'chat.attachmentUnavailable': '附件不可用',
  'chat.loadingImage': '图片加载中…',
  'chat.stop': '中断任务',
  'chat.hibernate': '休眠释放',
  'chat.hibernateTitle': '释放后台子进程内存（保留完整上下文，下次发送消息自动唤醒）',
  'chat.copyResponseAria': '复制回复',
  'chat.copyCodeAria': '复制代码',
  'chat.reviewDiff': '查看 Diff',
  'chat.worker.completed': 'Worker 已完成本轮 · {title}',
  'chat.worker.failed': 'Worker 执行失败 · {title}',
  'chat.worker.waiting_input': 'Worker 等待输入 · {title}',
  'chat.interrupted': '已中断',
  'chat.interruptedByRestart': '因服务重启中断',
  'chat.continue': '继续生成',
  'chat.continuePrompt': '请从刚才中断的地方继续。',
  'chat.failed': '失败',
  'chat.usage': '输入 {inTokens} · 输出 {outTokens}',
  'chat.usageCache': ' · 缓存 {cacheTokens}',
  'chat.thinking': '思考中…',
  'chat.approvalsAria': '待处理的工具审批',
  'chat.deny': '拒绝',
  'chat.allow': '允许',
  'chat.configToolbarAria': '会话配置',
  'chat.configCategoryModel': '模型',
  'chat.configCategoryThought': '思考强度 / 快速模式',
  'chat.configCategoryMode': '安全审核',
  'chat.configThoughtLow': '快速 (低)',
  'chat.configThoughtMedium': '均衡 (中)',
  'chat.configThoughtHigh': '深度 (高)',
  'chat.cliDefault': 'CLI 默认',
  'chat.configThoughtXhigh': '超高',
  'chat.configModeDefault': '每次询问',
  'chat.configModeDefaultDesc': '修改文件或执行命令前先征求确认',
  'chat.configModeAcceptEdits': '自动允许编辑',
  'chat.configModeAcceptEditsDesc': '工作区内修改文件免确认，命令仍需审核',
  'chat.configModeAuto': '自动安全执行',
  'chat.configModeAutoDesc': '自动执行编辑与安全命令，危险操作前询问',
  'chat.configModePlan': '仅规划',
  'chat.configModePlanDesc': '先制定详细方案，不直接改动代码',
  'chat.imagePreviewLoading': '正在加载图片预览…',
  'chat.imagePreviewError': '无法加载图片预览（{path}）',
  'chat.imageZoomAria': '点击查看大图：{name}',
  'chat.imageOpenOriginal': '新标签打开',
  'chat.imageLightboxTitle': '图片预览',

  // Reasoning Disclosure
  'reasoning.thought': '已思考',
  'reasoning.thoughtSeconds': '思考了 {seconds}s',
  'reasoning.thoughtMinutesSeconds': '思考了 {mins}m {secs}s',
  'reasoning.thoughtMinutes': '思考了 {mins}m',

  // Tool Activity Run
  'tool.verbRan': '执行',
  'tool.verbRead': '读取',
  'tool.verbWrote': '写入',
  'tool.verbEdited': '编辑',
  'tool.verbSearched': '搜索',
  'tool.verbUsed': '调用',
  'tool.countReadSingular': '{count} 次读取',
  'tool.countReadPlural': '{count} 次读取',
  'tool.countSearchSingular': '{count} 次搜索',
  'tool.countSearchPlural': '{count} 次搜索',
  'tool.countEditSingular': '{count} 次编辑',
  'tool.countEditPlural': '{count} 次编辑',
  'tool.countCommandSingular': '{count} 条命令',
  'tool.countCommandPlural': '{count} 条命令',
  'tool.countGenericSingular': '{count} 个工具',
  'tool.countGenericPlural': '{count} 个工具',
  'tool.statusRunning': '运行中',
  'tool.statusFailed': '失败',
  'tool.statusCompleted': '已完成',
  'tool.runningEllipsis': '运行中…',
  'tool.inputCommand': '命令',
  'tool.inputLabel': '输入',
  'tool.outputLabel': '输出',
  'tool.stepsCount': '{count} 个步骤',

  // Terminal Pane
  'terminal.takeControl': '接管终端',
  'terminal.releaseControl': '交还控制',
  'terminal.reclaimControl': '取回控制',
  'terminal.viewOnly': '只读',
  'terminal.controlledRemotely': '远端正在操作',
  'terminal.inputHint': '点击终端输入',
  'terminal.title': '终端',
  'terminal.noSessionTitle': '未选择终端会话',
  'terminal.noSessionDesc': '在左侧边栏新建终端或选择一个已有会话。',
  'terminal.fgPgidTitle': '前台进程组：{pgid}',
  'terminal.switchToAgent': 'Agent 对话',
  'terminal.fit': '适配',

  // Diff Viewer Pane
  'diff.title': '代码变更',
  'diff.errorTitle': '无法加载代码变更',
  'diff.titleWithName': '代码变更 · {name}',
  'diff.noWorkspaceTitle': '未选择项目',
  'diff.noWorkspaceDesc': '在左侧边栏选择一个项目或工作树以查看代码变更。',
  'diff.filesCountSingular': '{count} 个文件',
  'diff.filesCountPlural': '{count} 个文件',
  'diff.loadingTitle': '正在加载代码变更…',
  'diff.cleanTitle': '工作区干净，暂无变更',
  'diff.cleanDesc': '修改文件后，点击刷新查看变更。',
  'diff.noPatchTitle': '暂无统一补丁',
  'diff.noPatchDesc': '该文件暂无可显示的统一补丁内容（{status}）。',
  'diff.noFileTitle': '未选择文件',
  'diff.noFileDesc': '选择一个变更文件以查看详细代码差异。',
  'diff.statusAdded': '新增',
  'diff.statusDeleted': '删除',
  'diff.statusRenamed': '重命名',
  'diff.statusUntracked': '未跟踪',
  'diff.statusModified': '已修改'
}

export const MESSAGES: Readonly<Record<HarborLocale, Readonly<Record<I18nKey, string>>>> = {
  en: EN_MESSAGES,
  zh: ZH_MESSAGES
}

export type I18nParams = Readonly<Record<string, string | number>>
export type TranslatorFn = (key: I18nKey, params?: I18nParams) => string

type LocaleListener = (locale: HarborLocale) => void

let currentLocale: HarborLocale = FALLBACK_LOCALE
let initialized = false
const listeners = new Set<LocaleListener>()

function isHarborLocale(value: unknown): value is HarborLocale {
  return value === 'zh' || value === 'en'
}

function detectBrowserLocale(): HarborLocale {
  if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
    return navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  }
  return FALLBACK_LOCALE
}

function readStoredLocale(): HarborLocale | null {
  if (typeof window === 'undefined') return null
  try {
    const stored = window.localStorage.getItem(LOCALE_STORAGE_KEY)
    return isHarborLocale(stored) ? stored : null
  } catch {
    return null
  }
}

function writeStoredLocale(locale: HarborLocale): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale)
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
}

function applyLocaleToDocument(locale: HarborLocale): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.dataset.locale = locale
  root.lang = locale === 'zh' ? 'zh-CN' : 'en'
}

function notifyListeners(locale: HarborLocale): void {
  for (const listener of listeners) {
    listener(locale)
  }
}

export function initLocale(): HarborLocale {
  if (!initialized) {
    initialized = true
    const stored = readStoredLocale()
    if (stored) {
      currentLocale = stored
    } else if (
      typeof document !== 'undefined' &&
      isHarborLocale(document.documentElement.dataset.locale)
    ) {
      currentLocale = document.documentElement.dataset.locale
    } else {
      currentLocale = detectBrowserLocale()
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('storage', (event) => {
        if (event.key !== LOCALE_STORAGE_KEY) return
        if (!isHarborLocale(event.newValue) || event.newValue === currentLocale) return
        currentLocale = event.newValue
        applyLocaleToDocument(currentLocale)
        notifyListeners(currentLocale)
      })
    }
  }

  applyLocaleToDocument(currentLocale)
  return currentLocale
}

export function getLocale(): HarborLocale {
  if (!initialized) {
    return initLocale()
  }
  return currentLocale
}

export function setLocale(locale: HarborLocale): HarborLocale {
  if (!isHarborLocale(locale)) return currentLocale
  initialized = true
  const changed = currentLocale !== locale
  currentLocale = locale
  writeStoredLocale(locale)
  applyLocaleToDocument(locale)
  if (changed) {
    notifyListeners(locale)
  }
  return currentLocale
}

export function toggleLocale(): HarborLocale {
  return setLocale(getLocale() === 'zh' ? 'en' : 'zh')
}

export function subscribeLocale(listener: LocaleListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function formatMessage(template: string, params?: I18nParams): string {
  if (!params) return template
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
    if (Object.prototype.hasOwnProperty.call(params, key)) {
      return String(params[key])
    }
    return match
  })
}

export function t(key: I18nKey, params?: I18nParams, locale?: HarborLocale): string {
  const activeLocale = locale ?? getLocale()
  const template = MESSAGES[activeLocale][key]
  return formatMessage(template, params)
}

export function useHarborLocale(): {
  readonly locale: HarborLocale
  readonly setLocale: (next: HarborLocale) => void
  readonly toggleLocale: () => void
} {
  const locale = useSyncExternalStore(
    (onStoreChange) => subscribeLocale(() => onStoreChange()),
    getLocale,
    () => FALLBACK_LOCALE
  )

  const handleSetLocale = useCallback((next: HarborLocale) => {
    setLocale(next)
  }, [])

  const handleToggleLocale = useCallback(() => {
    toggleLocale()
  }, [])

  return {
    locale,
    setLocale: handleSetLocale,
    toggleLocale: handleToggleLocale
  }
}

export function useT(): TranslatorFn {
  const { locale } = useHarborLocale()
  return useCallback(
    (key: I18nKey, params?: I18nParams) => t(key, params, locale),
    [locale]
  )
}

/**
 * Convenience memoized translator + locale tuple when both are needed.
 */
export function useI18n(): {
  readonly locale: HarborLocale
  readonly t: TranslatorFn
} {
  const { locale } = useHarborLocale()
  const translate = useMemo<TranslatorFn>(
    () => (key, params) => t(key, params, locale),
    [locale]
  )
  return { locale, t: translate }
}
