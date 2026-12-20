export function createAppWork(report: (task: string, error: unknown) => void) {
  const pending = new Set<Promise<unknown>>()
  let closing = false
  return {
    run(task: string, start: () => Promise<unknown>) {
      if (closing) return false
      const result = Promise.resolve().then(start).catch((error) => report(task, error))
      pending.add(result)
      void result.then(() => pending.delete(result))
      return true
    },
    async close() {
      closing = true
      await Promise.all([...pending])
    }
  }
}
export type AppWork = ReturnType<typeof createAppWork>
