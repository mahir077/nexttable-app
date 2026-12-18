import { createClient } from '@supabase/supabase-js'
import type { SupabaseClient } from '@supabase/supabase-js'

// NOTE: must use static process.env.NEXT_PUBLIC_* access — Next.js
// only inlines those into the browser bundle; a dynamic lookup
// (process.env[name]) is undefined client-side and crashed the app.
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error(
    'Missing NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY — set them in Netlify env vars.'
  )
}
const SUPABASE_URL: string = supabaseUrl
const SUPABASE_ANON_KEY: string = supabaseAnonKey

let browserClient: SupabaseClient

export function getSupabase(): SupabaseClient {
  if (!browserClient) {
    browserClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
      db: {
        schema: 'public',
      },
      global: {
        headers: {
          'x-application-name': 'nexttable',
        },
      },
    })
  }
  return browserClient
}

export async function ensureSession() {
  const client = getSupabase()
  const { data: { session }, error } = await client.auth.getSession()
  
  if (error || !session) {
    // Clear stale tokens and redirect to login
    if (typeof window !== 'undefined') {
      localStorage.removeItem('sb_access_token')
      localStorage.removeItem('sb_refresh_token')
      await client.auth.signOut()
      window.location.href = '/login'
    }
    return null
  }

  if (session?.access_token) return session

  const access_token = typeof window !== 'undefined' ? localStorage.getItem('sb_access_token') : null
  const refresh_token = typeof window !== 'undefined' ? localStorage.getItem('sb_refresh_token') : null
  if (access_token && refresh_token) {
    const { data, error: setError } = await client.auth.setSession({ access_token, refresh_token })
    if (setError) {
      localStorage.removeItem('sb_access_token')
      localStorage.removeItem('sb_refresh_token')
      await client.auth.signOut()
      if (typeof window !== 'undefined') window.location.href = '/login'
      return null
    }
    return data.session
  }
  return null
}

export const supabase = getSupabase()