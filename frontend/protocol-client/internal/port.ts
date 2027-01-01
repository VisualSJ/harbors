import type { SocketLike } from './hub-e2ee.js'

declare global {
  interface Window {
    __harborSession?: {
      readonly nodeId?: string
      port: MessagePort
      syncTab?: () => void
      save: (blob: Blob, name: string) => void
      negotiated: SocketLike['negotiated']
      onTransport?: (online: boolean) => void
    }
  }
}

export function portSocket(): SocketLike | undefined {
  const session = typeof window === 'undefined' ? undefined : window.__harborSession
  if (!session) return
  const { port, negotiated } = session
  let seq = 0
  const socket: SocketLike = {
    readyState: 0,
    negotiated,
    onopen: null,
    onerror: null,
    onmessage: null,
    onclose: null,
    send(data) {
      if (socket.readyState !== 1) throw Error('Closed')
      port.postMessage({
        seq: ++seq,
        ...(seq === 1 && session.onTransport ? { resumable: true } : {}),
        bytes: data instanceof Uint8Array ? data : new Uint8Array(data)
      })
    },
    close() {
      socket.readyState = 3
      port.postMessage('close')
      port.close()
    }
  }
  port.onmessage = (event) => socket.onmessage?.({ data: event.data })
  queueMicrotask(() => {
    if (socket.readyState === 0) {
      socket.readyState = 1
      socket.onopen?.()
    }
  })
  return socket
}
