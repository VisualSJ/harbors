function loader() {
  window.addEventListener(
    'message',
    async (event) => {
      if (event.source !== parent || event.ports.length !== 2) return
      const port = event.ports[0]!
      try {
        for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport']) {
          Object.defineProperty(window, name, { value: undefined })
        }
        for (const name of ['localStorage', 'sessionStorage']) {
          const draft = name === 'localStorage'
          const values = new Map<string, string>(
            event.data.initial.filter(([k]: string[]) =>
              draft ? k?.startsWith('harbor.draft.') : k?.startsWith('harbor.layout.')
            )
          )
          function update(k: string, v: string | null) {
            if (v === null) values.delete(k)
            else values.set(k, v)
            if (draft ? k.startsWith('harbor.draft.') : k.startsWith('harbor.layout.'))
              event.ports[1]!.postMessage([k, v])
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
        document.addEventListener(
          'click',
          (e) => {
            if (!(e.target instanceof Element)) return
            const link = e.target.closest('a[href]')
            if (link instanceof HTMLAnchorElement && link.target === '_blank') {
              e.preventDefault()
              event.ports[1]!.postMessage(link.href)
            }
          },
          true
        )
        Object.defineProperty(window, '__harborSession', {
          value: {
            port,
            save: (blob: Blob, name: string) => event.ports[1]!.postMessage({ blob, name }),
            negotiated: event.data.negotiated
          }
        })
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
