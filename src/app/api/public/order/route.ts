import { NextResponse } from 'next/server'

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
}
export async function OPTIONS() {
  return new NextResponse(null, { headers: CORS })
}
import { serviceClient, orgBySlug } from '@/lib/public-site'

// Public website order intake. Prices are ALWAYS read server-side
// from menu_items — client-sent prices are ignored.
export async function POST(request: Request) {
  const body = await request.json().catch(() => ({})) as {
    slug?: string
    customerName?: string
    customerPhone?: string
    address?: string
    note?: string
    orderKey?: string
    items?: Array<{ menu_item_id: string; quantity: number }>
  }

  if (!body.slug || !body.customerName || !body.customerPhone || !body.items?.length) {
    return NextResponse.json({ error: 'Name, phone and at least one item required' }, { status: 400 })
  }
  if (body.items.length > 50) {
    return NextResponse.json({ error: 'Too many items' }, { status: 400 })
  }

  const org = await orgBySlug(body.slug)
  if (!org || !org.website_enabled) {
    return NextResponse.json({ error: 'Restaurant website not found or not enabled' }, { status: 404 })
  }

  const supabase = serviceClient()
  const ids = body.items.map(i => i.menu_item_id)
  const { data: menuItems } = await supabase
    .from('menu_items')
    .select('id, name, price')
    .eq('organization_id', org.id)
    .eq('is_available', true)
    .in('id', ids)

  if (!menuItems || menuItems.length !== new Set(ids).size) {
    return NextResponse.json({ error: 'Some items are not available' }, { status: 400 })
  }

  const priceOf = new Map(menuItems.map(m => [m.id, m]))
  let total = 0
  const lines = body.items.map(i => {
    const qty = Math.max(1, Math.min(99, Math.floor(Number(i.quantity) || 1)))
    const item = priceOf.get(i.menu_item_id)!
    total += Number(item.price) * qty
    return { menu_item_id: item.id, item_name: item.name, quantity: qty, unit_price: Number(item.price), item_price: Number(item.price) }
  })

  // Idempotency (NextConnect order-key pattern): same key = same order
  const orderNumber = body.orderKey && /^[A-Za-z0-9-]{8,64}$/.test(body.orderKey)
    ? `WEB-${body.orderKey}`
    : `WEB-${Date.now()}`
  const { data: existing } = await supabase
    .from('orders')
    .select('order_number, total')
    .eq('organization_id', org.id)
    .eq('channel', 'website')
    .eq('external_order_id', orderNumber)
    .maybeSingle()
  if (existing) {
    return NextResponse.json({ success: true, order_number: existing.order_number, total: Number(existing.total), duplicate: true })
  }
  const deliveryCharge = Number(org.delivery_charge ?? 0)
  const { data: order, error: orderError } = await supabase
    .from('orders')
    .insert({
      organization_id: org.id,
      order_number: orderNumber,
      order_type: 'takeaway',
      channel: 'website',
      external_order_id: orderNumber,
      customer_name: body.customerName,
      customer_phone: body.customerPhone,
      notes: [body.address ? `ঠিকানা: ${body.address}` : '', body.note ?? ''].filter(Boolean).join(' | ') || null,
      subtotal: total,
      delivery_charge: deliveryCharge,
      total: total + deliveryCharge,
      status: 'pending',
    })
    .select('id, order_number')
    .single()

  if (orderError || !order) {
    return NextResponse.json({ error: orderError?.message ?? 'Order failed' }, { status: 500 })
  }

  const { error: itemsError } = await supabase.from('order_items').insert(
    lines.map(l => ({ ...l, order_id: order.id, organization_id: org.id }))
  )
  if (itemsError) {
    await supabase.from('orders').delete().eq('id', order.id)
    return NextResponse.json({ error: itemsError.message }, { status: 500 })
  }

  return NextResponse.json({ success: true, order_number: order.order_number, total: total + deliveryCharge, delivery_charge: deliveryCharge }, { headers: CORS })
}
