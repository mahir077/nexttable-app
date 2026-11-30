import { supabaseAdmin } from '@/lib/supabase-admin'

/**
 * Shared caller verification for integration admin routes:
 * the caller must be an owner/manager of the organization
 * (same pattern as /api/staff). Returns the caller's profile
 * or throws an Error whose message is safe to show.
 */
export async function verifyManager(accessToken: string, organizationId: string) {
  if (!supabaseAdmin) throw new Error('Server config missing')
  if (!accessToken || !organizationId) throw new Error('Missing token or organization')

  // Bounded wait: an unbounded fetch here can hang the whole request
  // when the auth endpoint is slow to answer from the server network.
  let res: Response
  try {
    res = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/auth/v1/user`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        apikey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '',
      },
      signal: AbortSignal.timeout(10000),
    })
  } catch {
    throw new Error('Invalid or expired session')
  }
  if (!res.ok) throw new Error('Invalid or expired session')
  const authUser = (await res.json()) as { id?: string }
  if (!authUser?.id) throw new Error('Invalid session')

  const { data: profile } = await supabaseAdmin
    .from('users')
    .select('id, role')
    .eq('auth_user_id', authUser.id)
    .eq('organization_id', organizationId)
    .maybeSingle()
  if (!profile || !['owner', 'manager'].includes((profile as { role: string }).role)) {
    throw new Error('Only the owner or a manager can manage integrations')
  }
  return profile as { id: string; role: string }
}
