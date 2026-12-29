type Progress = (loaded: number, total: number) => void
type Transfer<T> = {
  controller: AbortController
  listeners: Set<{ resolve: (value: T) => void; reject: (error: unknown) => void; progress?: Progress }>
  last?: [number, number]
}

// One transport request per key. Each consumer owns its cancellation and progress.
export class ResourcePool<T> {
  private readonly active = new Map<string, Transfer<T>>()

  async read(
    key: string,
    signal: AbortSignal | undefined,
    start: (signal: AbortSignal, progress: Progress) => Promise<T>,
    progress?: Progress
  ): Promise<T> {
    signal?.throwIfAborted()
    const existing = this.active.get(key)
    const job: Transfer<T> = existing ?? { controller: new AbortController(), listeners: new Set() }
    const result = new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        signal?.removeEventListener('abort', cancel)
        job.listeners.delete(listener)
      }
      const listener = {
        resolve: (value: T) => { cleanup(); resolve(value) },
        reject: (error: unknown) => { cleanup(); reject(error) },
        progress: (loaded: number, total: number) => {
          try {
            progress?.(loaded, total)
          } catch (error) {
            listener.reject(error)
            if (!job.listeners.size) this.stop(key, job)
          }
        }
      }
      const cancel = () => {
        listener.reject(signal?.reason)
        if (!job.listeners.size) this.stop(key, job)
      }
      job.listeners.add(listener)
      signal?.addEventListener('abort', cancel, { once: true })
      if (job.last) listener.progress(...job.last)
    })
    if (!existing) {
      this.active.set(key, job)
      const report = (loaded: number, total: number) => {
        job.last = [loaded, total]
        for (const listener of job.listeners) listener.progress?.(loaded, total)
      }
      const finish = () => {
        if (this.active.get(key) === job) this.active.delete(key)
      }
      void Promise.resolve().then(() => {
        job.controller.signal.throwIfAborted()
        return start(job.controller.signal, report)
      }).then(value => {
        finish()
        for (const listener of job.listeners) listener.resolve(value)
      }, error => {
        finish()
        for (const listener of job.listeners) listener.reject(error)
      })
    }
    return result
  }

  private stop(key: string, job: Transfer<T>) {
    this.active.delete(key)
    job.controller.abort()
    for (const listener of job.listeners) listener.reject(job.controller.signal.reason)
  }

  clear() {
    for (const [key, job] of this.active) this.stop(key, job)
  }
}
