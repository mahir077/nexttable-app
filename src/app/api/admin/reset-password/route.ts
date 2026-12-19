import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { requireEnv } from '@/lib/server-env'

// Super admin sets a new password for a client owner.
// (Original passwords are hashed and can never be shown.)
export async function POST(request: Request) {
  const url = requireEnv('NEXT_PUBLIC_SUPABASE_URL')
  const serviceKey = requireEnv('SUPABASE_SERVICE_ROLE_KEY')
  const admin = createClient(url, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })

  const token = request.headers.get('Authorization')?.replace('Bearer ', '')
  if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { data: { user }, error: userError } = await admin.auth.getUser(token)
  if (userError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { data: adminRow } = await admin
    .from('super_admins')
    .select('id')
    .eq('auth_user_id', user.id)
    .maybeSingle()
  if (!adminRow) return NextResponse.json({ error: 'Forbidden - super admin only' }, { status: 403 })

  const body = await request.json().catch(() => ({})) as { authUserId?: string; newPassword?: string }
  if (!body.authUserId || !body.newPassword || body.newPassword.length < 6) {
    return NextResponse.json({ error: 'User and password (min 6 chars) required' }, { status: 400 })
  }

  const { error } = await admin.auth.admin.updateUserById(body.authUserId, {
    password: body.newPassword,
  })
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ success: true })
}
