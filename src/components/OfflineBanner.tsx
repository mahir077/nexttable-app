'use client'

import { useEffect, useState } from 'react'
import { flushQueue, isOnline, onQueueChange, pendingCount } from '@/lib/offline'

// Fixed banner: shows offline state + queued bills, auto-syncs on reconnect.
export default function OfflineBanner() {
  const [online, setOnline] = useState(true)
  const [pending, setPending] = useState(0)
  const [justSynced, setJustSynced] = useState(0)

  useEffect(() => {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {})
    }
    const refresh = () => {
      setOnline(isOnline())
      setPending(pendingCount())
    }
    refresh()
    const off = onQueueChange(refresh)
    const tryFlush = async () => {
      refresh()
      const { synced } = await flushQueue()
      if (synced > 0) {
        setJustSynced(synced)
        setTimeout(() => setJustSynced(0), 4000)
      }
      refresh()
    }
    window.addEventListener('online', tryFlush)
    window.addEventListener('offline', refresh)
    const interval = setInterval(tryFlush, 30000)
    tryFlush()
    return () => {
      off()
      window.removeEventListener('online', tryFlush)
      window.removeEventListener('offline', refresh)
      clearInterval(interval)
    }
  }, [])

  if (online && pending === 0 && justSynced === 0) return null

  return (
    <div
      className={`fixed bottom-4 left-1/2 -translate-x-1/2 z-[90] px-4 py-2.5 rounded-full text-sm font-bold shadow-lg whitespace-nowrap ${
        !online
          ? 'bg-amber-500 text-white'
          : pending > 0
            ? 'bg-sky-600 text-white'
            : 'bg-emerald-600 text-white'
      }`}
      role="status"
    >
      {!online
        ? `📴 Offline — bill চলবে${pending > 0 ? ` · ${pending}টা sync বাকি` : ''}`
        : pending > 0
          ? `🔄 Sync হচ্ছে… ${pending}টা বাকি`
          : `✅ ${justSynced}টা bill sync হয়ে গেছে`}
    </div>
  )
}
