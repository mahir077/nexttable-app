import { NextRequest, NextResponse } from 'next/server'
import { timingSafeEqual } from 'crypto'
import { supabaseAdmin } from '@/lib/supabase-admin'

/**
 * Break-glass: add the currently logged-in Auth user as a super admin.
 *
 * Preferred provisioning is direct SQL against the database
 * (see migrations/007_seed_super_admin.sql) — no HTTP surface.
 *
 * This endpoint stays disabled unless BOTH server-side secrets are
 * configured: ALLOW_SUPER_ADMIN_REGISTER=true AND a long random
 * SUPER_ADMIN_BOOTSTRAP_SECRET, which the caller must present in
 * the `x-bootstrap-secret` header. A login token alone is NOT
 * enough: previously any authenticated user could promote
 * themselves to super admin whenever the env flag was on (P0-D).
 * After use, unset both variables.
 */
export async function POST(request: NextRequest) {
  if (process.env.ALLOW_SUPER_ADMIN_REGISTER !== 'true') {
    return NextResponse.json({ error: 'Not allowed' }, { status: 403 })
  }
  const bootstrapSecret = process.env.SUPER_ADMIN_BOOTSTRAP_SECRET
  const presented = request.headers.get('x-bootstrap-secret') ?? ''
  if (
    !bootstrapSecret ||
    bootstrapSecret.length < 16 ||
    presented.length !== bootstrapSecret.length ||
    !timingSafeEqual(Buffer.from(presented), Buffer.from(bootstrapSecret))
  ) {
    return NextResponse.json({ error: 'Not allowed' }, { status: 403 })
  }
  if (!supabaseAdmin) {
    return NextResponse.json({ error: 'Server config missing' }, { status: 500 })
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!url || !anonKey) return NextResponse.json({ error: 'Config missing' }, { status: 500 })

  let userId: string
  let email: string

  try {
    const body = await request.json().catch(() => null)
    const accessToken = body?.access_token as string | undefined
    if (!accessToken?.length) {
      return NextResponse.json({ error: 'Send { "access_token": "..." } in body' }, { status: 400 })
    }
    const res = await fetch(`${url}/auth/v1/user`, {
      headers: { Authorization: `Bearer ${accessToken}`, apikey: anonKey },
    })
    if (!res.ok) {
      return NextResponse.json({ error: 'Invalid token' }, { status: 401 })
    }
    const user = await res.json()
    if (!user?.id) {
      return NextResponse.json({ error: 'No user in token' }, { status: 401 })
    }
    userId = user.id
    email = user.email || ''
  } catch {
    return NextResponse.json({ error: 'Auth check failed' }, { status: 500 })
  }

  const name = email ? email.split('@')[0] : 'Super Admin'
  const { error } = await supabaseAdmin
    .from('super_admins')
    .upsert(
      { auth_user_id: userId, name, email: email || `admin-${userId}@local`, is_active: true },
      { onConflict: 'auth_user_id' }
    )

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 400 })
  }
  return NextResponse.json({ ok: true, message: 'Super admin registered. Now unset ALLOW_SUPER_ADMIN_REGISTER and SUPER_ADMIN_BOOTSTRAP_SECRET, then log in again.' })
}
