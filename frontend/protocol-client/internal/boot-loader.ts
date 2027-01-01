function loader() {
  window.addEventListener(
    'message',
    async (event) => {
      if (event.source !== parent || event.ports.length !== 2) return
      const port = event.ports[0]!
      let storage = event.ports[1]!
      try {
        for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport']) {
          Object.defineProperty(window, name, { value: undefined })
        }
        const nodeId = event.data.nodeId
        const flags = 'harbor.taskFlags.' + nodeId
        for (const name of ['localStorage', 'sessionStorage']) {
          const accepts = (key: string) => name === 'localStorage'
            ? key.startsWith('harbor.draft.') || key === flags
            : key.startsWith('harbor.layout.')
          const values = new Map<string, string>(
            event.data.initial.filter(([k]: string[]) => typeof k === 'string' && accepts(k))
          )
          function update(k: string, v: string | null) {
            if (v === null) values.delete(k)
            else values.set(k, v)
            if (accepts(k)) storage.postMessage([k, v])
          }
          Object.defineProperty(window, name, {
            value: {
              getItem: (k: string) => values.get(k) ?? null,
              setItem: (k: string, v: string) => update(k, String(v)),
              removeItem: (k: string) => update(k, null),
              clear: () => {
                for (const k of values.keys()) update(k, null)
              },
              key: (i: number) => Array.from(values.keys())[i] ?? null,
              get length() {
                return values.size
              }
            }
          })
        }
        // Capture the native sender before starting the workbench. Never expose the
        // per-connection click key through the workbench's session or storage API.
        const send = storage.postMessage
        const apply = Reflect.apply
        let linkKey = event.data.linkKey
        function follow(e: MouseEvent) {
          if (!(e.target instanceof Element) || (e.type === 'auxclick' && e.button !== 1)) return
          const link = e.target.closest('a[href]')
          if (!(link instanceof HTMLAnchorElement) || link.target !== '_blank') return
          e.preventDefault()
          if (!e.isTrusted) return
          apply(send, storage, [{ href: link.href, linkKey }])
        }
        document.addEventListener('click', follow, true)
        document.addEventListener('auxclick', follow, true)
        if (event.data.route) history.replaceState(null, '', 'about:srcdoc' + event.data.route)
        const session = {
          syncTab: () => storage.postMessage({ type: 'tab', title: document.title, route: location.hash }),
          nodeId,
          port,
          save: (blob: Blob, name: string) => storage.postMessage({ blob, name }),
          negotiated: event.data.negotiated,
          onTransport: undefined as ((online: boolean) => void) | undefined
        }
        // Only the original parent port can hand off a new authenticated transport.
        function bind(control: MessagePort) {
          control.onmessage = ({ data, ports }) => {
            if (control !== storage) return
            if (data === 'syncTab') return session.syncTab()
            if (data === 'offline') return session.onTransport?.(false)
            if (data?.type !== 'resume' || ports.length !== 2) return
            control.close()
            session.port = ports[0]!
            session.negotiated = data.negotiated
            storage = ports[1]!
            linkKey = data.linkKey
            bind(storage)
            session.onTransport?.(true)
          }
        }
        bind(storage)
        Object.defineProperty(window, '__harborSession', { value: session })
        const style = document.createElement('style')
        style.textContent = new TextDecoder().decode(event.data.files[1])
        document.head.append(style)
        const url = URL.createObjectURL(new Blob([event.data.files[0]], { type: 'text/javascript' }))
        try {
          await import(url)
        } finally {
          URL.revokeObjectURL(url)
        }
      } catch {
        port.postMessage('failed')
      }
    },
    { once: true }
  )
}

loader()
export {}
