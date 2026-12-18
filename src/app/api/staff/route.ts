import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase-admin'

/**
 * Staff management API (owner/manager only).
 *
 * Creating a staff account needs the service role (auth.admin),
 * so it cannot be done from the browser. Every call carries the
 * caller's access_token; we resolve the caller, look up their
 * staff row in the target organization, and require owner/manager.
 *
 * POST body: { access_token, organization_id, action, ... }
 *   action 'list'   -> { staff: [...] }
 *   action 'create' -> { email, password, name, role } -> { staff }
 *   action 'update' -> { staff_id, role?, is_active? } -> { staff }
 */

const STAFF_ROLES = ['owner', 'manager', 'cashier', 'waiter', 'kitchen', 'staff'] as const

async function getAuthUserId(accessToken: string | undefined): Promise<string | null> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!url || !anonKey || !accessToken) return null
  try {
    // Bounded wait: an unbounded fetch here can hang the whole
    // request when the auth endpoint is slow from the server network.
    const res = await fetch(`${url}/auth/v1/user`, {
      headers: { Authorization: `Bearer ${accessToken}`, apikey: anonKey },
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) return null
    const user = await res.json()
    return user?.id ?? null
  } catch {
    return null
  }
}

export async function POST(request: NextRequest) {
  if (!supabaseAdmin) {
    return NextResponse.json({ error: 'Server config missing' }, { status: 500 })
  }
  const body = await request.json().catch(() => null)
  const organizationId = body?.organization_id as string | undefined
  const action = body?.action as string | undefined
  if (!organizationId || !action) {
    return NextResponse.json({ error: 'organization_id and action are required' }, { status: 400 })
  }

  const callerAuthId = await getAuthUserId(body?.access_token)
  if (!callerAuthId) {
    return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  }

  // Caller must be owner/manager of this org (or a super admin)
  const { data: callerRow } = await supabaseAdmin
    .from('users')
    .select('id, role')
    .eq('auth_user_id', callerAuthId)
    .eq('organization_id', organizationId)
    .maybeSingle()
  let allowed = callerRow && ['owner', 'manager'].includes(callerRow.role as string)
  if (!allowed) {
    // Branch owner/manager: profile lives in the main org, access
    // to this org comes from the membership row.
    const { data: profile } = await supabaseAdmin
      .from('users')
      .select('id')
      .eq('auth_user_id', callerAuthId)
      .maybeSingle()
    if (profile) {
      const { data: membership } = await supabaseAdmin
        .from('user_organizations')
        .select('role')
        .eq('user_id', profile.id)
        .eq('organization_id', organizationId)
        .eq('is_active', true)
        .maybeSingle()
      allowed = !!membership && ['owner', 'manager'].includes(membership.role as string)
    }
  }
  if (!allowed) {
    const { data: sa } = await supabaseAdmin
      .from('super_admins')
      .select('id')
      .eq('auth_user_id', callerAuthId)
      .eq('is_active', true)
      .maybeSingle()
    allowed = !!sa
  }
  if (!allowed) {
    return NextResponse.json({ error: 'Only the owner or a manager can manage staff' }, { status: 403 })
  }

  try {
    if (action === 'list') {
      const { data, error } = await supabaseAdmin
        .from('users')
        .select('id, auth_user_id, name, email, role, is_active, created_at')
        .eq('organization_id', organizationId)
        .is('deleted_at', null)
        .order('created_at', { ascending: true })
      if (error) throw error
      return NextResponse.json({ staff: data ?? [] })
    }

    if (action === 'create') {
      const email = String(body?.email ?? '').trim()
      const password = String(body?.password ?? '')
      const name = String(body?.name ?? '').trim()
      const role = String(body?.role ?? 'staff')
      if (!email || password.length < 6 || !name) {
        return NextResponse.json({ error: 'Name, email and a 6+ character password are required' }, { status: 400 })
      }
      if (!STAFF_ROLES.includes(role as (typeof STAFF_ROLES)[number])) {
        return NextResponse.json({ error: 'Invalid role' }, { status: 400 })
      }
      const { data: created, error: createErr } = await supabaseAdmin.auth.admin.createUser({
        email, password, email_confirm: true, user_metadata: { name },
      })
      if (createErr || !created?.user) {
        return NextResponse.json({ error: createErr?.message ?? 'Could not create user' }, { status: 400 })
      }
      const authId = created.user.id
      const { data: staffRow, error: rowErr } = await supabaseAdmin
        .from('users')
        .insert({ auth_user_id: authId, organization_id: organizationId, name, email, role })
        .select('id, auth_user_id, name, email, role, is_active, created_at')
        .single()
      if (rowErr) {
        await supabaseAdmin.auth.admin.deleteUser(authId)
        return NextResponse.json({ error: rowErr.message }, { status: 400 })
      }
      // Canonical identity (migration 016): user_organizations.user_id
      // is the public.users PROFILE id — its FK references users(id).
      // This previously inserted the auth UUID, which violates the FK
      // and failed silently (the error was never checked), leaving
      // staff without a membership row.
      const { error: membErr } = await supabaseAdmin
        .from('user_organizations')
        .insert({ user_id: staffRow.id, organization_id: organizationId, role })
      if (membErr) {
        await supabaseAdmin.from('users').delete().eq('id', staffRow.id)
        await supabaseAdmin.auth.admin.deleteUser(authId)
        return NextResponse.json({ error: membErr.message }, { status: 400 })
      }
      return NextResponse.json({ staff: staffRow })
    }

    if (action === 'update') {
      const staffId = body?.staff_id as string | undefined
      if (!staffId) {
        return NextResponse.json({ error: 'staff_id is required' }, { status: 400 })
      }
      const patch: Record<string, unknown> = {}
      if (typeof body?.role === 'string') {
        if (!STAFF_ROLES.includes(body.role)) {
          return NextResponse.json({ error: 'Invalid role' }, { status: 400 })
        }
        patch.role = body.role
      }
      if (typeof body?.is_active === 'boolean') patch.is_active = body.is_active
      if (Object.keys(patch).length === 0) {
        return NextResponse.json({ error: 'Nothing to update' }, { status: 400 })
      }
      const { data: staffRow, error: updErr } = await supabaseAdmin
        .from('users')
        .update(patch)
        .eq('id', staffId)
        .eq('organization_id', organizationId)
        .select('id, auth_user_id, name, email, role, is_active, created_at')
        .single()
      if (updErr || !staffRow) {
        return NextResponse.json({ error: updErr?.message ?? 'Staff not found' }, { status: 400 })
      }
      if (typeof body?.is_active === 'boolean' && staffRow.auth_user_id) {
        // Deactivation also blocks sign-in at the auth level.
        await supabaseAdmin.auth.admin.updateUserById(staffRow.auth_user_id as string, {
          ban_duration: body.is_active ? 'none' : '876000h',
        })
        if (typeof patch.role === 'string') {
          await supabaseAdmin
            .from('user_organizations')
            .update({ role: patch.role })
            .eq('user_id', staffRow.id)
            .eq('organization_id', organizationId)
        }
      } else if (typeof patch.role === 'string' && staffRow.auth_user_id) {
        await supabaseAdmin
          .from('user_organizations')
          .update({ role: patch.role })
          .eq('user_id', staffRow.id)
          .eq('organization_id', organizationId)
      }
      return NextResponse.json({ staff: staffRow })
    }

    return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
  } catch (e) {
    return NextResponse.json({ error: (e as Error)?.message ?? 'Staff API failed' }, { status: 500 })
  }
}
