import { defineConfig } from 'vite';
export default defineConfig({
  build: {
    outDir: '../backend/dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 2000,
    target: 'es2022',
  },
});
