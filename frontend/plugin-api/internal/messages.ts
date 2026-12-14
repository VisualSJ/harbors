// Trusted local actions only. A plugin manifest can claim a declared route,
// never introduce RPC names, wildcard subscriptions or its own validator.
export type WorkspaceTarget = { readonly workspaceId: string }
export type Opened = { readonly instanceId: string }
export interface SettingsTarget { section: string; target?: string; tab?: string }

function valid(value: unknown, keys: readonly string[]) {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === keys.length && keys.every(key => {
      const id = Object.getOwnPropertyDescriptor(value, key)?.value
      return typeof id === 'string' && id.trim().length && id.length <= 256
    })
}

export const settingsRoute = {
  method: 'settings.open',
  provider: 'harbor.settings',
  accepts(input: unknown): input is SettingsTarget {
    const keys = ['section', ...['target', 'tab'].filter(key => Object.hasOwn(input ?? {}, key))]
    return valid(input, keys)
  }
} as const

function workspaceTarget(input: unknown): input is WorkspaceTarget {
  return valid(input, ['workspaceId'])
}

export const requestRoutes = {
  [settingsRoute.method]: settingsRoute,
  'diff.open': { accepts: workspaceTarget }
} as const

export type Method = keyof typeof requestRoutes
export const topicOwners = { 'diff.opened': 'diff.open' } as const satisfies Record<string, Method>
export type Topic = keyof typeof topicOwners
export type Requests = {
  [K in Method]: { input: K extends typeof settingsRoute.method ? SettingsTarget : WorkspaceTarget; output: Opened }
}
export type Events = Record<Topic, WorkspaceTarget & Opened>

export function validOpened(value: unknown): value is Opened {
  return valid(value, ['instanceId'])
}

export function validWorkspaceEvent(value: unknown): value is WorkspaceTarget & Opened {
  return valid(value, ['workspaceId', 'instanceId'])
}
