import { expect, it, vi } from 'vitest'
import type { Kysely } from 'kysely'
import type { Database } from '@openkeep/db'
import { reminderMaintenance } from '../src/reminder-maintenance'
import type { ServerConfig } from '../src/config'

it('isolates scheduler failure from other deliveries and does not overlap ticks', async () => {
  const report = vi.fn(); const push = vi.fn(async () => 1)
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  const reminders = vi.fn(async () => { await held; throw new Error('Synthetic scheduling failure') })
  const run = reminderMaintenance({} as Kysely<Database>, {} as ServerConfig, report, {
    jobs: async () => 0, reminders, push
  })
  const first = run(); await run(); expect(reminders).toHaveBeenCalledTimes(1)
  expect(push).toHaveBeenCalledTimes(1)
  release(); await first
  expect(push).toHaveBeenCalledTimes(1)
  expect(report).toHaveBeenCalledWith('reminders')
  await run(); expect(push).toHaveBeenCalledTimes(2)
})
