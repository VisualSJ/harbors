// Vitest's JSON reporter only retains the final result of a retried test.
export default class NoRetry {
  onTestRunEnd(modules) {
    for (const module of modules) {
      for (const test of module.children.allTests()) {
        if (test.options.retry || test.diagnostic()?.retryCount) {
          throw Error(`Automatic retries are forbidden: ${module.moduleId} :: ${test.fullName}`)
        }
      }
    }
  }
}
