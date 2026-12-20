import assert from 'node:assert/strict'
import { fork, execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = await mkdtemp(join(tmpdir(), 'openkeep-r4-supervisor-'))
const marker = join(root, 'pids.json')
const supervisor = fork(new URL('../apps/worker/tests/supervisor-fixture.mjs', import.meta.url), [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true })
let pids
try {
  supervisor.send({ kind: 'ocr', path: marker, language: 'eng', modelRoot: root })
  let deadline = Date.now() + 5000
  while (!existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.ok(existsSync(marker), 'The isolated engine started')
  pids = JSON.parse(await readFile(marker, 'utf8'))
  for (const pid of Object.values(pids)) process.kill(pid, 0)
  supervisor.kill('SIGKILL')
  const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
  deadline = Date.now() + 5000
  while (Object.values(pids).some(alive) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.ok(Object.values(pids).every((pid) => !alive(pid)), 'The engine and nested child stopped after abrupt supervisor loss')
  console.log(JSON.stringify({ platform: process.platform, abruptSupervisorLoss: true, engineAndChildStopped: true }))
} finally {
  supervisor.kill('SIGKILL')
  if (pids) {
    if (process.platform === 'win32') await new Promise((resolve) => execFile('taskkill', ['/PID', String(pids.parent), '/T', '/F'], { windowsHide: true }, resolve))
    else { try { process.kill(-pids.parent, 'SIGKILL') } catch { /* Already stopped. */ } }
  }
  await rm(root, { recursive: true, force: true })
}
