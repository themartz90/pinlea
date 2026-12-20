import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  testIgnore: ['**/offline.spec.ts', '**/push-ui.spec.ts', '**/clipper-ui.spec.ts', '**/pwa-ui.spec.ts', '**/r5-pwa.spec.ts'],
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile', testMatch: '**/display.spec.ts', use: { ...devices['Pixel 5'] } }
  ],
  use: {
    baseURL: 'http://127.0.0.1:5173',
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome']
  },
  webServer: [
    {
      command: 'pnpm exec tsx tests/server.ts',
      url: 'http://127.0.0.1:3000/health',
      reuseExistingServer: false
    },
    {
      command: 'pnpm dev --port 5173',
      url: 'http://127.0.0.1:5173',
      reuseExistingServer: false
    }
  ]
})
