// NextTable offline shell: cache app pages/assets so the POS opens
// without internet. API/data requests always go to network (the
// offline queue in the app handles bills taken offline).
const CACHE = 'nexttable-shell-v1'
const SHELL = ['/', '/dashboard', '/pos', '/kitchen', '/billing', '/login']

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE).then(cache => cache.addAll(SHELL).catch(() => {})).then(() => self.skipWaiting())
  )
})

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  )
})

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET') return
  if (url.origin !== self.location.origin) return // Supabase etc: network only
  event.respondWith(
    fetch(event.request)
      .then(response => {
        if (response.ok) {
          const copy = response.clone()
          caches.open(CACHE).then(cache => cache.put(event.request, copy))
        }
        return response
      })
      .catch(() => caches.match(event.request).then(hit => hit || caches.match('/dashboard')))
  )
})
