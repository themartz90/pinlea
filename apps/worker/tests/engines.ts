import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import sharp from 'sharp'
import { recognizeImage, transcribeAudio } from '../src/engines'

const root = resolve('data/cp08-engine-test')
const modelRoot = resolve('data/cp08-models')
await mkdir(root, { recursive: true })
const observations: Array<{ fixture: string; milliseconds: number; maxRssMiB: number; text: string }> = []

async function imageFixture(name: string, text: string, rotate = 0) {
  const svg = `<svg width="1400" height="320"><rect width="100%" height="100%" fill="white"/><text x="60" y="190" font-family="Arial" font-size="76" fill="black">${text}</text></svg>`
  const path = resolve(root, `${name}.png`)
  await sharp(Buffer.from(svg)).rotate(rotate).png().toFile(path)
  return path
}

for (const [name, text, language, rotate, expected] of [
  ['english', 'OPENKEEP LOCAL OCR', 'eng', 0, ['openkeep', 'local', 'ocr']],
  ['czech', 'Příliš žluťoučký kůň', 'ces', 0, ['příliš', 'kůň']],
  ['rotated', 'ROTATED IMAGE TEXT', 'eng', 90, ['rotated', 'image', 'text']]
] as const) {
  const path = await imageFixture(name, text, rotate)
  const started = Date.now()
  const recognized = await recognizeImage(path, language, modelRoot, () => {})
  observations.push({ fixture: name, milliseconds: Date.now() - started, maxRssMiB: Math.round(process.memoryUsage().rss / 1048576), text: recognized })
  for (const word of expected) assert.ok(recognized.toLowerCase().includes(word), `${name} OCR did not recognize ${word}: ${recognized}`)
}

const speechPath = resolve(root, 'jfk.wav')
try {
  await readFile(speechPath)
} catch {
  const response = await fetch('https://huggingface.co/datasets/Xenova/transformers.js-docs/resolve/main/jfk.wav')
  assert.ok(response.ok, `Speech fixture download failed: ${response.status}`)
  await writeFile(speechPath, Buffer.from(await response.arrayBuffer()))
}
const speech = await readFile(speechPath)
const noisy = Buffer.from(speech)
assert.equal(speech.subarray(0, 4).toString(), 'RIFF')
let dataOffset = 12
while (dataOffset + 8 <= speech.length && speech.subarray(dataOffset, dataOffset + 4).toString() !== 'data') {
  dataOffset += 8 + speech.readUInt32LE(dataOffset + 4)
}
assert.ok(dataOffset + 8 <= speech.length, 'WAV data chunk was not found')
dataOffset += 8
let seed = 42
for (let offset = dataOffset; offset + 1 < noisy.length; offset += 2) {
  seed = (seed * 1664525 + 1013904223) >>> 0
  const noise = Math.round((seed / 0xffffffff - 0.5) * 1200)
  noisy.writeInt16LE(Math.max(-32768, Math.min(32767, noisy.readInt16LE(offset) + noise)), offset)
}
const noisyPath = resolve(root, 'jfk-noise.wav')
await writeFile(noisyPath, noisy)

for (const [name, path] of [['speech', speechPath], ['noisy-speech', noisyPath]] as const) {
  const started = Date.now()
  const text = await transcribeAudio(path, 'eng', modelRoot, () => {})
  observations.push({ fixture: name, milliseconds: Date.now() - started, maxRssMiB: Math.round(process.memoryUsage().rss / 1048576), text })
  assert.ok(text.length > 0, `${name} transcription was empty`)
  assert.ok(text.toLowerCase().includes('country'), `${name} missed the expected word country: ${text}`)
}

const czechStarted = Date.now()
const czechText = await transcribeAudio(resolve('tests/fixtures/czech.wav'), 'ces', modelRoot, () => {})
observations.push({ fixture: 'czech-speech', milliseconds: Date.now() - czechStarted, maxRssMiB: Math.round(process.memoryUsage().rss / 1048576), text: czechText })
assert.ok(czechText.length > 0, 'Czech transcription was empty')

console.log(JSON.stringify(observations, null, 2))
