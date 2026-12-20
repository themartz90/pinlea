import { useEffect, useId, useState } from 'react'
import type { Reminder } from '@openkeep/contracts'
import { closeReminderRequest, createReminderRequest, listRemindersRequest, snoozeReminderRequest, updateReminderRequest } from './api'
import './workspace-pages.css'

const timeZones = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.('timeZone')
  ?? ['UTC', 'Europe/Prague', 'Europe/London', 'America/New_York', 'America/Los_Angeles', 'Asia/Tokyo']

function wallClockNow(timeZone: string, now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(now)
    const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === type)?.value)
    const year = get('year')
    const month = get('month')
    const day = get('day')
    const hour = get('hour')
    const minute = get('minute')
    if ([year, month, day, hour, minute].every(Number.isFinite)) return { year, month, day, hour: hour % 24, minute }
  } catch {
    // Fall back to local browser time when the entered time zone is invalid.
  }
  return {
    year: now.getFullYear(),
    month: now.getMonth() + 1,
    day: now.getDate(),
    hour: now.getHours(),
    minute: now.getMinutes()
  }
}

function presetDateTime(preset: 'later-today' | 'tomorrow' | 'next-week', timeZone: string, now = new Date()) {
  const { year, month, day, hour, minute } = wallClockNow(timeZone, now)
  let addDays = 0
  let targetHour = 9
  let targetMinute = 0

  if (preset === 'later-today') {
    if (hour < 17) {
      targetHour = 18
    } else if (hour >= 22) {
      addDays = 1
    } else {
      const rounded = Math.ceil((hour * 60 + minute + 120) / 30) * 30
      if (rounded >= 24 * 60) {
        addDays = 1
      } else {
        targetHour = Math.floor(rounded / 60)
        targetMinute = rounded % 60
      }
    }
  } else if (preset === 'tomorrow') {
    addDays = 1
  } else {
    const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
    addDays = ((8 - dow) % 7) || 7
  }

  const targetDate = new Date(Date.UTC(year, month - 1, day + addDays))
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${targetDate.getUTCFullYear()}-${pad(targetDate.getUTCMonth() + 1)}-${pad(targetDate.getUTCDate())}T${pad(targetHour)}:${pad(targetMinute)}`
}

export function ReminderControls({ noteId, ready }: { noteId: string; ready: boolean }) {
  const tzListId = useId()
  const [reminder, setReminder] = useState<Reminder | null>(null)
  const [localDateTime, setLocalDateTime] = useState('')
  const [timeZone, setTimeZone] = useState(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  const [frequency, setFrequency] = useState('none')
  const [interval, setIntervalValue] = useState('1')
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    setLoadState('loading')
    setError('')
    if (!ready) return
    void listRemindersRequest(false, noteId).then(({ reminders }) => {
      if (!active) return
      setLoadState('ready')
      const existing = reminders.find((item) => item.noteId === noteId && ['scheduled', 'paused'].includes(item.status))
      if (!existing) return
      setReminder(existing)
      setLocalDateTime(existing.localDateTime)
      setTimeZone(existing.timeZone)
      setIntervalValue(String(existing.recurrence?.interval ?? 1))
      setFrequency(existing.recurrence?.frequency ?? 'none')
    }).catch(cause => {
      if (!active) return
      setLoadState('failed')
      setError(cause instanceof Error ? cause.message : 'Reminder could not be loaded.')
    })
    return () => { active = false }
  }, [noteId, loadAttempt, ready])

  const activeReminder = reminder && ['scheduled', 'paused'].includes(reminder.status) ? reminder : null
  const repeatInterval = Number(interval)
  const validInterval = frequency === 'none' || (Number.isInteger(repeatInterval) && repeatInterval >= 1 && repeatInterval <= 365)

  async function save() {
    if (!ready || loadState !== 'ready' || !validInterval) return
    setBusy(true)
    setError('')
    try {
      const recurrence = frequency === 'none' ? undefined : { frequency: frequency as 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'yearly', interval: repeatInterval }
      const input = { localDateTime, timeZone, ...(recurrence ? { recurrence } : {}) }
      const saved = activeReminder
        ? await updateReminderRequest(activeReminder.id, activeReminder.revision, input)
        : await createReminderRequest({ noteId, ...input })
      setReminder(saved)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The reminder could not be saved.')
    } finally { setBusy(false) }
  }

  async function action(kind: 'snooze' | 'completed' | 'cancelled') {
    if (!reminder) return
    setBusy(true)
    try {
      const updated = kind === 'snooze'
        ? await snoozeReminderRequest(reminder.id, reminder.revision)
        : await closeReminderRequest(reminder.id, reminder.revision, kind)
      setReminder(updated)
      setError('')
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'The reminder could not be updated.') }
    finally { setBusy(false) }
  }

  return <div className="reminder-controls">
    <h3>Reminder</h3>
    {!ready && <p role="status">Reminders become available after this note syncs.</p>}
    {ready && loadState === 'loading' && <p role="status">Loading reminder...</p>}
    {loadState === 'failed' && <button type="button" onClick={() => setLoadAttempt(current => current + 1)}>Retry loading reminder</button>}
    <fieldset disabled={(ready && loadState !== 'ready') || busy} className="editor-fields">
    <div className="reminder-presets" role="group" aria-label="Quick reminder presets">
      <button type="button" onClick={() => setLocalDateTime(presetDateTime('later-today', timeZone))}>Later today</button>
      <button type="button" onClick={() => setLocalDateTime(presetDateTime('tomorrow', timeZone))}>Tomorrow 9:00</button>
      <button type="button" onClick={() => setLocalDateTime(presetDateTime('next-week', timeZone))}>Next week</button>
    </div>
    <label>Date and time<input type="datetime-local" aria-label="Reminder date and time" required value={localDateTime} onChange={(event) => setLocalDateTime(event.target.value)} /></label>
    <label>Time zone<input aria-label="Reminder time zone" list={tzListId} value={timeZone} onChange={(event) => setTimeZone(event.target.value)} /></label>
    <datalist id={tzListId}>
      {timeZones.map((zone) => <option key={zone} value={zone} />)}
    </datalist>
    <label>Repeat<select aria-label="Reminder recurrence" value={frequency} onChange={(event) => setFrequency(event.target.value)}>
      <option value="none">Does not repeat</option><option value="daily">Daily</option><option value="weekdays">Weekdays</option>
      <option value="weekly">Weekly</option><option value="monthly">Monthly</option><option value="yearly">Yearly</option>
    </select></label>
    {frequency !== 'none' && <label>Repeat interval<input type="number" min={1} max={365} step={1} aria-label="Repeat interval" value={interval} onChange={event => setIntervalValue(event.target.value)} /></label>}
    <button type="button" disabled={loadState !== 'ready' || !validInterval || !ready || busy || !localDateTime || !timeZone} onClick={() => void save()}>{activeReminder ? 'Update reminder' : 'Set reminder'}</button>
    {reminder && <span role="status">{reminder.status}: {new Date(reminder.nextAt).toLocaleString(undefined, { timeZone: reminder.timeZone })} ({reminder.timeZone})</span>}
    {reminder && ['scheduled', 'paused'].includes(reminder.status) && <>
      <button type="button" disabled={busy} onClick={() => void action('snooze')}>Snooze 10 minutes</button>
      <button type="button" disabled={busy} onClick={() => void action('completed')}>Complete reminder</button>
      <button type="button" disabled={busy} onClick={() => void action('cancelled')}>Cancel reminder</button>
    </>}
    </fieldset>
    {error && <p className="error" role="alert">{error}</p>}
  </div>
}
