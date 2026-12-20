import { formatSafeErrorMetadata } from './errors'

export async function runOwnedJob(input: {
  heartbeat: (progress: number) => Promise<boolean>
  run: (signal: AbortSignal, progress: (value: number) => void) => Promise<string>
  complete: (text: string) => Promise<boolean>
  fail: (error: string) => Promise<boolean>
  signal?: AbortSignal
  heartbeatMs?: number
  heartbeatTimeoutMs?: number
}) {
  const controller = new AbortController()
  const stop = () => controller.abort(new Error('Processing ownership ended.'))
  input.signal?.addEventListener('abort', stop, { once: true })
  let progress = 0
  let updates = Promise.resolve()
  const checkOwnership = async () => {
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([input.heartbeat(progress), new Promise<boolean>((resolve) => { timeout = setTimeout(() => resolve(false), input.heartbeatTimeoutMs ?? 5000) })])
    } catch { return false } finally { clearTimeout(timeout) }
  }
  const heartbeat = () => {
    updates = updates.then(async () => {
      if (controller.signal.aborted) return
      if (!await checkOwnership()) stop()
    })
  }
  const timer = setInterval(heartbeat, input.heartbeatMs ?? 1000)
  if (input.signal?.aborted) stop()
  try {
    if (!await checkOwnership()) stop()
    controller.signal.throwIfAborted()
    const text = await input.run(controller.signal, (value) => { progress = value })
    clearInterval(timer)
    await updates
    if (controller.signal.aborted) return false
    return await input.complete(text)
  } catch (error) {
    clearInterval(timer)
    await updates
    if (controller.signal.aborted) return false
    try {
      return await input.fail(error instanceof Error ? error.message : 'Processing failed')
    } catch (failError) {
      console.error(JSON.stringify({ event: 'job_failure_report_error', error: formatSafeErrorMetadata(failError) }))
      return false
    }
  } finally {
    clearInterval(timer)
    await updates
    input.signal?.removeEventListener('abort', stop)
  }
}
