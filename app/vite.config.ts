// Renderer build (all windows share one page; the view is chosen by ?view=…).
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  root: 'src/renderer',
  base: './',
  plugins: [react()],
  build: { outDir: '../../dist/renderer', emptyOutDir: true, chunkSizeWarningLimit: 4000 },
  // cozy-ui's transpiled code still references process.env.NODE_ENV and `global`.
  define: { 'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'), global: 'globalThis' },
  server: { port: 8250, strictPort: true, host: '127.0.0.1' },
});
