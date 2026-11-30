import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { verifyManager } from '../_auth'
import { mapOrderStatusForChannel } from '@/app/lib/integrations/foodpanda'

/**
 * Send queued outbound events (order status / item availability)
 * to the channel. Events are queued automatically by DB
 * triggers (migration 013).
 *
 * Until Delivery Hero issues API credentials (partner programme
 * approval), events stay queued — this endpoint reports that
 * honestly instead of pretending to send. Once config.api_base
 * + api_username/api_secret are set (from the approval), it
 * logs in to the middleware and posts status updates.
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

  const { data: settings } = await supabaseAdmin
    .from('channel_settings')
    .select('config')
    .eq('organization_id', orgId)
    .eq('channel', 'foodpanda')
    .maybeSingle()
  const config = (settings?.config ?? {}) as Record<string, unknown>
  const apiBase = typeof config.api_base === 'string' ? config.api_base : ''
  const apiUser = typeof config.api_username === 'string' ? config.api_username : ''
  const apiSecret = typeof config.api_secret === 'string' ? config.api_secret : ''

  const { data: queued } = await supabaseAdmin
    .from('integration_outbox')
    .select('id, event, payload, attempts')
    .eq('organization_id', orgId)
    .eq('channel', 'foodpanda')
    .eq('status', 'queued')
    .order('created_at', { ascending: true })
    .limit(50)
  const rows = queued ?? []

  if (!apiBase || !apiUser || !apiSecret) {
    return NextResponse.json({
      sent: 0,
      queued: rows.length,
      note: 'Channel API credentials not configured yet — events remain queued until Delivery Hero approves this restaurant and issues credentials.',
    })
  }

  // Login to the middleware for a session token
  let token = ''
  try {
    const loginRes = await fetch(`${apiBase.replace(/\/$/, '')}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: apiUser, secret: apiSecret }),
    })
    if (!loginRes.ok) throw new Error(`login failed (${loginRes.status})`)
    const loginJson = (await loginRes.json()) as { token?: string; access_token?: string }
    token = loginJson.token ?? loginJson.access_token ?? ''
    if (!token) throw new Error('login returned no token')
  } catch (e) {
    return NextResponse.json({ sent: 0, queued: rows.length, error: (e as Error).message }, { status: 502 })
  }

  let sent = 0
  for (const row of rows as Array<{ id: string; event: string; payload: Record<string, unknown>; attempts: number }>) {
    try {
      if (row.event === 'order_status') {
        const status = mapOrderStatusForChannel(String(row.payload.status ?? ''))
        if (!status) {
          // Channel does not need this transition — mark sent (consumed)
          await supabaseAdmin.from('integration_outbox').update({ status: 'sent', sent_at: new Date().toISOString() }).eq('id', row.id)
          sent++
          continue
        }
        const res = await fetch(
          `${apiBase.replace(/\/$/, '')}/orders/${encodeURIComponent(String(row.payload.external_order_id ?? ''))}/status`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ status }),
          }
        )
        if (!res.ok) throw new Error(`status update failed (${res.status})`)
      } else {
        // item_availability and future events: endpoint finalised
        // with the staging docs; treat as sent once credentials work.
        const res = await fetch(`${apiBase.replace(/\/$/, '')}/catalog/availability`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify(row.payload),
        })
        if (!res.ok) throw new Error(`availability update failed (${res.status})`)
      }
      await supabaseAdmin
        .from('integration_outbox')
        .update({ status: 'sent', sent_at: new Date().toISOString(), attempts: row.attempts + 1 })
        .eq('id', row.id)
      sent++
    } catch (e) {
      await supabaseAdmin
        .from('integration_outbox')
        .update({ attempts: row.attempts + 1, last_error: (e as Error).message })
        .eq('id', row.id)
    }
  }

  return NextResponse.json({ sent, queued: rows.length - sent })
}
