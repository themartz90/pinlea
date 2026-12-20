import { useLayoutEffect, useRef, useState } from 'react'

export function NotePreviewText({ text, truncated }: { text: string; truncated: boolean }) {
  const content = useRef<HTMLSpanElement>(null)
  const [clipped, setClipped] = useState(false)
  useLayoutEffect(() => {
    const element = content.current!
    const measure = () => setClipped(element.scrollHeight > element.clientHeight + 1)
    const observer = new ResizeObserver(measure)
    observer.observe(element); measure()
    return () => observer.disconnect()
  }, [text])
  return <><span ref={content} className="card-text">{text}</span>{(truncated || clipped) && <span className="preview-more">Read more…</span>}</>
}
