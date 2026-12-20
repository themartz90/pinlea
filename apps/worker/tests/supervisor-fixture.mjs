import { runEngineProcess } from '../src/engine-process.ts'
import process from 'node:process'
import { URL } from 'node:url'

process.once('message', (input) => {
  void runEngineProcess(input, new globalThis.AbortController().signal, () => {}, new URL('./engine-fixture.mjs', import.meta.url))
    .catch(() => {})
})
