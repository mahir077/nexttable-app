import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { verifyManager } from '../_auth'
import { buildChannelCatalog } from '@/app/lib/integrations/foodpanda'

/**
 * Export this restaurant's menu in the channel catalog shape
 * (Delivery Hero catalog-import structure). Used for portal
 * upload / aggregator onboarding and, once approved, as the
 * payload for catalog sync.
 * Body: { access_token, organization_id }
 */
export async function POST(request: NextRequest) {
  if (!supabaseAdmin) {
    return NextResponse.json({ error: 'Server config missing' }, { status: 500 })
  }
  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }
  const orgId = String(body.organization_id ?? '')
  try {
    await verifyManager(String(body.access_token ?? ''), orgId)
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 403 })
  }

  const [{ data: categories }, { data: items }, { data: maps }] = await Promise.all([
    supabaseAdmin.from('categories').select('id, name').eq('organization_id', orgId),
    supabaseAdmin
      .from('menu_items')
      .select('id, name, name_bangla, price, is_available, category_id')
      .eq('organization_id', orgId),
    supabaseAdmin
      .from('channel_menu_map')
      .select('remote_id, menu_item_id')
      .eq('organization_id', orgId)
      .eq('channel', 'foodpanda'),
  ])

  const remoteIdByItemId = new Map<string, string>(
    (maps ?? []).map((m) => [(m as { menu_item_id: string }).menu_item_id, (m as { remote_id: string }).remote_id])
  )
  const catalog = buildChannelCatalog(categories ?? [], items ?? [], remoteIdByItemId)
  return NextResponse.json(catalog)
}
