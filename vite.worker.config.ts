import { defineConfig } from 'vite'
import { resolve } from 'path'

export default defineConfig({
  define: {
    __SW_BUILD_ID__: JSON.stringify(process.env.SW_BUILD_ID || new Date().toISOString()),
  },
  build: {
    lib: {
      entry: resolve(__dirname, 'src/wallet-service-worker.ts'),
      formats: ['es'],
      fileName: 'wallet-service-worker',
    },
    outDir: 'public',
    emptyOutDir: false,
    rollupOptions: {
      external: ['fs'],
      output: {
        inlineDynamicImports: true,
      },
    },
  },
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    include: ['@arkade-os/sdk'],
  },
})
