import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './styles.css'
import { confirmUpdate, hasPreparedUpdate, prepareUpdate, releaseUpdate } from './updateSafety'

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  let reloading = false
  let reloadPending = false
  let hadController = Boolean(navigator.serviceWorker.controller)
  const blocked = () => window.dispatchEvent(new Event('openkeep-update-blocked'))
  const announce = () => window.dispatchEvent(new Event('openkeep-update-ready'))
  async function reloadSafely() {
    if (reloading) return
    if (hasPreparedUpdate() || await prepareUpdate('controller-change')) {
      reloading = true
      window.location.reload()
    } else { reloadPending = true; announce(); blocked() }
  }
  navigator.serviceWorker.addEventListener('message', (event) => {
    const { type, requestId } = event.data ?? {}
    if (typeof requestId !== 'string') return
    if (type === 'release-openkeep-update') { releaseUpdate(requestId); return }
    if (type === 'prepare-openkeep-update' || type === 'confirm-openkeep-update') {
      const check = type === 'prepare-openkeep-update' ? prepareUpdate : confirmUpdate
      void check(requestId).then((ready) => event.ports[0]?.postMessage({ ready }))
    }
  })
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) { hadController = true; return }
    void reloadSafely()
  })
  void navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).then((registration) => {
    if (registration.waiting && navigator.serviceWorker.controller) announce()
    registration.addEventListener('updatefound', () => {
      const installing = registration.installing
      installing?.addEventListener('statechange', () => {
        if (installing.state === 'installed' && navigator.serviceWorker.controller) announce()
      })
    })
    window.addEventListener('openkeep-activate-update', () => {
      if (reloadPending) { void reloadSafely(); return }
      if (!registration.waiting) { blocked(); return }
      const channel = new MessageChannel()
      const timer = setTimeout(() => { channel.port1.close(); blocked() }, 28000)
      channel.port1.onmessage = (event) => {
        clearTimeout(timer); channel.port1.close()
        if (event.data?.ready !== true) blocked()
      }
      registration.waiting.postMessage({ type: 'activate-openkeep-update' }, [channel.port2])
    })
  }).catch(() => {})
}

createRoot(document.getElementById('root')!).render(
  <StrictMode><App /></StrictMode>
)
