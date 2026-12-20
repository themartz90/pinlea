import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './tests',
  testMatch: ['**/offline.spec.ts', '**/media-ui.spec.ts', '**/drawing-ui.spec.ts', '**/audio-ui.spec.ts', '**/processing-ui.spec.ts', '**/reminders-ui.spec.ts', '**/push-ui.spec.ts', '**/import-export-ui.spec.ts', '**/pwa-ui.spec.ts', '**/r5-pwa.spec.ts', '**/token-ui.spec.ts'],
  workers: 1,
  use: {
    baseURL: 'http://127.0.0.1:3000',
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome']
  },
  webServer: {
    command: 'pnpm exec tsx tests/server-production.ts',
    url: 'http://127.0.0.1:3000/health',
    reuseExistingServer: false
  }
})
