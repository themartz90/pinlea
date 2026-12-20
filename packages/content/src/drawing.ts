import { UnsupportedContentError } from './document'

export type DrawingPoint = { x: number; y: number; pressure?: number }
export type DrawingStroke = {
  id: string
  tool: 'pen' | 'marker' | 'highlighter'
  color: string
  size: number
  points: DrawingPoint[]
}
export type DrawingDocument = {
  version: 1
  width: 640
  height: 480
  backgroundAttachmentId: string | null
  previewAttachmentId?: string | null
  strokes: DrawingStroke[]
}

export function emptyDrawing(): DrawingDocument {
  return { version: 1, width: 640, height: 480, backgroundAttachmentId: null, strokes: [] }
}

export function validateDrawing(document: DrawingDocument) {
  if (document.version !== 1 || document.width !== 640 || document.height !== 480) {
    throw new UnsupportedContentError('drawing version 1 uses a 640 by 480 canvas')
  }
  if (document.backgroundAttachmentId !== null && typeof document.backgroundAttachmentId !== 'string') {
    throw new UnsupportedContentError('drawing background must reference an attachment')
  }
  if (document.previewAttachmentId != null && typeof document.previewAttachmentId !== 'string') {
    throw new UnsupportedContentError('drawing preview must reference an attachment')
  }
  if (document.strokes.length > 1000) throw new UnsupportedContentError('a drawing can contain at most 1000 strokes')
  const ids = new Set<string>()
  for (const stroke of document.strokes) {
    if (!stroke.id || ids.has(stroke.id) || !['pen', 'marker', 'highlighter'].includes(stroke.tool)) {
      throw new UnsupportedContentError('drawing strokes need unique IDs and supported tools')
    }
    ids.add(stroke.id)
    if (!/^#[0-9a-fA-F]{6}$/.test(stroke.color) || stroke.size < 1 || stroke.size > 64 || stroke.points.length > 10000) {
      throw new UnsupportedContentError('drawing stroke color, size, or point count is invalid')
    }
    for (const point of stroke.points) {
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || point.x < 0 || point.y < 0 || point.x > 640 || point.y > 480) {
        throw new UnsupportedContentError('drawing points must stay within the canvas')
      }
      if (point.pressure !== undefined && (!Number.isFinite(point.pressure) || point.pressure < 0 || point.pressure > 1)) {
        throw new UnsupportedContentError('drawing pressure must be between 0 and 1')
      }
    }
  }
  return document
}
