import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './tests',
  testMatch: ['**/clipper-ui.spec.ts'],
  workers: 1,
  timeout: 120_000,
  use: { baseURL: 'http://127.0.0.1:3000', ...devices['Desktop Chrome'] },
  webServer: {
    command: 'pnpm exec tsx tests/server-production.ts',
    url: 'http://127.0.0.1:3000/health',
    reuseExistingServer: false
  }
})
