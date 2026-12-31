import { useRef, useState } from 'react'
import type { Preferences, User } from '@openkeep/contracts'
import { ApiError, getMe, updatePreferences } from './api'
import { accountChangedError, assertAccountBinding, cacheUser, currentAccountBinding } from './identity'

type Preference = 'theme' | 'sort' | 'checklistNewItem' | 'checklistMoveChecked' | 'linkPreviews'

export function usePreferences(user: User, initiallyCached: boolean) {
  const [account, setAccount] = useState(user)
  const [cached, setCached] = useState(initiallyCached)
  const [pending, setPending] = useState<Partial<Preferences>>({})
  const [errors, setErrors] = useState<Partial<Record<Preference, string>>>({})
  const latest = useRef(user)
  const writes = useRef(Promise.resolve())

  function updateAccount(next: User) {
    const previous = latest.current
    if (previous.id !== next.id) throw accountChangedError()
    // A profile response can arrive after a newer preferences response.
    const current = next.preferencesRevision < previous.preferencesRevision
      ? { ...next, preferences: previous.preferences, preferencesRevision: previous.preferencesRevision }
      : next
    latest.current = current
    setAccount(current)
    setCached(cacheUser(current))
  }

  function applyPreferences({ id, preferences, preferencesRevision }: User) {
    updateAccount({ ...latest.current, id, preferences, preferencesRevision })
  }

  function change<K extends Preference>(key: K, value: NonNullable<Preferences[K]>) {
    const binding = currentAccountBinding()
    setPending(previous => ({ ...previous, [key]: value }))
    setErrors(previous => ({ ...previous, [key]: undefined }))
    // The API replaces all preferences at one revision. Start each change from the last acknowledgement.
    writes.current = writes.current.then(async () => {
      try {
        assertAccountBinding(binding)
        const base = latest.current
        const result = await updatePreferences(base, { ...base.preferences, [key]: value })
        applyPreferences(result.user)
      } catch (cause) {
        let message = 'Could not save this setting. Check your connection and try again.'
        if (cause instanceof ApiError && cause.status === 412) {
          try {
            assertAccountBinding(binding)
            applyPreferences((await getMe()).user)
            message = 'Settings changed on another device. Review the current settings and try again.'
          } catch { message = 'Settings changed. Reload Pinlea before trying again.' }
        } else if (cause instanceof ApiError) message = cause.message
        setErrors(previous => ({ ...previous, [key]: message }))
      } finally {
        setPending(previous => {
          const next = { ...previous }
          delete next[key]
          return next
        })
      }
    })
  }

  return { account, cached, updateAccount, values: { ...account.preferences, ...pending }, pending, errors, change }
}

export type PreferenceControls = ReturnType<typeof usePreferences>
