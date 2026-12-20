import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts', 'src/engine-child.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node24',
  outDir: 'dist',
  external: ['tesseract.js', '@huggingface/transformers', 'pg', 'sharp', '@ffmpeg-installer/ffmpeg'],
  noExternal: ['@openkeep/db', '@openkeep/processing'],
  clean: true
})
