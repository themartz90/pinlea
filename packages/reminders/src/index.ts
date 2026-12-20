export type Recurrence = {
  frequency: 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'yearly'
  interval: number
}

type LocalParts = { year: number; month: number; day: number; hour: number; minute: number }

export function parseLocalDateTime(value: string): LocalParts {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value)
  if (!match) throw new Error('Use a local date and time in YYYY-MM-DDTHH:mm format.')
  const parts = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]), hour: Number(match[4]), minute: Number(match[5]) }
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute))
  if (date.getUTCFullYear() !== parts.year || date.getUTCMonth() + 1 !== parts.month || date.getUTCDate() !== parts.day || parts.hour > 23 || parts.minute > 59) {
    throw new Error('The local date or time is invalid.')
  }
  return parts
}

function localValue(parts: LocalParts) {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute)
}

function partsAt(date: Date, timeZone: string): LocalParts {
  const formatted = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date)
  const values = Object.fromEntries(formatted.map((part) => [part.type, part.value]))
  return { year: Number(values.year), month: Number(values.month), day: Number(values.day), hour: Number(values.hour), minute: Number(values.minute) }
}

function offsetAt(date: Date, timeZone: string) {
  return localValue(partsAt(date, timeZone)) - Math.floor(date.getTime() / 60_000) * 60_000
}

export function zonedLocalToUtc(local: string, timeZone: string) {
  const target = localValue(parseLocalDateTime(local))
  const probes = [-2, 0, 2].map((days) => new Date(target + days * 86_400_000))
  const candidates = probes.map((probe) => new Date(target - offsetAt(probe, timeZone)))
  const valid = candidates.filter((candidate) => localValue(partsAt(candidate, timeZone)) === target).sort((a, b) => a.getTime() - b.getTime())
  if (valid[0]) return valid[0]
  const later = candidates.filter((candidate) => localValue(partsAt(candidate, timeZone)) > target).sort((a, b) => a.getTime() - b.getTime())
  if (later[0]) return later[0]
  throw new Error('The selected time zone cannot represent this local time.')
}

function formatLocal(parts: LocalParts) {
  return `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}T${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`
}

function addCalendar(local: string, recurrence: Recurrence, occurrence: number) {
  const parts = parseLocalDateTime(local)
  const interval = recurrence.interval * occurrence
  let year = parts.year
  let month = parts.month - 1
  let day = parts.day
  if (recurrence.frequency === 'daily') day += interval
  if (recurrence.frequency === 'weekdays') {
    // Treat a weekend anchor as the preceding Friday, then add business days.
    const weekday = new Date(Date.UTC(year, month, day)).getUTCDay()
    if (weekday === 0) day -= 2
    if (weekday === 6) day -= 1
    day += Math.floor(interval / 5) * 7
    let advanced = 0
    while (advanced < interval % 5) {
      day += 1
      if (![0, 6].includes(new Date(Date.UTC(year, month, day)).getUTCDay())) advanced += 1
    }
  }
  if (recurrence.frequency === 'weekly') day += 7 * interval
  if (recurrence.frequency === 'monthly' || recurrence.frequency === 'yearly') {
    if (recurrence.frequency === 'monthly') month += interval
    else year += interval
    // Sequential recurrence keeps any earlier month-end clamp. The Gregorian
    // pattern repeats within 4800 months or 400 years, regardless of schedule age.
    const cycle = recurrence.frequency === 'monthly' ? 4800 : 400
    for (let index = 1; index <= Math.min(occurrence, cycle) && day > 28; index++) {
      const targetMonth = parts.month - 1 + (recurrence.frequency === 'monthly' ? recurrence.interval * index : 0)
      const targetYear = parts.year + (recurrence.frequency === 'yearly' ? recurrence.interval * index : 0)
      day = Math.min(day, new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate())
    }
    const normalized = new Date(Date.UTC(year, month, day, parts.hour, parts.minute))
    year = normalized.getUTCFullYear(); month = normalized.getUTCMonth()
  } else {
    const normalized = new Date(Date.UTC(year, month, day, parts.hour, parts.minute))
    year = normalized.getUTCFullYear()
    month = normalized.getUTCMonth()
    day = normalized.getUTCDate()
  }
  return year <= 9999 ? formatLocal({ ...parts, year, month: month + 1, day }) : null
}

export function nextRecurrence(local: string, recurrence: Recurrence, timeZone: string, after: Date) {
  if (!Number.isInteger(recurrence.interval) || recurrence.interval < 1 || recurrence.interval > 365
    || !['daily', 'weekdays', 'weekly', 'monthly', 'yearly'].includes(recurrence.frequency) || !Number.isFinite(after.getTime())) throw new Error('The recurrence is invalid.')
  const at = (index: number) => {
    const value = addCalendar(local, recurrence, index)
    return value ? { localDateTime: value, nextAt: zonedLocalToUtc(value, timeZone) } : null
  }
  let high = 1
  while ((at(high)?.nextAt.getTime() ?? Infinity) <= after.getTime()) high *= 2
  let low = 1
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if ((at(middle)?.nextAt.getTime() ?? Infinity) > after.getTime()) high = middle
    else low = middle + 1
  }
  const next = at(low)
  if (!next) throw new Error('The next recurrence is outside the supported calendar.')
  return next
}
