import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['../web/tests/performance-seed-cli.ts'], format: ['esm'], platform: 'node', target: 'node24',
  outDir: '../../data/r3-seed', external: ['argon2', 'pg'],
  noExternal: ['@openkeep/db', '@openkeep/contracts', '@openkeep/content', '@openkeep/processing', '@openkeep/reminders'],
  clean: true
})
