export function createSyncLifetime() {
  let closing = false
  const stops = new Set<() => Promise<void>>()
  return {
    add(stop: () => Promise<void>) {
      stops.add(stop)
      if (closing) void stop()
      return () => { stops.delete(stop) }
    },
    async close() { closing = true; await Promise.all([...stops].map((stop) => stop())) }
  }
}
export type SyncLifetime = ReturnType<typeof createSyncLifetime>
