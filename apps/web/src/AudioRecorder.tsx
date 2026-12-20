import { useEffect, useRef, useState } from 'react'

export function AudioRecorder({ onFile, onCancel, onActivity }: {
  onFile: (file: File) => Promise<void>
  onCancel: () => void
  onActivity?: (active: boolean) => void
}) {
  const recorder = useRef<MediaRecorder | null>(null)
  const stream = useRef<MediaStream | null>(null)
  const chunks = useRef<Blob[]>([])
  const generation = useRef(0)
  const mounted = useRef(false)
  const [recording, setRecording] = useState(false)
  const [busy, setBusy] = useState(false)
  const [finalizing, setFinalizing] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      generation.current += 1
      stream.current?.getTracks().forEach((track) => track.stop())
      recorder.current = null
      stream.current = null
    }
  }, [])

  async function start() {
    const requestGeneration = ++generation.current
    setBusy(true)
    onActivity?.(true)
    setError('')
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
        throw new Error('Audio recording is not supported in this browser.')
      }
      const acquiredStream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (!mounted.current || requestGeneration !== generation.current) {
        acquiredStream.getTracks().forEach((track) => track.stop())
        return
      }
      stream.current = acquiredStream
      const mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']
        .find((type) => MediaRecorder.isTypeSupported(type) ?? false)
      if (!mimeType) throw new Error('No supported audio recording format was found.')
      const instance = new MediaRecorder(acquiredStream, { mimeType })
      chunks.current = []
      instance.addEventListener('dataavailable', (event) => {
        if (event.data.size > 0) chunks.current.push(event.data)
      })
      instance.addEventListener('stop', async () => {
        if (!mounted.current || requestGeneration !== generation.current) return
        setRecording(false)
        setFinalizing(true)
        setBusy(true)
        acquiredStream.getTracks().forEach((track) => track.stop())
        stream.current = null
        recorder.current = null
        const mediaType = mimeType.split(';')[0]!
        const extension = mediaType === 'audio/mp4' ? 'mp4' : mediaType === 'audio/ogg' ? 'ogg' : 'webm'
        const file = new File(chunks.current, `recording.${extension}`, { type: mediaType })
        try {
          await onFile(file)
        } catch (cause) {
          if (mounted.current && requestGeneration === generation.current) setError(cause instanceof Error ? cause.message : 'The audio upload failed.')
        } finally {
          if (mounted.current && requestGeneration === generation.current) { setBusy(false); setFinalizing(false); onActivity?.(false) }
        }
      })
      recorder.current = instance
      instance.start(250)
      if (mounted.current && requestGeneration === generation.current) setRecording(true)
    } catch (cause) {
      if (!mounted.current || requestGeneration !== generation.current) return
      const denied = cause instanceof DOMException && ['NotAllowedError', 'SecurityError'].includes(cause.name)
      setError(denied ? 'Microphone permission was denied. Allow microphone access and try again. The note text is unchanged.' : cause instanceof Error ? cause.message : 'The microphone could not be started. The note text is unchanged.')
      stream.current?.getTracks().forEach((track) => track.stop())
      stream.current = null
      onActivity?.(false)
    } finally {
      if (mounted.current && requestGeneration === generation.current) setBusy(false)
    }
  }

  function stop() {
    if (!recorder.current || recorder.current.state === 'inactive') return
    setFinalizing(true)
    setBusy(true)
    recorder.current.stop()
    setRecording(false)
  }

  return (
    <div className="audio-recorder">
      {error && <p className="error" role="alert">{error}</p>}
      <button type="button" onClick={() => void start()} disabled={recording || busy}>{recording ? 'Recording…' : 'Record audio'}</button>
      <button type="button" onClick={stop} disabled={!recording}>Stop recording</button>
      <button type="button" onClick={() => {
        generation.current += 1
        stream.current?.getTracks().forEach((track) => track.stop())
        stream.current = null
        recorder.current = null
        onActivity?.(false)
        onCancel()
      }} disabled={finalizing}>Cancel</button>
    </div>
  )
}
