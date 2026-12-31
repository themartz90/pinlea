import { useEffect, useRef, useState } from 'react'
import type { InboxNotification, Reminder } from '@openkeep/contracts'
import { closeReminderRequest, getCapabilities, listRemindersRequest, snoozeReminderRequest, subscribePushRequest, updateNotificationRequest } from './api'
import type { useReminderInbox } from './useReminderInbox'
import { rememberDevicePush } from './devicePush'

function pushKey(value: string) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=')
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0))
}

export function RemindersPanel({ accountId, notifications, updateInbox, inboxError, inboxLoading }: ReturnType<typeof useReminderInbox> & { accountId: string }) {
  const [reminders, setReminders] = useState<Reminder[]>([])
  const [loading, setLoading] = useState(true)
  const [listError, setListError] = useState('')
  const [inboxActions, setInboxActions] = useState<Record<string, { pending: boolean; error?: string }>>({})
  const [rowActions, setRowActions] = useState<Record<string, { pending: boolean; error?: string }>>({})
  const listVersion = useRef(0)
  const [pushEnabled, setPushEnabled] = useState(false)
  const [publicKey, setPublicKey] = useState<string | null>(null)
  const [message, setMessage] = useState('')

  useEffect(() => {
    let active = true
    let fetching = false
    const load = async () => {
      if (fetching) return
      fetching = true
      const version = listVersion.current
      try {
        const upcoming = await listRemindersRequest(false)
        if (!active || version !== listVersion.current) return
        setReminders(upcoming.reminders)
        setListError('')
      } catch (cause) {
        if (active && version === listVersion.current) setListError(cause instanceof Error ? cause.message : 'Reminders could not be loaded.')
      } finally {
        fetching = false
        if (active) setLoading(false)
      }
    }
    void getCapabilities().then((capabilities) => {
      if (!active) return
      setPushEnabled(capabilities.push.enabled)
      setPublicKey(capabilities.push.publicKey)
    }).catch(() => {})
    void load()
    const timer = setInterval(() => void load(), 15_000)
    return () => { active = false; clearInterval(timer) }
  }, [])

  async function reminderAction(reminder: Reminder, action: 'snooze' | 'complete') {
    if (rowActions[reminder.id]?.pending) return
    setRowActions(current => ({ ...current, [reminder.id]: { ...current[reminder.id], pending: true } }))
    try {
      const updated = action === 'snooze'
        ? await snoozeReminderRequest(reminder.id, reminder.revision)
        : await closeReminderRequest(reminder.id, reminder.revision, 'completed')
      listVersion.current++
      setReminders(current => current.flatMap(item => {
        if (item.id !== reminder.id || item.revision > updated.revision) return [item]
        return action === 'complete' ? [] : [{ ...item, ...updated }]
      }))
      setRowActions(current => {
        const remaining = { ...current }
        delete remaining[reminder.id]
        return remaining
      })
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : 'The reminder could not be updated.'
      setRowActions(current => ({ ...current, [reminder.id]: { pending: false, error } }))
    }
  }

  async function enableNotifications() {
    setMessage('')
    try {
      if (typeof Notification === 'undefined') throw new Error('This browser does not support Pinlea notifications. The in-app inbox still works.')
      const permission = await Notification.requestPermission()
      if (permission !== 'granted') throw new Error('Notification permission was denied. You can use the in-app inbox instead.')
      if (import.meta.env.PROD && pushEnabled && publicKey && 'serviceWorker' in navigator && 'PushManager' in window) {
        await navigator.serviceWorker.register('/sw.js')
        const registration = await navigator.serviceWorker.ready
        const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: pushKey(publicKey) })
        const json = subscription.toJSON()
        if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) throw new Error('The browser returned an incomplete push subscription.')
        const saved = await subscribePushRequest({ endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth }, userAgent: navigator.userAgent })
        await rememberDevicePush(accountId, saved.id, json.endpoint)
        setMessage('Browser and push notifications are enabled on this device.')
      } else {
        setMessage('Browser notifications are enabled while Pinlea is open. The in-app inbox remains available.')
      }
    } catch (cause) { setMessage(cause instanceof Error ? cause.message : 'Notifications could not be enabled.') }
  }

  async function inboxAction(notification: InboxNotification, action: 'read' | 'dismiss') {
    if (inboxActions[notification.id]?.pending) return
    setInboxActions(current => ({ ...current, [notification.id]: { pending: true } }))
    try {
      const updated = await updateNotificationRequest(notification.id, action)
      updateInbox(current => current.flatMap(item => {
        if (item.id !== notification.id) return [item]
        return action === 'dismiss' ? [] : [updated]
      }))
      setInboxActions(current => {
        const remaining = { ...current }
        delete remaining[notification.id]
        return remaining
      })
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : 'The notification could not be updated.'
      setInboxActions(current => ({ ...current, [notification.id]: { pending: false, error } }))
    }
  }

  return <div className="reminders-page workspace-page">
    <h1>Reminders</h1>
    {message && <p role="status">{message}</p>}
    <section><h2>Upcoming</h2>
      {listError && <p className="error" role="alert">{listError}</p>}
      {loading && <p>Loading reminders…</p>}
      {!loading && !listError && !reminders.length && <p>No upcoming reminders.</p>}
      {reminders.map((reminder) => <article className="reminder-row" key={reminder.id}>
      <div><strong>{reminder.noteTitle ?? 'Note'}</strong><p>{new Date(reminder.nextAt).toLocaleString(undefined, { timeZone: reminder.timeZone })} · {reminder.timeZone}{reminder.recurrence ? ` · ${reminder.recurrence.frequency}` : ''}</p>
        {rowActions[reminder.id]?.error && <p role="status">{rowActions[reminder.id]?.error}</p>}
      </div>
      <button type="button" disabled={rowActions[reminder.id]?.pending} onClick={() => void reminderAction(reminder, 'snooze')}>Snooze 10 minutes</button>
      <button type="button" disabled={rowActions[reminder.id]?.pending} onClick={() => void reminderAction(reminder, 'complete')}>Complete</button>
    </article>)}</section>
    <section><h2>Notifications</h2>
      {inboxError && <p className="error" role="alert">{inboxError}</p>}
      {inboxLoading && <p>Loading notifications…</p>}
      {!inboxLoading && !inboxError && !notifications.length && <p>No notifications.</p>}
      {notifications.map((notification) => <article className="notification-row" key={notification.id}>
      <div><strong>{notification.title || 'Pinlea reminder'}</strong><p>{new Date(notification.occurrenceAt).toLocaleString()}{notification.readAt ? ' · Read' : ' · Unread'}</p>
        {inboxActions[notification.id]?.error && <p className="error" role="alert">{inboxActions[notification.id]?.error}</p>}
      </div>
      {!notification.readAt && <button type="button" disabled={inboxActions[notification.id]?.pending} onClick={() => void inboxAction(notification, 'read')}>Mark read</button>}
      <button type="button" disabled={inboxActions[notification.id]?.pending} onClick={() => void inboxAction(notification, 'dismiss')}>Dismiss</button>
    </article>)}</section>
    <section><h2>Browser notifications</h2>
      <p>{pushEnabled ? 'Enable notifications to see reminders on this device.' : 'With browser notifications enabled, reminders can appear while Pinlea is open. You can also find them in the inbox above.'}</p>
      <button type="button" onClick={() => void enableNotifications()}>Enable notifications</button>
    </section>
  </div>
}
