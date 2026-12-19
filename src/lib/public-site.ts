import { createClient } from '@supabase/supabase-js'
import { requireEnv } from '@/lib/server-env'

export function serviceClient() {
  return createClient(
    requireEnv('NEXT_PUBLIC_SUPABASE_URL'),
    requireEnv('SUPABASE_SERVICE_ROLE_KEY'),
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

export async function orgBySlug(slug: string) {
  const supabase = serviceClient()
  const { data } = await supabase
    .from('organizations')
    .select('id, name, display_name, slug, website_enabled, address, phone, delivery_charge')
    .eq('slug', slug)
    .maybeSingle()
  return data
}
