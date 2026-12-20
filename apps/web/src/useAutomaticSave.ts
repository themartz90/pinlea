import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AutomaticSave, AutomaticState, AutomaticValues } from './automaticSave'
import { registerUpdateGuard } from './updateSafety'

export function useAutomaticSave(create: () => AutomaticSave, values: AutomaticValues, enabled: boolean) {
  const [session] = useState(create)
  const [state, setState] = useState<AutomaticState>({ working: false, error: '', durable: true, base: session.base })
  const active = useRef(true)
  session.onChange = (next) => { if (active.current) setState(next) }
  const serialized = JSON.stringify(values)
  useLayoutEffect(() => { if (enabled) session.offer(values) }, [session, serialized, enabled])
  useEffect(() => session.watchBase(), [session, state.base?.id])
  useEffect(() => {
    active.current = true
    return () => { active.current = false; queueMicrotask(() => { if (!active.current) session.dispose() }) }
  }, [session])
  useEffect(() => registerUpdateGuard({ flush: () => session.flush(), blocked: () => !state.durable || state.working }), [session, state.durable, state.working])
  return { ...state, session, flush: () => session.flush(), retry: () => session.retry() }
}
