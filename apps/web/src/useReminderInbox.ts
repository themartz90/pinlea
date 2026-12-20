import { useEffect, useRef, useState } from 'react'
import type { InboxNotification } from '@openkeep/contracts'
import { listNotificationsRequest } from './api'
import { hasDevicePush } from './devicePush'

export function useReminderInbox(accountId: string, inboxOpen: boolean) {
  const [notifications, setNotifications] = useState<InboxNotification[]>([])
  const [inboxError, setInboxError] = useState('')
  const previous = useRef<{ accountId: string; ids: Set<string> } | null>(null)

  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    if (previous.current?.accountId !== accountId) setNotifications([])

    async function poll() {
      try {
        const permitted = typeof Notification !== 'undefined' && Notification.permission === 'granted'
        if (!inboxOpen && !permitted) return
        const inbox = await listNotificationsRequest()
        if (!active) return
        setNotifications(inbox.notifications)
        setInboxError('')
        const known = previous.current
        previous.current = { accountId, ids: new Set(inbox.notifications.map(item => item.id)) }
        if (!permitted || known?.accountId !== accountId) return
        const fresh = inbox.notifications.filter(item => !item.readAt && !known.ids.has(item.id))
        if (!fresh.length) return
        const registration = await navigator.serviceWorker?.getRegistration().catch(() => undefined)
        if (await hasDevicePush(accountId, registration)) return
        for (const item of fresh) {
          if (!active) return
          const options = {
            body: 'You have a reminder in Pinlea.',
            data: { url: '/reminders' },
            tag: `openkeep-${item.reminderId}-${item.occurrenceAt}`
          }
          // Use the push occurrence tag so multiple tabs and foreground delivery share one notification.
          try {
            if (registration?.active) await registration.showNotification('Pinlea reminder', options)
            else new Notification('Pinlea reminder', options)
          } catch { /* The browser may revoke permission or suspend notifications. */ }
        }
      } catch (cause) {
        if (active) setInboxError(cause instanceof Error ? cause.message : 'Notifications could not be loaded.')
      } finally {
        if (active) timer = setTimeout(poll, 15_000)
      }
    }
    void poll()
    return () => { active = false; clearTimeout(timer) }
  }, [accountId, inboxOpen])

  return { notifications, setNotifications, inboxError }
}
