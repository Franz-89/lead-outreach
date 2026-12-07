import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  root: 'src/web',
  plugins: [react()],
  build: { outDir: '../../dist/web', emptyOutDir: true },
  server: {
    host: '127.0.0.1',
    port: 5173,
    // changeOrigin: the API sees Host 127.0.0.1:4780, so its Host check never has to accept the Vite port.
    proxy: { '/api/': { target: 'http://127.0.0.1:4780', changeOrigin: true } },
  },
});
