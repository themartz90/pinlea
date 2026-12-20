import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts', 'src/create-user-cli.ts', 'src/reset-password-cli.ts', 'src/rotate-sync-epoch-cli.ts', 'src/export-worker.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node24',
  outDir: 'dist',
  external: ['argon2', 'pg', '@ffprobe-installer/ffprobe'],
  noExternal: ['@openkeep/db', '@openkeep/contracts', '@openkeep/content', '@openkeep/processing', '@openkeep/reminders'],
  clean: true
})
