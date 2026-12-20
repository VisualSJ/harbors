import { createHarborError, err, ok, type DeviceCapability, type Result, type ServerEvent, type SessionId, type TerminalControlState } from '@harbor/contracts'

interface Peer {
  readonly deviceId?: string
  readonly fullTrust?: boolean
  readonly clientKind?: string
  readonly managedAgent?: boolean
  readonly managedSessionId?: string
  readonly deviceCapabilities?: Partial<Record<DeviceCapability, boolean>>
  sendEvent(event: ServerEvent): boolean
}

interface Control {
  readonly viewers: Set<Peer>
  owner?: Peer
  revision: number
}

function local(conn: Peer) {
  return (
    conn.deviceId === undefined &&
    conn.clientKind !== 'remote' &&
    conn.managedAgent !== true &&
    !conn.managedSessionId
  )
}

// The authenticated transport assigns deviceId. Each socket, including a second
// tab on one phone, must claim control separately after attaching.
export function createTerminalControl(send: (peer: Peer, event: ServerEvent) => void =
  (peer, event) => { peer.sendEvent(event) }
) {
  const terminals = new Map<SessionId, Control>()
  let revision = 0

  function canWrite(conn: Peer, id: SessionId) {
    if (conn.deviceCapabilities && conn.deviceCapabilities.terminalControl !== true) {
      return false
    }
    const owner = terminals.get(id)?.owner
    return owner ? owner === conn : local(conn) && !terminals.get(id)?.viewers.has(conn)
  }

  function state(conn: Peer, sessionId: SessionId, control: Control): TerminalControlState {
    return {
      sessionId,
      revision: control.revision,
      writable: canWrite(conn, sessionId),
      remoteControlled: !!control.owner && !local(control.owner)
    }
  }

  function transfer(id: SessionId, control: Control, owner?: Peer) {
    // On disconnect or release only one local viewer resumes input.
    owner ??= [...control.viewers].find(viewer => local(viewer) && viewer !== control.owner)
    if (control.owner === owner) return
    control.owner = owner
    control.revision = ++revision
    for (const viewer of control.viewers) {
      send(viewer, { kind: 'terminal', payload: { type: 'terminal.control', ...state(viewer, id, control) } })
    }
  }

  return {
    canWrite,
    attach(conn: Peer, id: SessionId): TerminalControlState {
      let control = terminals.get(id)
      if (!control) {
        control = { viewers: new Set(), revision: ++revision }
        terminals.set(id, control)
      }
      control.viewers.add(conn)
      if (!control.owner && local(conn)) control.owner = conn
      return state(conn, id, control)
    },
    detach(conn: Peer, id: SessionId): void {
      const control = terminals.get(id)
      if (!control || !control.viewers.delete(conn)) return
      if (!control.viewers.size) terminals.delete(id)
      else if (control.owner === conn) transfer(id, control)
    },
    change(conn: Peer, id: SessionId, action: 'take' | 'release'): Result<TerminalControlState> {
      const control = terminals.get(id)
      if (!control?.viewers.has(conn)) {
        return err(createHarborError('CONFLICT', 'Attach the terminal before taking control'))
      }
      if (action === 'release') {
        if (control.owner !== conn) return err(createHarborError('CONFLICT', 'Only the controller can release control'))
        transfer(id, control)
      } else if (local(conn) || conn.fullTrust === true) {
        transfer(id, control, conn)
      } else {
        if (control.owner && !local(control.owner) && control.owner !== conn) {
          return err(createHarborError('CONFLICT', 'Another remote view controls this terminal'))
        }
        transfer(id, control, conn)
      }
      return ok(state(conn, id, control))
    },
    clear(id: SessionId): void {
      terminals.delete(id)
    },
    revoke(conn: Peer): void {
      for (const [id, control] of terminals) {
        if (control.owner === conn) {
          transfer(id, control)
        }
      }
    }
  }
}
