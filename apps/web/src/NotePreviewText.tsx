import { useLayoutEffect, useRef, useState } from 'react'

export function NotePreviewText({ text, truncated, aligned }: { text: string; truncated: boolean; aligned: boolean }) {
  const content = useRef<HTMLSpanElement>(null)
  const [clipped, setClipped] = useState(false)
  const [capacity, setCapacity] = useState(0)
  useLayoutEffect(() => {
    const element = content.current!
    const box = element.parentElement!
    const measure = () => {
      if (!aligned) {
        setClipped(element.scrollHeight > element.clientHeight + 1)
        return
      }
      // Measure the full slot, independent of whether the last line says "Read more".
      const lineHeight = parseFloat(getComputedStyle(element).lineHeight)
      const available = Math.floor((box.getBoundingClientRect().height + 0.1) / lineHeight)
      const overflow = element.scrollHeight > available * lineHeight + 1
      setClipped(overflow)
      setCapacity(available)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    if (aligned) observer.observe(box)
    measure()
    return () => observer.disconnect()
  }, [text, aligned])
  const more = (truncated || clipped) && (!aligned || capacity > 1)
  const lines = capacity - (more ? 1 : 0)
  return <span className="card-preview">
    <span ref={content} className="card-text" style={aligned ? { maxHeight: `${lines}lh`, WebkitLineClamp: lines || 'unset' } : undefined}>{text}</span>
    {more && <span className="preview-more">Read more…</span>}
  </span>
}
