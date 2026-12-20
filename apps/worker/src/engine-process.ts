import { fork, execFile } from 'node:child_process'

export function watchEngineSupervisor() {
  const stop = () => {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(process.pid), '/T', '/F'], { windowsHide: true }, () => process.exit(1))
    } else {
      try { process.kill(-process.pid, 'SIGKILL') } catch { process.kill(process.pid, 'SIGKILL') }
    }
  }
  process.once('disconnect', stop)
  if (!process.connected) stop()
}

export function runEngineProcess(input: { kind: 'ocr' | 'transcription'; path: string; language: 'eng' | 'ces'; modelRoot: string },
  signal: AbortSignal, onProgress: (value: number) => void,
  entry = new URL(import.meta.url.endsWith('.ts') ? './engine-child.ts' : './engine-child.js', import.meta.url)) {
  return new Promise<string>((resolve, reject) => {
    signal.throwIfAborted()
    const child = fork(entry, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: process.platform !== 'win32', windowsHide: true })
    let text: string | undefined
    let failure: Error | undefined
    let killing: Promise<void> | undefined
    const abort = () => {
      if (!child.pid || killing) return
      killing = process.platform === 'win32' ? new Promise<void>((done) => {
        execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => { child.kill('SIGKILL'); done() })
      }) : Promise.resolve().then(() => {
        try { process.kill(-child.pid!, 'SIGKILL') } catch { child.kill('SIGKILL') }
      })
    }
    signal.addEventListener('abort', abort, { once: true })
    child.on('message', (message: { progress?: number; text?: string; error?: string }) => {
      if (typeof message.progress === 'number') onProgress(message.progress)
      if (typeof message.text === 'string') text = message.text
      if (message.error) failure = new Error(message.error)
    })
    child.once('error', (error) => { failure = error })
    child.once('close', async () => {
      signal.removeEventListener('abort', abort)
      await killing
      if (signal.aborted) reject(signal.reason)
      else if (failure) reject(failure)
      else if (text === undefined) reject(new Error('The local engine exited without a result.'))
      else resolve(text)
    })
    child.send(input)
    if (signal.aborted) abort()
  })
}
