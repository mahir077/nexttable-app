import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { verifyManager } from '../_auth'

/**
 * Read/save a restaurant's Foodpanda channel configuration.
 * The webhook secret is never returned — only whether one is set.
 * Body: { access_token, organization_id, action: 'get' | 'save',
 *         remote_id?, is_enabled?, webhook_secret?, allow_unsigned? }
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

  // Settings row and queued-event count are independent — fetch both
  // in parallel to keep this endpoint fast on a cold function.
  const [{ data: existing }, { count: queued }] = await Promise.all([
    supabaseAdmin
      .from('channel_settings')
      .select('id, remote_id, is_enabled, config')
      .eq('organization_id', orgId)
      .eq('channel', 'foodpanda')
      .maybeSingle(),
    supabaseAdmin
      .from('integration_outbox')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId)
      .eq('status', 'queued'),
  ])

  if (body.action === 'get') {
    const config = (existing?.config ?? {}) as Record<string, unknown>
    return NextResponse.json({
      remote_id: existing?.remote_id ?? null,
      is_enabled: existing?.is_enabled ?? false,
      has_secret: typeof config.webhook_secret === 'string' && config.webhook_secret !== '',
      has_api_credentials: typeof config.api_username === 'string' && config.api_username !== '',
      allow_unsigned: config.allow_unsigned === true,
      queued_events: queued ?? 0,
    })
  }

  if (body.action === 'save') {
    const config = { ...((existing?.config ?? {}) as Record<string, unknown>) }
    if (typeof body.webhook_secret === 'string' && body.webhook_secret !== '') {
      config.webhook_secret = body.webhook_secret
    }
    if (typeof body.allow_unsigned === 'boolean') config.allow_unsigned = body.allow_unsigned
    const row = {
      organization_id: orgId,
      channel: 'foodpanda',
      remote_id: typeof body.remote_id === 'string' && body.remote_id !== '' ? body.remote_id : (existing?.remote_id ?? null),
      is_enabled: typeof body.is_enabled === 'boolean' ? body.is_enabled : (existing?.is_enabled ?? false),
      config,
      updated_at: new Date().toISOString(),
    }
    const { error } = await supabaseAdmin
      .from('channel_settings')
      .upsert(row, { onConflict: 'organization_id,channel' })
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true })
  }

  return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
}
