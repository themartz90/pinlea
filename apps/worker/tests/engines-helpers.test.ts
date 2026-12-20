import { fork } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import sharp from 'sharp'
import { expect, it } from 'vitest'
import { decodeAudioPcm, pcmBufferToFloat32Array, recognizeImage } from '../src/engines'
import { DEFAULT_ENGINE_ERROR, formatSafeErrorMetadata, sanitizeEngineErrorMessage } from '../src/errors'

it('sanitizes engine error messages while preserving useful diagnostics', () => {
  expect(sanitizeEngineErrorMessage(new Error('Audio exceeds the maximum supported transcription length.')))
    .toBe('Audio exceeds the maximum supported transcription length.')
  expect(sanitizeEngineErrorMessage(new Error('Input image exceeds pixel limit')))
    .toBe('Input image exceeds pixel limit')

  expect(sanitizeEngineErrorMessage(new Error('ENOENT: no such file or directory, open \'/app/media/secret.bin\'\n    at Object.<anonymous> (/app/worker/dist/index.js:12:3)')))
    .toBe("ENOENT: no such file or directory, open '[path]'")
  expect(sanitizeEngineErrorMessage(new Error('C:\\Users\\martz\\media\\secret.bin: Invalid data found')))
    .toBe('[path]: Invalid data found')
  expect(sanitizeEngineErrorMessage(new Error('postgres://user:secretpass@localhost:5432/openkeep failed')))
    .toBe('postgres://***@localhost:5432/openkeep failed')

  expect(sanitizeEngineErrorMessage(new Error('/app/media/only-a-path.bin'))).toBe(DEFAULT_ENGINE_ERROR)
  expect(sanitizeEngineErrorMessage(new Error('   \n  '))).toBe(DEFAULT_ENGINE_ERROR)
  expect(sanitizeEngineErrorMessage('non-error string')).toBe('non-error string')
  expect(sanitizeEngineErrorMessage(null)).toBe(DEFAULT_ENGINE_ERROR)

  const meta = formatSafeErrorMetadata(Object.assign(new Error('connect ECONNREFUSED postgres://u:p@db:5432/app'), { code: 'ECONNREFUSED' }))
  expect(meta).toEqual({
    name: 'Error',
    code: 'ECONNREFUSED',
    message: 'connect ECONNREFUSED postgres://***@db:5432/app'
  })
})

it('converts aligned PCM buffers without copying and handles unaligned buffers cleanly', () => {
  const aligned = Buffer.alloc(12)
  aligned.writeFloatLE(0.25, 0)
  aligned.writeFloatLE(-0.5, 4)
  aligned.writeFloatLE(0.75, 8)
  const view = pcmBufferToFloat32Array(aligned)
  expect(Array.from(view)).toEqual([0.25, -0.5, 0.75])
  if (aligned.byteOffset % 4 === 0) {
    expect(view.buffer).toBe(aligned.buffer)
  }

  const backing = Buffer.alloc(15)
  backing.writeFloatLE(1.5, 1)
  backing.writeFloatLE(-2.5, 5)
  const unaligned = backing.subarray(1, 10) // 9 bytes at odd offset
  const copied = pcmBufferToFloat32Array(unaligned)
  expect(copied.length).toBe(2)
  expect(Array.from(copied)).toEqual([1.5, -2.5])
  expect(copied.buffer).not.toBe(backing.buffer)
})

it('caps decoded PCM output from ffmpeg and rejects oversized audio', async () => {
  const fixture = resolve(import.meta.dirname, 'fixtures/czech.wav')
  const full = await decodeAudioPcm(fixture)
  expect(full.byteLength).toBeGreaterThan(1024)

  await expect(decodeAudioPcm(fixture, 1024)).rejects.toThrow('Audio exceeds the maximum supported transcription length.')
})

it('rejects oversized pixel-bomb images on OCR pass 1 and propagates safe diagnostic via engine-child', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openkeep-ocr-limit-'))
  const hugePath = join(root, 'huge.png')
  try {
    await sharp({ create: { width: 10_000, height: 4_001, channels: 3, background: 'white' } }).png().toFile(hugePath)
    await expect(recognizeImage(hugePath, 'eng', root, () => {})).rejects.toThrow(/pixel limit/i)

    const childError = await new Promise<string>((resolveError, rejectError) => {
      const child = fork(new URL('../src/engine-child.ts', import.meta.url), [], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        execArgv: ['--import', 'tsx'],
        windowsHide: true
      })
      let messageError: string | undefined
      child.on('message', (msg: { error?: string }) => {
        if (msg.error) messageError = msg.error
      })
      child.once('error', rejectError)
      child.once('close', () => {
        if (messageError) resolveError(messageError)
        else rejectError(new Error('engine-child exited without an error message'))
      })
      child.send({ kind: 'ocr', path: hugePath, language: 'eng', modelRoot: root })
    })
    expect(childError).toMatch(/pixel limit/i)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)
