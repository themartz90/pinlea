import { useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react'
import type { DrawingDocument, DrawingPoint, DrawingStroke } from '@openkeep/content'
import { accountResourceUrl } from './identity'

type Tool = 'pen' | 'marker' | 'highlighter' | 'eraser' | 'select'

export function DrawingCanvas({ value, onChange, canvasRef, disabled = false }: {
  value: DrawingDocument
  onChange: (value: DrawingDocument) => void
  canvasRef: RefObject<HTMLCanvasElement | null>
  disabled?: boolean
}) {
  const internalCanvas = useRef<HTMLCanvasElement | null>(null)
  const currentStroke = useRef<DrawingStroke | null>(null)
  const moving = useRef<{ start: DrawingPoint; last: DrawingPoint; original: DrawingDocument; strokeId: string } | null>(null)
  const history = useRef<DrawingDocument[]>([])
  const future = useRef<DrawingDocument[]>([])
  const [tool, setTool] = useState<Tool>('pen')
  const [color, setColor] = useState('#355f39')
  const [size, setSize] = useState(4)
  const [guides, setGuides] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [background, setBackground] = useState<HTMLImageElement | null>(null)

  function setCanvas(element: HTMLCanvasElement | null) {
    internalCanvas.current = element
    if (canvasRef) canvasRef.current = element
  }

  useEffect(() => {
    setBackground(null)
    if (!value.backgroundAttachmentId) {
      return
    }
    const image = new Image()
    image.onload = () => setBackground(image)
    image.src = accountResourceUrl(`/api/v1/attachments/${value.backgroundAttachmentId}`)
    return () => { image.onload = null }
  }, [value.backgroundAttachmentId])

  function redraw() {
    const canvas = internalCanvas.current
    if (!canvas) return
    const context = canvas.getContext('2d')!
    context.clearRect(0, 0, 640, 480)
    if (background) context.drawImage(background, 0, 0, 640, 480)
    if (guides) {
      context.strokeStyle = '#8a93870f'
      context.lineWidth = 1
      for (let x = 0; x <= 640; x += 32) {
        context.beginPath(); context.moveTo(x, 0); context.lineTo(x, 480); context.stroke()
      }
      for (let y = 0; y <= 480; y += 32) {
        context.beginPath(); context.moveTo(0, y); context.lineTo(640, y); context.stroke()
      }
    }
    for (const stroke of value.strokes) drawStroke(context, stroke, stroke.id === selected)
  }

  useEffect(() => {
    redraw()
  }, [value, background, guides, selected])


  function point(event: PointerEvent<HTMLCanvasElement>): DrawingPoint {
    const bounds = event.currentTarget.getBoundingClientRect()
    return {
      x: Math.max(0, Math.min(640, (event.clientX - bounds.left) * 640 / bounds.width)),
      y: Math.max(0, Math.min(480, (event.clientY - bounds.top) * 480 / bounds.height)),
      ...(event.pressure ? { pressure: event.pressure } : {})
    }
  }

  function hitStroke(target: DrawingPoint) {
    let hit: string | null = null
    for (const stroke of value.strokes) {
      if (stroke.points.some((point, index) => {
        const start = stroke.points[index - 1] ?? point
        const dx = point.x - start.x
        const dy = point.y - start.y
        const lengthSquared = dx * dx + dy * dy
        const t = lengthSquared ? Math.max(0, Math.min(1, ((target.x - start.x) * dx + (target.y - start.y) * dy) / lengthSquared)) : 0
        return Math.hypot(target.x - (start.x + t * dx), target.y - (start.y + t * dy)) <= Math.max(10, stroke.size)
      })) hit = stroke.id
    }
    return hit
  }

  function commit(next: DrawingDocument) {
    if (disabled) return
    history.current.push(value)
    future.current = []
    onChange(next)
  }

  function pointerDown(event: PointerEvent<HTMLCanvasElement>) {
    if (disabled || (event.pointerType === 'mouse' && event.button !== 0)) return
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Synthetic test events may not have an active pointer to capture.
    }
    const start = point(event)
    if (tool === 'select') {
      const hit = hitStroke(start)
      setSelected(hit)
      moving.current = hit ? { start, last: start, original: value, strokeId: hit } : null
      return
    }
    if (tool === 'eraser') {
      const hit = hitStroke(start)
      if (hit) commit({ ...value, strokes: value.strokes.filter((stroke) => stroke.id !== hit) })
      return
    }
    currentStroke.current = {
      id: crypto.randomUUID(), tool, color, size: tool === 'highlighter' ? Math.max(size, 14) : size,
      points: [start]
    }
  }

  function pointerMove(event: PointerEvent<HTMLCanvasElement>) {
    if (disabled) return
    const nextPoint = point(event)
    if (currentStroke.current) {
      currentStroke.current.points.push(nextPoint)
      const context = event.currentTarget.getContext('2d')!
      drawStroke(context, { ...currentStroke.current, points: currentStroke.current.points.slice(-2) })
    } else if (moving.current) {
      const original = moving.current.original
      const dx = nextPoint.x - moving.current.start.x
      const dy = nextPoint.y - moving.current.start.y
      moving.current.last = nextPoint
      onChange({
        ...original,
        strokes: original.strokes.map((stroke) => stroke.id === moving.current!.strokeId ? {
          ...stroke,
          points: stroke.points.map((point) => ({
            ...point,
            x: Math.max(0, Math.min(640, point.x + dx)),
            y: Math.max(0, Math.min(480, point.y + dy))
          }))
        } : stroke)
      })
    }
  }

  function pointerUp() {
    if (disabled) { currentStroke.current = null; moving.current = null; return }
    if (currentStroke.current) {
      commit({ ...value, strokes: [...value.strokes, currentStroke.current] })
      currentStroke.current = null
    }
    if (moving.current && (moving.current.last.x !== moving.current.start.x || moving.current.last.y !== moving.current.start.y)) {
      history.current.push(moving.current.original)
      future.current = []
    }
    moving.current = null
  }

  function pointerCancel() {
    const hadStroke = Boolean(currentStroke.current)
    currentStroke.current = null
    if (moving.current) {
      const { start, last, original } = moving.current
      moving.current = null
      if (!disabled && (last.x !== start.x || last.y !== start.y)) onChange(original)
    }
    if (hadStroke) redraw()
  }

  function undo() {
    if (disabled) return
    const previous = history.current.pop()
    if (!previous) return
    future.current.push(value)
    onChange(previous)
  }

  function redo() {
    if (disabled) return
    const next = future.current.pop()
    if (!next) return
    history.current.push(value)
    onChange(next)
  }

  function moveSelected(dx: number, dy: number) {
    if (!selected) return
    commit({
      ...value,
      strokes: value.strokes.map((stroke) => stroke.id === selected ? {
        ...stroke,
        points: stroke.points.map((point) => ({
          ...point, x: Math.max(0, Math.min(640, point.x + dx)), y: Math.max(0, Math.min(480, point.y + dy))
        }))
      } : stroke)
    })
  }

  return (
    <div className="drawing-editor">
      <div className="drawing-tools" role="toolbar" aria-label="Drawing tools">
        {(['pen', 'marker', 'highlighter', 'eraser', 'select'] as const).map((option) => <button key={option} type="button"
          aria-pressed={tool === option} onClick={() => setTool(option)}>{option[0]!.toUpperCase() + option.slice(1)}</button>)}
        <label>Color<input type="color" value={color} onChange={(event) => setColor(event.target.value)} /></label>
        <label>Size<input type="range" min={1} max={32} value={size} onChange={(event) => setSize(Number(event.target.value))} /></label>
        <button type="button" onClick={undo}>Undo</button><button type="button" onClick={redo}>Redo</button>
        <button type="button" aria-pressed={guides} onClick={() => setGuides(!guides)}>Guides</button>
        <button type="button" disabled={!selected} onClick={() => {
          if (selected) commit({ ...value, strokes: value.strokes.filter((stroke) => stroke.id !== selected) })
          setSelected(null)
        }}>Delete selected</button>
      </div>
      <canvas ref={(element) => {
        setCanvas(element)
      }} width={640} height={480} tabIndex={disabled ? -1 : 0} aria-label="Drawing canvas" aria-disabled={disabled}
        onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={pointerCancel}
        onKeyDown={(event) => {
          if (disabled || !selected) return
          if (event.key === 'Delete') {
            event.preventDefault()
            commit({ ...value, strokes: value.strokes.filter((stroke) => stroke.id !== selected) })
            setSelected(null)
            return
          }
          const nudges: Record<string, [number, number]> = {
            ArrowLeft: [-1, 0],
            ArrowRight: [1, 0],
            ArrowUp: [0, -1],
            ArrowDown: [0, 1]
          }
          const delta = nudges[event.key]
          if (delta) {
            event.preventDefault()
            moveSelected(delta[0], delta[1])
          }
        }} />
    </div>
  )
}

function drawStroke(context: CanvasRenderingContext2D, stroke: DrawingStroke, highlighted = false) {
    if (!stroke.points.length) return
    context.save()
    context.globalAlpha = stroke.tool === 'highlighter' ? 0.35 : 1
    context.strokeStyle = stroke.color
    context.lineWidth = stroke.size
    context.lineCap = 'round'
    context.lineJoin = 'round'
    context.beginPath()
    const first = stroke.points[0]!
    context.moveTo(first.x, first.y)
    if (stroke.points.length === 1) context.lineTo(first.x + 0.1, first.y + 0.1)
    for (const point of stroke.points.slice(1)) context.lineTo(point.x, point.y)
    context.stroke()
    if (highlighted) {
      context.globalAlpha = 1
      context.strokeStyle = '#4c78a8'
      context.lineWidth = 1
      for (const point of stroke.points) context.strokeRect(point.x - 4, point.y - 4, 8, 8)
    }
    context.restore()
  }


export async function renderDrawingPreview(value: DrawingDocument) {
  const canvas = document.createElement('canvas')
  canvas.width = value.width; canvas.height = value.height
  const context = canvas.getContext('2d')!
  if (value.backgroundAttachmentId) {
    const image = new Image()
    image.src = accountResourceUrl(`/api/v1/attachments/${value.backgroundAttachmentId}`)
    await image.decode()
    context.drawImage(image, 0, 0, value.width, value.height)
  }
  for (const stroke of value.strokes) drawStroke(context, stroke)
  return canvas
}
