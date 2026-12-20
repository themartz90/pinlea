import { watchEngineSupervisor } from './engine-process'
import { sanitizeEngineErrorMessage } from './errors'

watchEngineSupervisor()

process.once('message', async (input: { kind: 'ocr' | 'transcription'; path: string; language: 'eng' | 'ces'; modelRoot: string }) => {
  try {
    const { recognizeImage, transcribeAudio } = await import('./engines')
    const progress = (value: number) => process.send?.({ progress: value })
    const text = input.kind === 'ocr' ? await recognizeImage(input.path, input.language, input.modelRoot, progress)
      : await transcribeAudio(input.path, input.language, input.modelRoot, progress)
    process.send?.({ text }, () => process.exit(0))
  } catch (error) {
    process.send?.({ error: sanitizeEngineErrorMessage(error) }, () => process.exit(1))
  }
})
