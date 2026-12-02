import {
  IndexedDBWalletRepository,
  IndexedDBContractRepository,
  IndexedDBIntentRepository,
  MessageBus,
  WalletMessageHandler,
} from '@arkade-os/sdk'
import { electrumProvider } from './lib/electrum'

declare const __SW_BUILD_ID__: string | undefined
const SW_BUILD_ID = typeof __SW_BUILD_ID__ === 'string' ? __SW_BUILD_ID__ : 'dev'

// Health-check ping: responds via MessageChannel so the main thread can
// detect if this worker is alive before attempting full initialization.
// Must be registered before any other code that could fail.
self.addEventListener('message', (event: ExtendableMessageEvent) => {
  if (event.data?.type === 'PING' && event.ports?.[0]) {
    event.ports[0].postMessage({ type: 'PONG', build: SW_BUILD_ID })
  }
})

const walletRepository = new IndexedDBWalletRepository()
const contractRepository = new IndexedDBContractRepository()
const intentRepository = new IndexedDBIntentRepository()

// Allow the page to force activation of a newly installed worker.
self.addEventListener('message', (event: ExtendableMessageEvent) => {
  if (event.data?.type === 'SKIP_WAITING') {
    event.waitUntil(self.skipWaiting())
  }
})

const worker = new MessageBus(walletRepository, contractRepository, {
  messageHandlers: [new WalletMessageHandler()],
  tickIntervalMs: 5000,
  messageTimeoutMs: 60_000,
  intentRepository,
  onchainProvider: electrumProvider,
})
worker.start().catch(console.error)

const CACHE_PREFIX = 'arkade-cache-'
const CACHE_NAME = `${CACHE_PREFIX}${SW_BUILD_ID}`
const APP_SHELL_URLS = ['/', '/index.html', '/manifest.webmanifest']
const STATIC_ASSET_EXT = /\.(?:js|css|svg|png|jpg|jpeg|gif|ico|webp|woff2?|ttf|eot)$/i
declare const self: ServiceWorkerGlobalScope

const isCacheableStaticAsset = (url: URL): boolean => {
  if (url.pathname === '/wallet-service-worker.mjs') return false
  if (url.pathname.startsWith('/predict-api/') || url.pathname.startsWith('/asset-registry/')) return false
  return url.pathname.startsWith('/assets/') || STATIC_ASSET_EXT.test(url.pathname)
}

const isCacheableShellRequest = (request: Request, url: URL): boolean => {
  if (request.mode === 'navigate') return true
  return APP_SHELL_URLS.includes(url.pathname)
}

const cacheFirst = async (request: Request): Promise<Response> => {
  const cache = await caches.open(CACHE_NAME)
  const cached = await cache.match(request)
  if (cached) return cached
  const response = await fetch(request)
  if (response.ok && response.type === 'basic') {
    await cache.put(request, response.clone()).catch(() => undefined)
  }
  return response
}

const networkFirst = async (request: Request): Promise<Response> => {
  const cache = await caches.open(CACHE_NAME)
  try {
    const response = await fetch(request)
    if (response.ok && response.type === 'basic') {
      await cache.put(request, response.clone()).catch(() => undefined)
    }
    return response
  } catch (err) {
    const cached =
      (await cache.match(request)) ?? (request.mode === 'navigate' ? await cache.match('/index.html') : undefined)
    if (cached) return cached
    throw err
  }
}

// Pre-cache the app shell best-effort on install so offline launches can still boot.
self.addEventListener('install', (event: ExtendableEvent) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(
        APP_SHELL_URLS.map(async (path) => {
          const res = await fetch(path, { cache: 'no-cache' })
          if (res.ok && res.type === 'basic') await cache.put(path, res)
        }),
      ),
    ),
  )
})

// Delete caches belonging to older service worker builds.
self.addEventListener('activate', (event: ExtendableEvent) => {
  event.waitUntil(
    caches.keys().then((cacheNames) =>
      Promise.all(
        cacheNames.map((cacheName) => {
          if (cacheName === CACHE_NAME || !cacheName.startsWith(CACHE_PREFIX)) return undefined
          return caches.delete(cacheName)
        }),
      ),
    ),
  )
})

// Cache-first for immutable hashed/static assets; network-first with shell fallback for navigations.
// Cross-origin, non-GET, API, and service-worker script requests bypass caching completely.
self.addEventListener('fetch', (event: FetchEvent) => {
  const { request } = event
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (isCacheableStaticAsset(url)) {
    event.respondWith(cacheFirst(request))
    return
  }
  if (isCacheableShellRequest(request, url)) {
    event.respondWith(networkFirst(request))
  }
})
