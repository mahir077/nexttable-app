'use client'

// Offline-first queue for NextTable (painkiller: internet গেলেও bill চলবে).
// Orders taken offline and payments settled offline are stored on the
// device and synced automatically when the connection returns.
// - create_order ops carry the full order payload + items; the
//   client-generated order_number is the idempotency key, so a retry
//   after a half-finished sync never duplicates the bill.
// - settle ops replay the atomic complete_order_payment RPC; the RPC
//   itself rejects already-paid orders, so stock can't deduct twice.

import { supabase } from '@/lib/supabase-client'

export type OfflineOp =
  | {
      id: string
      kind: 'create_order'
      orgId: string
      payload: Record<string, unknown>
      items: Array<Record<string, unknown>>
      tableId: string | null
      createdAt: number
    }
  | {
      id: string
      kind: 'settle'
      orgId: string
      rpcArgs: Record<string, unknown>
      createdAt: number
    }

const QUEUE_KEY = 'nexttable.offlineQueue.v1'
const listeners = new Set<() => void>()

export function isOnline(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine
}

export function getQueue(): OfflineOp[] {
  try {
    const raw = localStorage.getItem(QUEUE_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function saveQueue(queue: OfflineOp[]) {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(queue))
  } catch {
    // storage full/unavailable — nothing safe to do
  }
  listeners.forEach(fn => fn())
}

export function enqueue(op: OfflineOp) {
  saveQueue([...getQueue(), op])
}

export function pendingCount(): number {
  return getQueue().length
}

export function onQueueChange(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

let flushing = false

export async function flushQueue(): Promise<{ synced: number; remaining: number }> {
  if (flushing || !isOnline()) return { synced: 0, remaining: pendingCount() }
  flushing = true
  let synced = 0
  try {
    let queue = getQueue()
    while (queue.length > 0) {
      const op = queue[0]
      const ok = await runOp(op)
      if (!ok) break // keep order; retry later
      queue = queue.slice(1)
      saveQueue(queue)
      synced += 1
    }
    return { synced, remaining: queue.length }
  } finally {
    flushing = false
  }
}

async function runOp(op: OfflineOp): Promise<boolean> {
  try {
    if (op.kind === 'create_order') {
      const orderNumber = String(op.payload.order_number ?? '')
      // Idempotency: if a previous sync already created it, skip.
      const { data: existing } = await supabase
        .from('orders')
        .select('id')
        .eq('organization_id', op.orgId)
        .eq('order_number', orderNumber)
        .maybeSingle()
      let orderId = existing?.id as string | undefined
      if (!orderId) {
        const { data, error } = await supabase
          .from('orders')
          .insert(op.payload)
          .select('id')
          .single()
        if (error || !data) return false
        orderId = data.id
        const items = op.items.map(i => ({ ...i, order_id: orderId }))
        const { error: itemsError } = await supabase.from('order_items').insert(items)
        if (itemsError) return false
      }
      if (op.tableId) {
        await supabase
          .from('tables')
          .update({ status: 'occupied' })
          .eq('id', op.tableId)
          .eq('organization_id', op.orgId)
      }
      return true
    }
    // settle
    const { error } = await supabase.rpc('complete_order_payment', op.rpcArgs)
    if (!error) return true
    // Already paid (e.g. settled from another device) = done, drop it.
    const msg = (error.message || '').toLowerCase()
    if (msg.includes('already') && msg.includes('paid')) return true
    return false
  } catch {
    return false
  }
}

// Small read-cache so POS can open with menu/tables while offline.
const CACHE_PREFIX = 'nexttable.cache.'

export function cacheSet(key: string, value: unknown) {
  try {
    localStorage.setItem(CACHE_PREFIX + key, JSON.stringify(value))
  } catch {
    // ignore
  }
}

export function cacheGet<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(CACHE_PREFIX + key)
    return raw ? (JSON.parse(raw) as T) : null
  } catch {
    return null
  }
}
