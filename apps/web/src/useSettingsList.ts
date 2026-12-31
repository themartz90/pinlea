import { useCallback, useEffect, useRef, useState } from 'react'

// Keep load errors separate from action errors and ignore replies from an older refresh.
export function useSettingsList<T>(load: () => Promise<T[]>) {
  const [items, setItems] = useState<T[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const version = useRef(0)
  const refresh = useCallback(async () => {
    const request = ++version.current
    setLoading(true)
    setError('')
    try {
      const result = await load()
      if (request === version.current) setItems(result)
    } catch (cause) {
      if (request === version.current) setError(cause instanceof Error ? cause.message : 'Could not load this list.')
    } finally {
      if (request === version.current) setLoading(false)
    }
  }, [load])

  useEffect(() => {
    void refresh()
    return () => { version.current++ }
  }, [refresh])

  return { items, setItems, loading, error, refresh }
}
