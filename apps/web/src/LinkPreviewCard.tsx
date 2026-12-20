import { useEffect, useRef, useState } from 'react'
import { singlePreviewUrl, type LinkPreview } from '@openkeep/contracts'
import { api } from './api'
import { accountResourceUrl } from './identity'
import { IconExternalLink } from './icons'

let active = 0
const waiting: Array<() => void> = []
async function limited<T>(work: () => Promise<T>): Promise<T> {
  while (active >= 2) await new Promise<void>(resolve => waiting.push(resolve))
  active++
  try { return await work() } finally { active--; waiting.shift()?.() }
}
export function LinkPreviewCard({ noteId, url, revision }: { noteId: string; url: string; revision: number }) {
  const root = useRef<HTMLDivElement>(null)
  const readyKey = useRef<string | null>(null)
  const [visible, setVisible] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [preview, setPreview] = useState<LinkPreview | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) { setVisible(true); observer.disconnect() } })
    observer.observe(root.current!)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (!visible || revision < 1) return
    const canonical = singlePreviewUrl(url)
    const key = canonical ? `${noteId}:${canonical}` : null
    if (key && readyKey.current === key) return
    const controller = new AbortController()
    setPreview(null); setFailed(false)
    void limited(async () => {
      if (controller.signal.aborted) return
      const path = `/api/v1/notes/${encodeURIComponent(noteId)}/link-preview`
      let result = await api<{ preview: LinkPreview | null }>(path, { signal: controller.signal })
      if (!result.preview) result = await api<{ preview: LinkPreview }>(path, { method: 'POST', signal: controller.signal })
      if (!controller.signal.aborted && result.preview?.url === canonical) {
        if (result.preview.status === 'ready') readyKey.current = key
        setPreview(result.preview)
      }
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [visible, noteId, url, revision, attempt])
  return <div className="link-preview" ref={root}>
    {preview?.status === 'ready' ? <a href={url} target="_blank" rel="noopener noreferrer" className="link-preview-content" aria-label={`Open ${preview.title}`}>
      {preview.imageUrl && <img src={accountResourceUrl(preview.imageUrl)} alt="" loading="lazy" onError={event => { event.currentTarget.hidden = true }} />}
      <span className="link-preview-text"><strong>{preview.title}</strong><small>{preview.domain}</small></span>
      <IconExternalLink aria-hidden="true" className="link-preview-external" />
    </a> : <div className="link-preview-fallback"><a href={url} target="_blank" rel="noopener noreferrer">{new URL(url).hostname}</a>{failed && <button type="button" onClick={() => setAttempt(value => value + 1)}>Retry preview</button>}</div>}
  </div>
}
