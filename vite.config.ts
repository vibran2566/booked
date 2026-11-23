import { defineConfig } from 'vite'

export default defineConfig({
  // The phone loads the app from this dev server, which forwards API calls to the Booked server.
  server: { host: true, port: 5173, proxy: { '/api': 'http://localhost:8787' } },
  build: { target: 'esnext' },
})
