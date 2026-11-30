/**
 * Foodpanda (Delivery Hero) integration helpers.
 *
 * Pure functions only — no DB access here (API routes do that).
 * Field extraction is deliberately tolerant: Delivery Hero's
 * Plugin API payloads vary slightly by market/version, so the
 * normalizer accepts the common spellings and keeps the raw
 * payload for debugging.
 */
import { createHmac, timingSafeEqual } from 'crypto'

export interface NormalizedOrderItem {
  remoteId: string | null
  name: string
  quantity: number
  unitPrice: number
}

export interface NormalizedOrder {
  externalId: string
  customerName: string | null
  customerPhone: string | null
  deliveryAddress: string | null
  items: NormalizedOrderItem[]
  total: number
  raw: unknown
}

type Rec = Record<string, unknown>

function rec(v: unknown): Rec {
  return v && typeof v === 'object' ? (v as Rec) : {}
}
function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null
}
function num(v: unknown): number {
  const n = typeof v === 'string' ? parseFloat(v) : (v as number)
  return typeof n === 'number' && Number.isFinite(n) ? n : 0
}
function pick(o: Rec, keys: string[]): unknown {
  for (const k of keys) {
    if (o[k] !== undefined && o[k] !== null) return o[k]
  }
  return undefined
}

/** Normalize an inbound channel order payload into our shape. Throws if it has no external id or no items. */
export function normalizeChannelOrder(payload: unknown): NormalizedOrder {
  const root = rec(payload)
  const order = Object.keys(rec(root.order)).length ? rec(root.order) : root

  const externalId =
    str(pick(order, ['id', 'orderId', 'order_id', 'code', 'remoteId', 'remote_id'])) ??
    str(pick(root, ['id', 'orderId']))
  if (!externalId) throw new Error('payload has no order id')

  const customer = rec(pick(order, ['customer', 'consumer', 'user']))
  const customerName =
    str(pick(customer, ['name', 'fullName', 'full_name'])) ??
    str(pick(order, ['customerName', 'customer_name']))
  const customerPhone =
    str(pick(customer, ['phone', 'mobile', 'phoneNumber', 'phone_number'])) ??
    str(pick(order, ['customerPhone', 'customer_phone']))
  const addrRaw = pick(order, ['deliveryAddress', 'delivery_address', 'address'])
  const deliveryAddress =
    str(addrRaw) ??
    (addrRaw && typeof addrRaw === 'object'
      ? str(pick(rec(addrRaw), ['text', 'formatted', 'street', 'address']))
      : null) ??
    str(pick(customer, ['address']))

  const rawItems = pick(order, ['items', 'products', 'orderItems', 'order_items'])
  const items: NormalizedOrderItem[] = (Array.isArray(rawItems) ? rawItems : []).map((it) => {
    const item = rec(it)
    const unitPrice = num(pick(item, ['unitPrice', 'unit_price', 'price']))
    return {
      remoteId: str(pick(item, ['remoteId', 'remote_id', 'id', 'sku', 'code'])),
      name: str(pick(item, ['name', 'title', 'itemName', 'item_name'])) ?? 'Item',
      quantity: Math.max(1, Math.round(num(pick(item, ['quantity', 'count', 'qty'])) || 1)),
      unitPrice,
    }
  })
  if (items.length === 0) throw new Error('payload has no items')

  const priceObj = rec(pick(order, ['price', 'prices', 'totals']))
  const total =
    num(pick(order, ['total', 'grandTotal', 'grand_total', 'totalAmount'])) ||
    num(pick(priceObj, ['total', 'grandTotal', 'payable', 'totalAmount'])) ||
    items.reduce((s, i) => s + i.unitPrice * i.quantity, 0)

  return { externalId, customerName, customerPhone, deliveryAddress, items, total, raw: payload }
}

/** Verify a Delivery Hero style HMAC-SHA256 webhook signature (hex, optional "sha256=" prefix). */
export function verifyWebhookSignature(rawBody: string, signatureHeader: string | null, secret: string): boolean {
  if (!signatureHeader || !secret) return false
  const given = signatureHeader.replace(/^sha256=/, '').trim().toLowerCase()
  const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')
  const a = Buffer.from(given, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * Map our internal order status to the channel's update values
 * (Delivery Hero: accepted / prepared / picked_up / rejected).
 * Returns null when the channel does not need this transition.
 */
export function mapOrderStatusForChannel(internal: string): string | null {
  switch (internal) {
    case 'preparing':
      return 'accepted'
    case 'ready':
      return 'prepared'
    case 'served':
    case 'paid':
      return 'picked_up'
    case 'rejected':
    case 'cancelled':
      return 'rejected'
    default:
      return null
  }
}

export interface CatalogItem {
  id: string
  name: string
  name_bangla: string | null
  price: number
  is_available: boolean
  category_id: string | null
}
export interface CatalogCategory {
  id: string
  name: string
}

/**
 * Build a channel catalog export in the shape of Delivery Hero's
 * catalog import (categories with nested products). Uses the
 * channel remote id where a mapping exists, else our item id —
 * so the export is usable for portal upload / aggregator
 * onboarding even before API approval.
 */
export function buildChannelCatalog(
  categories: CatalogCategory[],
  items: CatalogItem[],
  remoteIdByItemId: Map<string, string>
) {
  const byCategory = new Map<string, CatalogItem[]>()
  for (const item of items) {
    const key = item.category_id ?? '__uncategorized__'
    if (!byCategory.has(key)) byCategory.set(key, [])
    byCategory.get(key)!.push(item)
  }
  const toProduct = (item: CatalogItem) => ({
    remoteId: remoteIdByItemId.get(item.id) ?? item.id,
    name: item.name,
    nameBangla: item.name_bangla,
    price: item.price,
    available: item.is_available,
  })
  return {
    menus: [
      {
        name: 'Main Menu',
        categories: [
          ...categories.map((c) => ({
            remoteId: c.id,
            name: c.name,
            products: (byCategory.get(c.id) ?? []).map(toProduct),
          })),
          ...(byCategory.has('__uncategorized__')
            ? [{ remoteId: '__uncategorized__', name: 'Other', products: byCategory.get('__uncategorized__')!.map(toProduct) }]
            : []),
        ],
      },
    ],
  }
}
