import { expect, it, vi } from 'vitest'
import { runOwnedJob } from '../src/owned-job'
import { runWorkerLoop, waitForDelay } from '../src/worker-loop'

it('recovers safely when fail() throws during transient DB unavailability', async () => {
  const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const dbError = Object.assign(new Error('connect ECONNREFUSED postgres://admin:supersecret@db:5432/openkeep'), {
      code: 'ECONNREFUSED'
    })
    const result = await runOwnedJob({
      heartbeat: async () => true,
      run: async () => { throw new Error('Audio exceeds the maximum supported transcription length.') },
      complete: async () => true,
      fail: async () => { throw dbError }
    })
    expect(result).toBe(false)
    expect(errSpy).toHaveBeenCalledTimes(1)
    const logged = String(errSpy.mock.calls[0]?.[0] ?? '')
    expect(logged).toContain('job_failure_report_error')
    expect(logged).toContain('ECONNREFUSED')
    expect(logged).not.toContain('supersecret')
  } finally {
    errSpy.mockRestore()
  }
})

it('recovers safely when both complete() and fallback fail() throw DB errors', async () => {
  const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const result = await runOwnedJob({
      heartbeat: async () => true,
      run: async () => 'recognized note text',
      complete: async () => { throw new Error('Connection terminated unexpectedly') },
      fail: async () => { throw new Error('Connection terminated unexpectedly') }
    })
    expect(result).toBe(false)
    expect(errSpy).toHaveBeenCalledTimes(1)
    const logged = String(errSpy.mock.calls[0]?.[0] ?? '')
    expect(logged).not.toContain('recognized note text')
  } finally {
    errSpy.mockRestore()
  }
})

it('backs off exponentially on transient loop errors, resets on success, and stops on abort', async () => {
  const controller = new AbortController()
  const delays: number[] = []
  const loggedErrors: Array<{ backoffMs: number }> = []
  let attempt = 0

  await runWorkerLoop({
    signal: controller.signal,
    pollIntervalMs: 1000,
    initialBackoffMs: 1000,
    maxBackoffMs: 15_000,
    wait: async (ms) => {
      delays.push(ms)
      if (delays.length >= 8) controller.abort()
    },
    onError: (_error, backoffMs) => {
      loggedErrors.push({ backoffMs })
    },
    runIteration: async () => {
      attempt += 1
      if (attempt <= 6) {
        throw Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' })
      }
      if (attempt === 7) return false
      if (attempt === 8) return true
      throw new Error('transient error after reset')
    }
  })

  expect(loggedErrors.map((entry) => entry.backoffMs)).toEqual([1000, 2000, 4000, 8000, 15_000, 15_000, 1000])
  // 6 backoff waits + 1 idle poll wait (attempt 7) + 0 wait (attempt 8 processed job) + 1 backoff wait (attempt 9)
  expect(delays).toEqual([1000, 2000, 4000, 8000, 15_000, 15_000, 1000, 1000])
})

it('interrupts waitForDelay immediately when signal aborts', async () => {
  const controller = new AbortController()
  const started = Date.now()
  const pending = waitForDelay(15_000, controller.signal)
  setTimeout(() => controller.abort(), 15)
  await pending
  expect(Date.now() - started).toBeLessThan(1000)
})
