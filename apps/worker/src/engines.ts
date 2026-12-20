import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createWorker } from 'tesseract.js'
import sharp from 'sharp'
import { env, pipeline } from '@huggingface/transformers'

export const MAX_INPUT_IMAGE_PIXELS = 40_000_000
export const MAX_TRANSCRIPTION_PCM_BYTES = 128 * 1024 * 1024

export const whisperModel = 'Xenova/whisper-base'
export const whisperRevision = '64da57285918e20ea79ea5c88eed7197933abaa8'

/** Converts an f32le PCM buffer into a Float32Array without copying when 4-byte aligned. */
export function pcmBufferToFloat32Array(bytes: Buffer): Float32Array {
  const sampleCount = Math.floor(bytes.byteLength / 4)
  if (bytes.byteOffset % 4 === 0) {
    return new Float32Array(bytes.buffer, bytes.byteOffset, sampleCount)
  }
  const aligned = new ArrayBuffer(sampleCount * 4)
  new Uint8Array(aligned).set(bytes.subarray(0, sampleCount * 4))
  return new Float32Array(aligned)
}

let fallbackFfmpegPath: string | undefined

async function getFfmpegBinary(): Promise<string> {
  const configured = process.env.PINLEA_FFMPEG_PATH || process.env.OPENKEEP_FFMPEG_PATH
  if (configured) return configured
  if (!fallbackFfmpegPath) {
    const mod = await import('@ffmpeg-installer/ffmpeg')
    fallbackFfmpegPath = mod.default.path
  }
  return fallbackFfmpegPath
}

/** Decodes an audio file to 16 kHz mono f32le PCM while enforcing a hard stdout byte cap. */
export async function decodeAudioPcm(path: string, maxBytes = MAX_TRANSCRIPTION_PCM_BYTES, timeoutMs = 120_000): Promise<Buffer> {
  const ffmpegBinary = await getFfmpegBinary()
  return new Promise((resolvePromise, reject) => {
    const child = spawn(ffmpegBinary, ['-v', 'error', '-i', path, '-f', 'f32le', '-acodec', 'pcm_f32le', '-ac', '1', '-ar', '16000', 'pipe:1'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    const chunks: Buffer[] = []
    let totalBytes = 0
    const stderrChunks: Buffer[] = []
    let stderrBytes = 0
    let failure: Error | undefined
    let settled = false
    let killFallback: ReturnType<typeof setTimeout> | undefined

    const cleanupTimers = () => {
      clearTimeout(timeout)
      if (killFallback) clearTimeout(killFallback)
    }

    const abortProcess = (error: Error) => {
      if (failure) return
      failure = error
      chunks.length = 0
      child.stdout.destroy()
      child.stderr.destroy()
      child.kill('SIGKILL')
      killFallback = setTimeout(() => {
        if (settled) return
        settled = true
        cleanupTimers()
        reject(error)
      }, 1000)
    }

    const timeout = setTimeout(() => {
      abortProcess(new Error('Audio decoding timed out.'))
    }, timeoutMs)

    child.stdout.on('error', () => {})
    child.stderr.on('error', () => {})

    child.stdout.on('data', (chunk: Buffer) => {
      if (failure) return
      totalBytes += chunk.length
      if (totalBytes > maxBytes) {
        abortProcess(new Error('Audio exceeds the maximum supported transcription length.'))
        return
      }
      chunks.push(chunk)
    })

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes >= 16_384) return
      const slice = chunk.subarray(0, 16_384 - stderrBytes)
      stderrChunks.push(slice)
      stderrBytes += slice.length
    })

    child.once('error', (error) => {
      if (settled) return
      settled = true
      cleanupTimers()
      chunks.length = 0
      reject(error)
    })

    child.once('close', (code, signal) => {
      if (settled) return
      settled = true
      cleanupTimers()
      if (failure) {
        reject(failure)
        return
      }
      if (code !== 0) {
        chunks.length = 0
        const stderr = Buffer.concat(stderrChunks, stderrBytes).toString('utf8').trim()
        reject(new Error(stderr || `Audio decoding failed (${code !== null ? `exit ${code}` : `signal ${signal ?? 'unknown'}`}).`))
        return
      }
      const combined = Buffer.concat(chunks, totalBytes)
      chunks.length = 0
      resolvePromise(combined)
    })
  })
}

export async function recognizeImage(path: string, language: 'eng' | 'ces', modelRoot: string, onProgress: (progress: number) => void) {
  const normalized = await sharp(path, { limitInputPixels: MAX_INPUT_IMAGE_PIXELS }).rotate().png().toBuffer()
  const offline = (process.env.PINLEA_MODELS_OFFLINE ?? process.env.OPENKEEP_MODELS_OFFLINE) === 'true'
  const cachePath = resolve(modelRoot, 'tesseract')
  await mkdir(cachePath, { recursive: true })
  const worker = await createWorker(language, 1, {
    cachePath,
    gzip: !offline,
    ...(offline ? { langPath: cachePath } : {}),
    logger: (message) => {
      if (message.status === 'recognizing text') onProgress(message.progress * 100)
    }
  })
  try {
    let result = await worker.recognize(normalized)
    if (result.data.confidence < 70) {
      for (const angle of [90, 180, 270]) {
        const rotated = await sharp(normalized, { limitInputPixels: MAX_INPUT_IMAGE_PIXELS }).rotate(angle).png().toBuffer()
        const candidate = await worker.recognize(rotated)
        if (candidate.data.confidence > result.data.confidence) result = candidate
      }
    }
    return result.data.text.trim()
  } finally {
    await worker.terminate()
  }
}

export async function transcribeAudio(path: string, language: 'eng' | 'ces', modelRoot: string, onProgress: (progress: number) => void) {
  env.cacheDir = resolve(modelRoot, 'transformers')
  const offline = (process.env.PINLEA_MODELS_OFFLINE ?? process.env.OPENKEEP_MODELS_OFFLINE) === 'true'
  env.allowRemoteModels = !offline
  env.allowLocalModels = true
  onProgress(5)
  const bytes = await decodeAudioPcm(path)
  onProgress(15)
  const samples = pcmBufferToFloat32Array(bytes)
  const transcriber = await pipeline('automatic-speech-recognition', process.env.PINLEA_WHISPER_MODEL ?? process.env.OPENKEEP_WHISPER_MODEL ?? whisperModel, {
    revision: process.env.PINLEA_WHISPER_REVISION ?? process.env.OPENKEEP_WHISPER_REVISION ?? whisperRevision,
    device: 'cpu',
    dtype: 'q8',
    local_files_only: offline
  })
  onProgress(25)
  const result = await transcriber(samples, { language: language === 'ces' ? 'czech' : 'english', task: 'transcribe', chunk_length_s: 30 })
  onProgress(95)
  if (Array.isArray(result)) return result.map((item) => item.text).join('\n').trim()
  return result.text.trim()
}
