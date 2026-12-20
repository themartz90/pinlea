import { execFile, fork } from 'node:child_process'
import { access, rm } from 'node:fs/promises'
import { promisify } from 'node:util'
import { dirname, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { startEmbeddedPostgres } from '../src/testing'

it('uses unique directories even when fixture clocks match and stops once for competing callers', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
  const fixtures: Awaited<ReturnType<typeof startEmbeddedPostgres>>[] = []
  const signals = ['SIGINT', 'SIGTERM', 'beforeExit'] as const
  const listeners = signals.map((signal) => process.listenerCount(signal))
  try {
    fixtures.push(await startEmbeddedPostgres())
    fixtures.push(await startEmbeddedPostgres())
    const roots = fixtures.map((fixture) => fixture.databaseDir)
    expect(new Set(roots).size).toBe(2)
    for (const fixture of fixtures) await Promise.all([fixture.stop(), fixture.stop(), fixture.stop()])
    for (const root of roots) await expect(access(root)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(signals.map((signal) => process.listenerCount(signal))).toEqual(listeners)
  } finally {
    clock.mockRestore()
    await Promise.all(fixtures.map((fixture) => fixture.stop()))
  }
}, 30000)

it('settles every cleanup step after a rejecting drain for coalesced stop callers', async () => {
  const child = fork(new URL('./teardown-fixture.mjs', import.meta.url), ['reject-drain'], {
    execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    windowsHide: true, detached: process.platform !== 'win32'
  })
  let stderr = ''
  child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve))
  type CleanupResult = {
    databaseDir: string; callersRejected: boolean; sameError: boolean; errorMessage: string | null;
    destroyAttempts: number; directoryExists: boolean; portOpen: boolean
  }
  let result: CleanupResult | undefined
  try {
    const cleanupResult = await new Promise<CleanupResult>((resolve, reject) => {
      child.once('message', (message) => resolve(message as CleanupResult))
      child.once('error', reject)
      child.once('exit', (code, signal) => reject(new Error(`The rejecting-drain fixture exited before reporting cleanup (code ${code}, signal ${signal}; stderr: ${stderr.replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted]')}).`)))
    })
    result = cleanupResult
    expect(cleanupResult.callersRejected).toBe(true)
    expect(cleanupResult.sameError).toBe(true)
    expect(cleanupResult.errorMessage).toBe('Synthetic drain failure')
    expect(cleanupResult.destroyAttempts).toBe(1)
    expect(cleanupResult.portOpen).toBe(false)
    expect(cleanupResult.directoryExists).toBe(false)
    expect(await exited).toBe(0)
  } finally {
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
      if (process.platform === 'win32') {
        await promisify(execFile)('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }).catch(() => {})
      } else {
        try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
      }
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))])
    }
    if (result?.databaseDir) {
      const directory = resolve(result.databaseDir)
      expect(dirname(directory)).toBe(resolve('data'))
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  }
}, 30000)

it('drains the fixture before the embedded library signal hook stops PostgreSQL', async () => {
  const child = fork(new URL('./teardown-fixture.mjs', import.meta.url), [], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true })
  let stderr = ''
  child.stderr!.on('data', (data) => { stderr += String(data) })
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve))
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('message', () => resolve()); child.once('error', reject)
      child.once('exit', () => reject(new Error('The teardown fixture exited before readiness')))
    })
    child.send('stop')
    expect(await exited).toBe(0)
    expect(/Unhandled|error event|ECONNRESET|Connection terminated/i.test(stderr), 'Shutdown must not expose a pool error').toBe(false)
  } finally { child.kill('SIGKILL') }
}, 30000)
