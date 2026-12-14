import path from 'path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import eslint from 'vite-plugin-eslint'
import basicSsl from '@vitejs/plugin-basic-ssl'
import tailwindcss from '@tailwindcss/vite'
import basicAuth from './plugins/vite-plugin-basic-auth'

function forbidDevSeedInBuild(): Plugin {
  return {
    name: 'forbid-dev-seed-in-build',
    configResolved(config) {
      if (config.command !== 'build') return
      const env = { ...process.env, ...config.env }
      if (env.VITE_DEV_MNEMONIC || env.VITE_DEV_NSEC) {
        throw new Error('Refusing production build: VITE_DEV_MNEMONIC and VITE_DEV_NSEC are dev/regtest-only')
      }
    },
  }
}

// https://vitejs.dev/config/
export default defineConfig({
  resolve: {
    alias: [
      { find: '@', replacement: path.resolve(__dirname, './src') },
      // Node built-ins pulled in by the USD account's lazy chunk (Satora SDK,
      // ZeroDev): Web Crypto for `crypto`, the `events` package for EventEmitter
      { find: /^(node:)?crypto$/, replacement: path.resolve(__dirname, './src/shims/node-crypto.ts') },
      { find: /^(node:)?events$/, replacement: path.resolve(__dirname, './node_modules/events/events.js') },
    ],
  },
  plugins: [
    forbidDevSeedInBuild(),
    basicAuth(),
    react(),
    tailwindcss(),
    eslint({
      include: ['src/**/*.ts', 'src/**/*.tsx'],
      exclude: ['src/test/**/*.ts', 'src/test/**/*.tsx'],
      cache: false,
    }),
    process.env.HTTPS === 'true' && basicSsl(),
  ].filter(Boolean),
  server: {
    port: 3002,
    host: true,
    allowedHosts: ['.trycloudflare.com'],
    proxy: {
      '/predict-api/oracle/prices': {
        target: 'https://coinflip-mainnet-production.up.railway.app',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/predict-api/, ''),
      },
      '/predict-api/oracle/fixing': {
        target: 'https://coinflip-mainnet-production.up.railway.app',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/predict-api/, ''),
      },
    },
  },
  build: {
    emptyOutDir: true,
    // Never ship public source maps in production bundles; opt-in hidden maps only for private uploads.
    sourcemap: process.env.BUILD_SOURCEMAP === 'hidden' ? 'hidden' : false,
    rollupOptions: {
      external: ['fs'],
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined
          if (/\/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'vendor-react'
          if (/\/node_modules\/(@base-ui\/react|framer-motion|motion-dom|motion-utils|vaul-base|sonner|@tanstack\/react-virtual)\//.test(id)) {
            return 'vendor-ui'
          }
          // Keep lazy feature SDKs (@arkade-os/sovereign-client, @arkade-os/derivatives-pricing)
          // out of the eagerly preloaded core vendor-arkade chunk.
          if (/\/node_modules\/@arkade-os\/(sdk|swap|lnurl-client|solver-discovery)\//.test(id)) return 'vendor-arkade'
          if (/\/node_modules\/(@noble|@scure|nostr-tools|decimal\.js)\//.test(id)) return 'vendor-crypto'
          return undefined
        },
      },
    },
  },
  worker: {
    format: 'es',
  },
})
