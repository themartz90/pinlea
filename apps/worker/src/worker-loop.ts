/** Waits for `ms` milliseconds unless `signal` aborts first. */
export function waitForDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export interface WorkerLoopOptions {
  /** Claims and processes at most one job; returns `true` when a job was processed, `false` when idle. */
  runIteration: () => Promise<boolean>
  signal: AbortSignal
  pollIntervalMs?: number
  initialBackoffMs?: number
  maxBackoffMs?: number
  onError?: (error: unknown, backoffMs: number) => void
  wait?: (ms: number, signal: AbortSignal) => Promise<void>
}

/**
 * Runs the worker poll loop with exponential backoff on transient errors,
 * resetting backoff on any successful iteration and stopping cleanly on abort.
 */
export async function runWorkerLoop(options: WorkerLoopOptions): Promise<void> {
  const pollIntervalMs = options.pollIntervalMs ?? 1000
  const initialBackoffMs = options.initialBackoffMs ?? 1000
  const maxBackoffMs = options.maxBackoffMs ?? 15_000
  const wait = options.wait ?? waitForDelay
  let backoffMs = initialBackoffMs

  while (!options.signal.aborted) {
    try {
      const processed = await options.runIteration()
      backoffMs = initialBackoffMs
      if (!processed && !options.signal.aborted) {
        await wait(pollIntervalMs, options.signal)
      }
    } catch (error) {
      if (options.signal.aborted) break
      const delayMs = backoffMs
      options.onError?.(error, delayMs)
      backoffMs = Math.min(maxBackoffMs, backoffMs * 2)
      await wait(delayMs, options.signal)
    }
  }
}
