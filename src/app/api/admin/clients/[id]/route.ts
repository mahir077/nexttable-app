import { createClient } from '@supabase/supabase-js'
import { requireEnv } from '@/lib/server-env'
import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { NextResponse } from 'next/server'

export async function PATCH(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params
    if (!id) {
      return NextResponse.json({ error: 'Missing client id' }, { status: 400 })
    }

    const cookieStore = await cookies()
    const supabase = createServerClient(
      requireEnv('NEXT_PUBLIC_SUPABASE_URL'),
      requireEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY'),
      {
        cookies: {
          getAll() {
            return cookieStore.getAll()
          },
          setAll(cookiesToSet) {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            )
          },
        },
      }
    )

    const token = _request.headers.get('Authorization')?.replace('Bearer ', '')
    const { data: { user }, error: userError } = token
      ? await supabase.auth.getUser(token)
      : await supabase.auth.getUser()
    if (userError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const adminCheck = createClient(
      requireEnv('NEXT_PUBLIC_SUPABASE_URL'),
      requireEnv('SUPABASE_SERVICE_ROLE_KEY'),
      { auth: { autoRefreshToken: false, persistSession: false } }
    )
    const { data: adminData } = await adminCheck
      .from('super_admins')
      .select('id')
      .eq('auth_user_id', user.id)
      .maybeSingle()

    if (!adminData) {
      return NextResponse.json({ error: 'Forbidden - super admin only' }, { status: 403 })
    }

    if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
      return NextResponse.json({ error: 'Server configuration error' }, { status: 500 })
    }

    const body = await _request.json().catch(() => ({})) as {
      is_active?: boolean
      payment_status?: string
      last_payment_date?: string
      next_payment_due?: string
      notes?: string
      plan_name?: string
      monthly_fee?: number
    }

    const updates: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    }
    if (typeof body.is_active === 'boolean') updates.is_active = body.is_active
    if (body.payment_status != null) updates.payment_status = body.payment_status
    if (body.last_payment_date != null) updates.last_payment_date = body.last_payment_date
    if (body.next_payment_due != null) updates.next_payment_due = body.next_payment_due
    if (body.notes !== undefined) updates.notes = body.notes
    if (body.plan_name != null) updates.plan_name = body.plan_name
    if (typeof body.monthly_fee === 'number' && body.monthly_fee >= 0) updates.monthly_fee = body.monthly_fee

    const supabaseAdmin = createClient(
      requireEnv('NEXT_PUBLIC_SUPABASE_URL'),
      requireEnv('SUPABASE_SERVICE_ROLE_KEY'),
      { auth: { autoRefreshToken: false, persistSession: false } }
    )

    const { data, error } = await supabaseAdmin
      .from('client_subscriptions')
      .update(updates)
      .eq('id', id)
      .select()
      .single()

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }
    return NextResponse.json({ success: true, data })
  } catch (e) {
    console.error('Admin clients PATCH error:', e)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
