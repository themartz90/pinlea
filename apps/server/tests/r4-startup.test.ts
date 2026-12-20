import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../src/accounts'
import { createNote } from '../src/notes'
import { createReminder } from '../src/reminders'

it('starts the real API without a worker while a corrupt due schedule is deferred', async () => {
  const database = await createTestDatabase()
  const root = await mkdtemp(join(tmpdir(), 'openkeep-r4-startup-'))
  if (!resolve(root).startsWith(resolve(tmpdir(), 'openkeep-r4-startup-'))) throw new Error('Unexpected startup fixture path')
  const media = join(root, 'media'); const temp = join(root, 'temp')
  await mkdir(media); await mkdir(temp)
  const probe = createServer(); await new Promise<void>((done) => probe.listen(0, '127.0.0.1', done))
  const address = probe.address(); if (!address || typeof address === 'string') throw new Error('No fixture port')
  await new Promise<void>((done) => probe.close(() => done()))
  const owner = await createAccount(database.db, { username: 'startup', displayName: 'Startup fixture', password: 'synthetic-startup-password' })
  const note = await createNote(database.db, owner.id, { type: 'text', title: 'Startup fixture', content: { format: 'markdown', value: 'Synthetic content' } }, randomUUID())
  const broken = await createReminder(database.db, owner.id, { noteId: note.id, localDateTime: '1950-01-01T09:00', timeZone: 'UTC', recurrence: { frequency: 'daily', interval: 1 } }, randomUUID())
  await database.db.updateTable('reminders').set({ time_zone: 'Invalid/Zone' }).where('id', '=', broken.id).execute()
  await createReminder(database.db, owner.id, { noteId: note.id, localDateTime: '2020-01-01T09:00', timeZone: 'UTC' }, randomUUID())
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], { cwd: resolve('.'), windowsHide: true, stdio: 'ignore', env: {
    ...process.env, NODE_ENV: 'test', DATABASE_URL: database.connectionString, PORT: String(address.port), HOST: '127.0.0.1',
    OPENKEEP_TOKEN_SECRET: 'synthetic-r4-startup-token', OPENKEEP_MEDIA_ROOT: media, OPENKEEP_WEB_ROOT: '',
    OPENKEEP_VAPID_PUBLIC_KEY: '', OPENKEEP_VAPID_PRIVATE_KEY: '', TMPDIR: temp, TEMP: temp, TMP: temp
  } })
  try {
    await vi.waitFor(async () => { expect((await fetch(`http://127.0.0.1:${address.port}/ready`)).status).toBe(200) }, { timeout: 15000 })
    await vi.waitFor(async () => { expect(await database.db.selectFrom('notifications').select('id').execute()).toHaveLength(1) }, { timeout: 5000 })
    expect((await fetch(`http://127.0.0.1:${address.port}/health`)).status).toBe(200)
    expect((await database.db.selectFrom('reminders').selectAll().where('id', '=', broken.id).executeTakeFirstOrThrow()).status).toBe('scheduled')
  } finally {
    if (child.exitCode === null && child.signalCode === null) { const closed = once(child, 'exit'); child.kill('SIGTERM'); await closed }
    await database.stop()
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
