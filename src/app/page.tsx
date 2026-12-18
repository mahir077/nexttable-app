'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { supabase } from '@/lib/supabase-client'

export default function Home() {
  const router = useRouter()

  useEffect(() => {
    let done = false
    const go = (path: string) => {
      if (!done) {
        done = true
        router.replace(path)
      }
    }
    // Never hang on "Redirecting…": if the session check stalls
    // (network/token-refresh lock), fall through to login.
    const timer = setTimeout(() => go('/login'), 4000)
    supabase.auth
      .getSession()
      .then(({ data: { session } }) => go(session ? '/dashboard' : '/login'))
      .catch(() => go('/login'))
      .finally(() => clearTimeout(timer))
    return () => clearTimeout(timer)
  }, [router])

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-50">
      <p className="text-slate-500">Redirecting…</p>
    </div>
  )
}