import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'
import { shellBuild } from './shell-build.ts'

export default defineConfig({
  plugins: [react(), shellBuild()],
  optimizeDeps: { entries: ['index.html'] },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'react-vendor', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
            { name: 'prosemirror-vendor', test: /node_modules[\\/](prosemirror-|orderedmap|rope-sequence|w3c-keyname|linkifyjs|marked)[\\/]/ },
            { name: 'tiptap-vendor', test: /node_modules[\\/]@tiptap[\\/]/ },
            { name: 'storage-vendor', test: /node_modules[\\/]dexie[\\/]/ }
          ]
        }
      }
    }
  },
  server: {
    watch: { ignored: ['**/data/**', '**/test-results/**', '**/playwright-report/**'] },
    proxy: {
      '/api': 'http://127.0.0.1:3000'
    }
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx']
  }
})
