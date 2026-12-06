import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

/** `web/` is the Vite root no matter where the CLI is launched from. */
const webRoot = fileURLToPath(new URL('.', import.meta.url));
const frameHeaders = {
  'Content-Security-Policy': "frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
};

export default defineConfig({
  root: webRoot,
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: true,
    headers: frameHeaders,
    proxy: {
      '/api': { target: 'http://127.0.0.1:4174' },
      '/ws': { target: 'ws://127.0.0.1:4174', ws: true },
    },
  },
  preview: { host: '127.0.0.1', port: 4173, headers: frameHeaders },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 1500,
  },
});
