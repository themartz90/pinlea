import { describe, expect, it } from 'vitest'
import { nextRecurrence, zonedLocalToUtc } from '../src'

describe('reminder time zones', () => {
  it('advances decades-old schedules without replaying each missed occurrence', () => {
    const started = performance.now()
    expect(nextRecurrence('1950-01-01T09:00', { frequency: 'daily', interval: 1 }, 'Europe/Prague', new Date('2026-11-16T12:00Z')).localDateTime).toBe('2026-11-17T09:00')
    expect(nextRecurrence('1900-01-31T09:00', { frequency: 'monthly', interval: 1 }, 'UTC', new Date('2026-11-16T12:00Z')).localDateTime).toBe('2026-11-28T09:00')
    expect(nextRecurrence('1904-02-29T09:00', { frequency: 'yearly', interval: 4 }, 'UTC', new Date('2101-03-01T00:00Z')).localDateTime).toBe('2104-02-28T09:00')
    expect(performance.now() - started).toBeLessThan(1000)
  })
  it('uses exact UTC instants across winter and summer', () => {
    expect(zonedLocalToUtc('2026-01-15T09:30', 'Europe/Prague').toISOString()).toBe('2026-01-15T08:30:00.000Z')
    expect(zonedLocalToUtc('2026-07-15T09:30', 'Europe/Prague').toISOString()).toBe('2026-07-15T07:30:00.000Z')
  })

  it('moves a spring gap forward and chooses the earlier autumn overlap', () => {
    expect(zonedLocalToUtc('2026-03-29T02:30', 'Europe/Prague').toISOString()).toBe('2026-03-29T01:30:00.000Z')
    expect(zonedLocalToUtc('2026-10-25T02:30', 'Europe/Prague').toISOString()).toBe('2026-10-25T00:30:00.000Z')
  })

  it('uses calendar recurrence and skips missed repeat bursts', () => {
    expect(nextRecurrence('2026-01-30T09:00', { frequency: 'monthly', interval: 1 }, 'Europe/Prague', new Date('2026-01-30T08:00Z')).localDateTime).toBe('2026-02-28T09:00')
    expect(nextRecurrence('2026-03-27T09:00', { frequency: 'weekdays', interval: 1 }, 'Europe/Prague', new Date('2026-03-27T08:00Z')).localDateTime).toBe('2026-03-30T09:00')
    expect(nextRecurrence('2026-01-31T09:00', { frequency: 'daily', interval: 1 }, 'Europe/Prague', new Date('2026-01-31T08:00Z')).localDateTime).toBe('2026-02-01T09:00')
    expect(nextRecurrence('2026-03-27T09:00', { frequency: 'weekdays', interval: 2 }, 'Europe/Prague', new Date('2026-03-27T08:00Z')).localDateTime).toBe('2026-03-31T09:00')
    const missed = nextRecurrence('2026-01-01T09:00', { frequency: 'daily', interval: 1 }, 'Europe/Prague', new Date('2026-01-04T12:00Z'))
    expect(missed.localDateTime).toBe('2026-01-05T09:00')
    expect(missed.nextAt.toISOString()).toBe('2026-01-05T08:00:00.000Z')
  })

  it('rejects invalid local dates and time zones', () => {
    expect(() => zonedLocalToUtc('2026-02-30T10:00', 'Europe/Prague')).toThrow('invalid')
    expect(() => zonedLocalToUtc('2026-01-01T10:00', 'Invalid/Zone')).toThrow()
  })
})
