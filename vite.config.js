import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Frontend lives in /client, builds to /client/dist (served by Express in prod).
export default defineConfig({
  plugins: [react()],
  root: 'client',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // the manifest is how scripts/check-chart-chunk.mjs finds the lazy ECharts chunk (the 250 KB gzip gate, design-charts.md §R.8 CH2)
    manifest: true,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:8000',
    },
  },
})
