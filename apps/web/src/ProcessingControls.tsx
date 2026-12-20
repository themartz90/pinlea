import { useEffect, useState } from 'react'
import type { ProcessingJob } from '@openkeep/contracts'
import { cancelProcessingJobRequest, createProcessingJobRequest, listProcessingJobsRequest, retryProcessingJobRequest } from './api'

export function ProcessingControls({ attachmentIds, audioAttachmentId }: { attachmentIds: string[]; audioAttachmentId: string | null }) {
  const [jobs, setJobs] = useState<ProcessingJob[]>([])
  const [language, setLanguage] = useState<'eng' | 'ces'>('eng')
  const [error, setError] = useState('')
  const [refreshVersion, setRefreshVersion] = useState(0)
  const attachmentKey = attachmentIds.join(',')

  useEffect(() => {
    if (!attachmentKey) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const ids = attachmentKey.split(',')
    async function refresh() {
      try {
        const results = await Promise.all(ids.map(id => listProcessingJobsRequest(id)))
        if (!active) return
        const next = results.flatMap(result => result.jobs)
        setJobs(next)
        setError('')
        if (next.some(job => ['queued', 'running'].includes(job.status))) timer = setTimeout(refresh, 2000)
      } catch (cause) {
        if (!active) return
        setError(cause instanceof Error ? cause.message : 'Processing status could not be loaded.')
        timer = setTimeout(refresh, 5000)
      }
    }
    void refresh()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [attachmentKey, refreshVersion])

  async function update(job: ProcessingJob, action: 'cancel' | 'retry') {
    setError('')
    try {
      const updated = action === 'cancel' ? await cancelProcessingJobRequest(job.id) : await retryProcessingJobRequest(job.id)
      setJobs((current) => current.map((item) => item.id === job.id ? updated : item))
      setRefreshVersion(current => current + 1)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The processing job could not be updated.')
    }
  }

  if (!attachmentIds.length) return null
  return <div className="processing-controls">
    <label>Processing language<select value={language} onChange={(event) => setLanguage(event.target.value as 'eng' | 'ces')}>
      <option value="eng">English</option><option value="ces">Czech</option>
    </select></label>
    <p>Optional local processing. Without a worker, jobs stay queued and your notes remain available.</p>
    {attachmentIds.map((id) => {
      const kind = id === audioAttachmentId ? 'transcription' : 'ocr'
      const job = jobs.find((item) => item.attachmentId === id && item.kind === kind && item.language === language)
      return <div className="processing-row" key={id} data-attachment-id={id}>
        {!job ? <button type="button" onClick={() => void createProcessingJobRequest(id, kind, language).then((created) => {
          setJobs((current) => [...current.filter(job => job.id !== created.id), created])
          setRefreshVersion(current => current + 1)
        }).catch((cause) => setError(cause instanceof Error ? cause.message : 'The processing job could not be queued.'))}>
          {kind === 'ocr' ? 'Extract image text' : 'Transcribe audio'}
        </button> : <>
          <span>{kind === 'ocr' ? 'OCR' : 'Transcription'}: {job.status} ({job.progress}%)</span>
          <progress max={100} value={job.progress} aria-label={`${kind} progress`} />
          {['queued', 'running'].includes(job.status) && <button type="button" onClick={() => void update(job, 'cancel')}>Cancel processing</button>}
          {['failed', 'cancelled'].includes(job.status) && <button type="button" onClick={() => void update(job, 'retry')}>Retry processing</button>}
          {job.error && <p>{job.error}</p>}
          {job.resultText && <details><summary>View extracted text</summary><p>{job.resultText}</p></details>}
        </>}
      </div>
    })}
    {error && <p role="alert" className="error">{error}</p>}
  </div>
}
