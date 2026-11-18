import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

export default defineConfig({
  root: resolve(__dirname, 'src/client'),
  plugins: [react()],
  server: {
    port: Number(process.env['WEB_PORT'] ?? 5173),
    strictPort: true,
    open: true,
    proxy: {
      // Proxy ONLY /api/ (with the trailing slash). A bare '/api' prefix
      // also matches the client module /api.ts, which would be forwarded to
      // Express and 404 — leaving the app with a blank screen.
      '/api/': {
        target: `http://localhost:${process.env['API_PORT'] ?? 3001}`,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: resolve(__dirname, 'dist/client'),
    emptyOutDir: true,
  },
});
