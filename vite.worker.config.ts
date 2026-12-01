import { defineConfig } from 'vite'
import { resolve } from 'path'

export default defineConfig({
  publicDir: false,
  define: {
    __SW_BUILD_ID__: JSON.stringify(process.env.SW_BUILD_ID || new Date().toISOString()),
  },
  build: {
    outDir: 'public',
    emptyOutDir: false,
    minify: 'esbuild',
    rollupOptions: {
      input: resolve(__dirname, 'src/wallet-service-worker.ts'),
      external: ['fs'],
      output: {
        format: 'es',
        entryFileNames: 'wallet-service-worker.mjs',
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
