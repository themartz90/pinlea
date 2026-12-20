export type InstallPromptEvent = Event & {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: string }>
}

let deferredPrompt: InstallPromptEvent | null = null
const listeners = new Set<(prompt: InstallPromptEvent | null) => void>()

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault()
    deferredPrompt = event as InstallPromptEvent
    for (const listener of listeners) listener(deferredPrompt)
  })
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null
    for (const listener of listeners) listener(null)
  })
}

export function getInstallPrompt() {
  return deferredPrompt
}

export function clearInstallPrompt() {
  deferredPrompt = null
  for (const listener of listeners) listener(null)
}

export function subscribeInstallPrompt(listener: (prompt: InstallPromptEvent | null) => void) {
  listeners.add(listener)
  listener(deferredPrompt)
  return () => { listeners.delete(listener) }
}
