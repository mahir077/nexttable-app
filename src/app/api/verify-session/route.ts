import { NextRequest, NextResponse } from 'next/server'

/**
 * Single login verification round trip.
 *
 * Replaces the old sequential client flow (GET /api/verify-admin, then
 * POST /api/verify-user — two Netlify function invocations, each doing its
 * own auth lookup and sequential REST queries). Here the token is verified
 * once, the super-admin and profile lookups run in parallel, and only the
 * membership → organizations chain stays sequential (it is dependent).
 *
 * POST { access_token } →
 *   { isAdmin, isUser, organizationId, organizations: [{id,name,display_name}] }
 */
export async function POST(request: NextRequest) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !anonKey || !serviceRoleKey) {
    return NextResponse.json(
      { isAdmin: false, isUser: false, organizationId: null, organizations: [] },
      { status: 500 }
    )
  }

  const body = await request.json().catch(() => null)
  const accessToken = body?.access_token as string | undefined
  if (!accessToken?.length) {
    return NextResponse.json(
      { isAdmin: false, isUser: false, organizationId: null, organizations: [] },
      { status: 401 }
    )
  }

  // Verify the token with Supabase Auth (never trust the JWT payload alone).
  let userId: string | null = null
  try {
    const res = await fetch(`${url}/auth/v1/user`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        apikey: anonKey,
      },
    })
    if (res.ok) {
      const user = await res.json().catch(() => null)
      userId = user?.id ?? null
    }
  } catch {
    userId = null
  }
  if (!userId) {
    return NextResponse.json(
      { isAdmin: false, isUser: false, organizationId: null, organizations: [] },
      { status: 401 }
    )
  }

  const serviceHeaders = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json',
  }
  const rest = async (path: string): Promise<unknown[]> => {
    try {
      const res = await fetch(`${url}/rest/v1/${path}`, { headers: serviceHeaders })
      const data = await res.json().catch(() => [])
      return Array.isArray(data) ? data : []
    } catch {
      return []
    }
  }

  // Independent lookups in parallel.
  const [adminRows, userRows] = await Promise.all([
    rest(`super_admins?auth_user_id=eq.${encodeURIComponent(userId)}&select=id,is_active`),
    rest(`users?auth_user_id=eq.${encodeURIComponent(userId)}&select=id,organization_id`),
  ])

  const isAdmin =
    adminRows.length > 0 &&
    (adminRows[0] as { is_active?: boolean }).is_active !== false
  if (isAdmin) {
    return NextResponse.json({
      isAdmin: true,
      isUser: false,
      organizationId: null,
      organizations: [],
    })
  }

  const userRow = (userRows[0] as { id: string; organization_id: string | null } | undefined) ?? null
  if (!userRow) {
    return NextResponse.json({
      isAdmin: false,
      isUser: false,
      organizationId: null,
      organizations: [],
    })
  }

  const uoRows = (await rest(
    `user_organizations?user_id=eq.${encodeURIComponent(userRow.id)}&select=organization_id`
  )) as { organization_id: string }[]
  const orgIds = [...new Set(uoRows.map((r) => r.organization_id).filter(Boolean))]

  let organizations: { id: string; name: string; display_name: string }[] = []
  if (orgIds.length > 0) {
    const inFilter = orgIds.map((id) => encodeURIComponent(id)).join(',')
    const orgRows = (await rest(
      `organizations?id=in.(${inFilter})&select=id,name`
    )) as { id: string; name: string }[]
    organizations = orgRows.map((o) => ({
      id: o.id,
      name: o.name,
      display_name: o.name,
    }))
  }

  return NextResponse.json({
    isAdmin: false,
    isUser: true,
    organizationId: userRow.organization_id ?? '',
    organizations,
  })
}
