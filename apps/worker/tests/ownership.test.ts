import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { runOwnedJob } from '../src/owned-job'
import { runEngineProcess } from '../src/engine-process'
import { fork, execFile } from 'node:child_process'

it('terminates the detached engine and its child after abrupt supervisor loss', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openkeep-supervisor-')); const marker = join(root, 'pids.json')
  const supervisor = fork(new URL('./supervisor-fixture.mjs', import.meta.url), [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: ['--import', 'tsx'], windowsHide: true })
  let pids: { parent: number; nested: number } | undefined
  try {
    supervisor.send({ kind: 'ocr', path: marker, language: 'eng', modelRoot: root })
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 5000 })
    pids = JSON.parse(await readFile(marker, 'utf8'))
    expect(() => process.kill(pids!.parent, 0)).not.toThrow()
    expect(() => process.kill(pids!.nested, 0)).not.toThrow()
    supervisor.kill('SIGKILL')
    await vi.waitFor(() => {
      for (const pid of Object.values(pids!)) expect(() => process.kill(pid, 0)).toThrow()
    }, { timeout: 5000 })
  } finally {
    supervisor.kill('SIGKILL')
    if (pids) {
      if (process.platform === 'win32') await new Promise<void>((resolve) => execFile('taskkill', ['/PID', String(pids!.parent), '/T', '/F'], { windowsHide: true }, () => resolve()))
      else { try { process.kill(-pids.parent, 'SIGKILL') } catch { /* Already stopped. */ } }
    }
    await rm(root, { recursive: true, force: true })
  }
}, 15000)

it('terminates the engine process tree when ownership is lost and never publishes its result', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openkeep-engine-'))
  const marker = join(root, 'owned-processes.json')
  const complete = vi.fn(); const fail = vi.fn()
  try {
    const result = await runOwnedJob({ heartbeat: async () => !existsSync(marker), heartbeatMs: 20, complete, fail,
      run: (signal, progress) => runEngineProcess({ kind: 'ocr', path: marker, language: 'eng', modelRoot: root }, signal, progress, new URL('./engine-fixture.mjs', import.meta.url)) })
    expect(result).toBe(false)
    expect(complete).not.toHaveBeenCalled(); expect(fail).not.toHaveBeenCalled()
    const pids = JSON.parse(await readFile(marker, 'utf8')) as { parent: number; nested: number }
    await vi.waitFor(() => {
      for (const pid of Object.values(pids)) expect(() => process.kill(pid, 0)).toThrow()
    }, { timeout: 5000 })
  } finally { await rm(root, { recursive: true, force: true }) }
}, 15000)

it('publishes a result only while owned and records a genuine engine failure', async () => {
  const complete = vi.fn(async () => true); const fail = vi.fn(async () => true)
  expect(await runOwnedJob({ heartbeat: async () => true, complete, fail,
    run: (signal, progress) => runEngineProcess({ kind: 'transcription', path: '', language: 'eng', modelRoot: '' }, signal, progress, new URL('./engine-fixture.mjs', import.meta.url)) })).toBe(true)
  expect(complete).toHaveBeenCalledWith('Synthetic process result')
  expect(await runOwnedJob({ heartbeat: async () => true, complete, fail, run: async () => { throw new Error('Synthetic engine error') } })).toBe(true)
  expect(fail).toHaveBeenCalledWith('Synthetic engine error')
})

it('stops an active engine when the ownership check stops responding', async () => {
  let checks = 0; const complete = vi.fn(); const fail = vi.fn(); let stopped = false
  const result = await runOwnedJob({ heartbeatMs: 10, heartbeatTimeoutMs: 30,
    heartbeat: async () => ++checks === 1 ? true : new Promise<boolean>(() => {}), complete, fail,
    run: (signal) => new Promise<string>((_resolve, reject) => signal.addEventListener('abort', () => { stopped = true; reject(signal.reason) }, { once: true })) })
  expect(result).toBe(false); expect(stopped).toBe(true)
  expect(complete).not.toHaveBeenCalled(); expect(fail).not.toHaveBeenCalled()
})
