import { afterEach, expect, it, vi } from 'vitest'
import { beginUpdateMutation, confirmUpdate, hasPreparedUpdate, prepareUpdate, registerUpdateGuard, releaseUpdate, setUpdateClientReady } from './updateSafety'

const cleanup: Array<() => void> = []
afterEach(() => { cleanup.splice(0).forEach((remove) => remove()); releaseUpdate(); setUpdateClientReady(false) })

it('persists an active draft before declining an update and never lets another guard erase its dirty state', async () => {
  document.body.inert = false; setUpdateClientReady(true)
  const persist = vi.fn(async () => {})
  cleanup.push(registerUpdateGuard({ flush: persist, blocked: () => true }))
  const idle = registerUpdateGuard({ blocked: () => false }); cleanup.push(idle)
  expect(await prepareUpdate('from-idle-tab')).toBe(false)
  expect(persist).toHaveBeenCalledOnce()
  expect(document.body.inert).toBe(false)
  idle()
  expect(await prepareUpdate('again')).toBe(false)
})

it('rechecks durable pending work while editing is frozen and releases the freeze on a failed confirmation', async () => {
  document.body.inert = false; setUpdateClientReady(true)
  let pending = 0
  cleanup.push(registerUpdateGuard({ blocked: async () => pending > 0 }))
  expect(await prepareUpdate('handoff')).toBe(true)
  expect(document.body.inert).toBe(true)
  expect(hasPreparedUpdate()).toBe(true)
  pending = 1
  expect(await confirmUpdate('handoff')).toBe(false)
  expect(document.body.inert).toBe(false)
  pending = 0
  expect(await prepareUpdate('retry')).toBe(true)
  expect(await confirmUpdate('retry')).toBe(true)
})

it('blocks before client readiness, during an HTTP write and when draft persistence fails', async () => {
  document.body.inert = false
  expect(await prepareUpdate('loading')).toBe(false)
  setUpdateClientReady(true)
  const finish = beginUpdateMutation(); cleanup.push(finish)
  expect(await prepareUpdate('writing')).toBe(false)
  finish(); finish()
  cleanup.push(registerUpdateGuard({ flush: async () => { throw new Error('Synthetic storage failure') }, blocked: () => false }))
  expect(await prepareUpdate('failed-storage')).toBe(false)
  expect(document.body.inert).toBe(false)
})

it('declines confirmation when a mutation starts during an asynchronous guard check', async () => {
  setUpdateClientReady(true)
  expect(await prepareUpdate('held')).toBe(true)
  let started!: () => void
  let release!: (blocked: boolean) => void
  const entered = new Promise<void>(resolve => { started = resolve })
  const gate = new Promise<boolean>(resolve => { release = resolve })
  cleanup.push(registerUpdateGuard({ blocked: () => { started(); return gate } }))
  const confirming = confirmUpdate('held')
  await entered
  cleanup.push(beginUpdateMutation())
  release(false)
  expect(await confirming).toBe(false)
  expect(hasPreparedUpdate()).toBe(false)
})
