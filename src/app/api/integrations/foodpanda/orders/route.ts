import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { normalizeChannelOrder, verifyWebhookSignature } from '@/app/lib/integrations/foodpanda'

/**
 * Foodpanda (Delivery Hero) inbound order webhook.
 *
 * The channel calls this when a new order is placed. We:
 *   1. resolve the restaurant from the vendor remote id
 *      (payload field vendorCode/remoteId/restaurantId, header
 *      x-remote-id, or ?remote_id= — or the single enabled
 *      configuration when there is exactly one)
 *   2. verify the HMAC-SHA256 signature when a webhook secret
 *      is configured for that restaurant
 *   3. create the order + items exactly once (idempotent on
 *      external_order_id; the DB unique index backs this up)
 *
 * The order lands in the Kitchen like any other, with
 * channel='foodpanda' and order_type='delivery'.
 */

export async function GET() {
  return NextResponse.json({ ok: true, channel: 'foodpanda', endpoint: 'order-webhook' })
}

export async function POST(request: NextRequest) {
  if (!supabaseAdmin) {
    return NextResponse.json({ error: 'Server config missing' }, { status: 500 })
  }

  const rawBody = await request.text()
  let payload: unknown
  try {
    payload = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const root = (payload ?? {}) as Record<string, unknown>
  const orderObj = (root.order ?? root) as Record<string, unknown>
  const remoteId =
    (typeof orderObj.vendorCode === 'string' && orderObj.vendorCode) ||
    (typeof orderObj.remoteId === 'string' && orderObj.remoteId) ||
    (typeof orderObj.restaurantId === 'string' && orderObj.restaurantId) ||
    (typeof root.vendorCode === 'string' && root.vendorCode) ||
    request.headers.get('x-remote-id') ||
    request.nextUrl.searchParams.get('remote_id') ||
    null

  // Resolve channel settings
  let settingsQuery = supabaseAdmin
    .from('channel_settings')
    .select('organization_id, remote_id, is_enabled, config')
    .eq('channel', 'foodpanda')
    .eq('is_enabled', true)
  if (remoteId) settingsQuery = settingsQuery.eq('remote_id', remoteId)
  const { data: settingsRows, error: settingsErr } = await settingsQuery.limit(2)
  if (settingsErr) {
    return NextResponse.json({ error: 'Config lookup failed' }, { status: 500 })
  }
  if (!settingsRows || settingsRows.length === 0) {
    return NextResponse.json({ error: 'Channel not configured for this vendor' }, { status: 404 })
  }
  if (!remoteId && settingsRows.length > 1) {
    return NextResponse.json({ error: 'remote_id is required (multiple vendors configured)' }, { status: 400 })
  }
  const settings = settingsRows[0] as {
    organization_id: string
    config: Record<string, unknown> | null
  }
  const orgId = settings.organization_id
  const config = settings.config ?? {}

  // Signature check
  const secret = typeof config.webhook_secret === 'string' ? config.webhook_secret : ''
  if (secret) {
    const sig = request.headers.get('x-dh-signature') ?? request.headers.get('x-signature')
    if (!verifyWebhookSignature(rawBody, sig, secret)) {
      return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
    }
  } else if (config.allow_unsigned !== true) {
    return NextResponse.json(
      { error: 'Webhook secret not configured for this restaurant (Settings → Integrations)' },
      { status: 503 }
    )
  }

  // Normalize + idempotency
  let normalized
  try {
    normalized = normalizeChannelOrder(payload)
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 422 })
  }

  const { data: existing } = await supabaseAdmin
    .from('orders')
    .select('id')
    .eq('organization_id', orgId)
    .eq('channel', 'foodpanda')
    .eq('external_order_id', normalized.externalId)
    .maybeSingle()
  if (existing) {
    return NextResponse.json({ received: true, duplicate: true, order_id: existing.id })
  }

  const { data: order, error: orderErr } = await supabaseAdmin
    .from('orders')
    .insert({
      organization_id: orgId,
      channel: 'foodpanda',
      external_order_id: normalized.externalId,
      order_number: `FP-${normalized.externalId}`,
      order_type: 'delivery',
      status: 'pending',
      subtotal: normalized.total,
      total: normalized.total,
      customer_name: normalized.customerName,
      customer_phone: normalized.customerPhone,
      delivery_address: normalized.deliveryAddress,
    })
    .select('id')
    .single()
  if (orderErr || !order) {
    // Unique-index race: another delivery of the same webhook won
    if ((orderErr as { code?: string } | null)?.code === '23505') {
      return NextResponse.json({ received: true, duplicate: true })
    }
    return NextResponse.json({ error: orderErr?.message ?? 'Order insert failed' }, { status: 500 })
  }

  // Map items to menu items where a channel mapping exists
  const remoteIds = normalized.items.map((i) => i.remoteId).filter(Boolean) as string[]
  const mapByRemote = new Map<string, string>()
  if (remoteIds.length) {
    const { data: maps } = await supabaseAdmin
      .from('channel_menu_map')
      .select('remote_id, menu_item_id')
      .eq('organization_id', orgId)
      .eq('channel', 'foodpanda')
      .in('remote_id', remoteIds)
    for (const m of maps ?? []) {
      mapByRemote.set((m as { remote_id: string }).remote_id, (m as { menu_item_id: string }).menu_item_id)
    }
  }

  const itemRows = normalized.items.map((i) => ({
    organization_id: orgId,
    order_id: order.id,
    menu_item_id: i.remoteId ? (mapByRemote.get(i.remoteId) ?? null) : null,
    item_name: i.name,
    quantity: i.quantity,
    unit_price: i.unitPrice,
    item_price: i.unitPrice,
    subtotal: i.unitPrice * i.quantity,
    status: 'pending',
  }))
  const { error: itemsErr } = await supabaseAdmin.from('order_items').insert(itemRows)
  if (itemsErr) {
    return NextResponse.json({ error: 'Order items failed: ' + itemsErr.message, order_id: order.id }, { status: 500 })
  }

  return NextResponse.json({ received: true, order_id: order.id })
}
