import { spawn } from 'node:child_process'
import process from 'node:process'
import { setInterval } from 'node:timers'
import { writeFileSync } from 'node:fs'
import { watchEngineSupervisor } from '../src/engine-process.ts'

watchEngineSupervisor()

process.once('message', (input) => {
  if (input.kind === 'transcription') {
    process.send({ text: 'Synthetic process result' }, () => process.exit(0))
    return
  }
  const nested = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  writeFileSync(input.path, JSON.stringify({ parent: process.pid, nested: nested.pid }))
  setInterval(() => process.send?.({ progress: 1 }), 100)
})
