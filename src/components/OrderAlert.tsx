'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { supabase, ensureSession } from '@/lib/supabase-client'
import { useAuth } from '@/contexts/AuthContext'

interface NewOrder {
  id: string
  order_number: string
  channel: string | null
  customer_name: string | null
  total: number
}

// Bell: two-tone chime via WebAudio (no audio file needed).
// Browsers only allow sound after a user gesture, so we unlock
// the AudioContext on the first click/tap anywhere.
function playBell(ctxRef: React.MutableRefObject<AudioContext | null>) {
  // Real audio file first (reliable on mobile), WebAudio as backup
  try {
    const audio = new Audio('/bell.wav')
    audio.volume = 1
    void audio.play().catch(() => playBellWebAudio(ctxRef))
    return
  } catch { /* fall through */ }
  playBellWebAudio(ctxRef)
}

function playBellWebAudio(ctxRef: React.MutableRefObject<AudioContext | null>) {
  try {
    if (!ctxRef.current) {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      ctxRef.current = new AC()
    }
    const ctx = ctxRef.current
    if (ctx.state === 'suspended') void ctx.resume()
    const notes = [880, 1174.66, 880, 1174.66]
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.value = freq
      const start = ctx.currentTime + i * 0.22
      gain.gain.setValueAtTime(0.0001, start)
      gain.gain.exponentialRampToValueAtTime(0.5, start + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.45)
      osc.connect(gain).connect(ctx.destination)
      osc.start(start)
      osc.stop(start + 0.5)
    })
  } catch { /* sound is best-effort */ }
}

export default function OrderAlert() {
  const { organization } = useAuth()
  const router = useRouter()
  const [alerts, setAlerts] = useState<NewOrder[]>([])
  const [soundReady, setSoundReady] = useState(false)
  const audioRef = useRef<AudioContext | null>(null)
  const seenRef = useRef<Set<string>>(new Set())
  const orgId = organization?.id ?? (typeof window !== 'undefined' ? localStorage.getItem('current_organization_id') : null)

  // Unlock audio on first interaction + ask notification permission
  useEffect(() => {
    const unlock = () => {
      playBellSilent(audioRef)
      setSoundReady(true)
      if ('Notification' in window && Notification.permission === 'default') {
        void Notification.requestPermission()
      }
    }
    window.addEventListener('pointerdown', unlock, { once: true })
    return () => window.removeEventListener('pointerdown', unlock)
  }, [])

  useEffect(() => {
    if (!orgId) return
    let channel: ReturnType<typeof supabase.channel> | null = null
    let cancelled = false

    const announce = (order: NewOrder) => {
      if (seenRef.current.has(order.id)) return
      seenRef.current.add(order.id)
      playBell(audioRef)
      if (navigator.vibrate) navigator.vibrate([200, 100, 200])
      setAlerts(prev => [order, ...prev].slice(0, 3))
      if ('Notification' in window && Notification.permission === 'granted') {
        const title = '🔔 নতুন Order এসেছে!'
        const body = `${order.channel === 'website' ? '🌐 Website' : '🧾 POS'} · ${order.order_number} · ৳${Number(order.total).toLocaleString()}${order.customer_name ? ` · ${order.customer_name}` : ''}`
        if ('serviceWorker' in navigator) {
          navigator.serviceWorker.ready
            .then(reg => reg.showNotification(title, { body, tag: order.id, requireInteraction: true }))
            .catch(() => { try { new Notification(title, { body }) } catch { /* ignore */ } })
        } else {
          try { new Notification(title, { body }) } catch { /* ignore */ }
        }
      }
      setTimeout(() => setAlerts(prev => prev.filter(a => a.id !== order.id)), 120000)
    }

    ;(async () => {
      await ensureSession()
      if (cancelled) return
      channel = supabase
        .channel(`order-alerts-${orgId}`)
        .on(
          'postgres_changes',
          { event: 'INSERT', schema: 'public', table: 'orders', filter: `organization_id=eq.${orgId}` },
          payload => {
            const o = payload.new as NewOrder & { status: string }
            if (o.status === 'pending') announce(o)
          }
        )
        .subscribe()
    })()

    // Polling fallback every 20s (realtime can drop on mobile networks):
    // announce pending orders created in the last 60 seconds.
    const poll = setInterval(async () => {
      const since = new Date(Date.now() - 5 * 60000).toISOString()
      const { data } = await supabase
        .from('orders')
        .select('id, order_number, channel, customer_name, total')
        .eq('organization_id', orgId)
        .eq('status', 'pending')
        .gte('created_at', since)
      ;(data ?? []).forEach(o => announce(o as NewOrder))
    }, 10000)

    return () => {
      cancelled = true
      clearInterval(poll)
      if (channel) void supabase.removeChannel(channel)
    }
  }, [orgId])

  useEffect(() => {
    if (alerts.length === 0) return
    const repeat = setInterval(() => playBell(audioRef), 6000)
    return () => clearInterval(repeat)
  }, [alerts.length])

  if (!orgId) return null
  if (alerts.length === 0) {
    return soundReady ? null : (
      <button
        type="button"
        onClick={() => {
          playBell(audioRef)
          setSoundReady(true)
          if ('Notification' in window && Notification.permission === 'default') {
            void Notification.requestPermission()
          }
        }}
        className="fixed bottom-5 right-5 z-[100] px-4 py-3 rounded-full bg-slate-900 text-white font-black shadow-2xl border-2 border-amber-400"
      >
        🔔 Order bell চালু করো
      </button>
    )
  }

  return (
    <div className="fixed top-4 right-4 z-[100] space-y-2 w-[calc(100vw-2rem)] max-w-sm">
      {alerts.map(order => (
        <button
          key={order.id}
          type="button"
          onClick={() => {
            setAlerts(prev => prev.filter(a => a.id !== order.id))
            router.push('/kitchen')
          }}
          className="w-full text-left bg-slate-900 text-white rounded-2xl shadow-2xl border-2 border-amber-400 p-4 animate-bounce"
        >
          <div className="flex items-center gap-3">
            <span className="text-3xl">🔔</span>
            <div className="min-w-0">
              <div className="font-black">নতুন Order এসেছে!</div>
              <div className="text-sm text-slate-300 font-semibold truncate">
                {order.channel === 'website' ? '🌐 Website' : '🧾 POS'} · {order.order_number}
                {order.customer_name ? ` · ${order.customer_name}` : ''} · ৳{Number(order.total).toLocaleString()}
              </div>
              <div className="text-xs text-amber-300 font-bold mt-0.5">Kitchen-এ যেতে tap করো →</div>
            </div>
          </div>
        </button>
      ))}
    </div>
  )
}

function playBellSilent(ctxRef: React.MutableRefObject<AudioContext | null>) {
  try {
    if (!ctxRef.current) {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      ctxRef.current = new AC()
    }
    if (ctxRef.current.state === 'suspended') void ctxRef.current.resume()
  } catch { /* ignore */ }
}
