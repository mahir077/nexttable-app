'use client'

import { useState, useEffect, useCallback } from 'react'
import Link from 'next/link'
import { supabase, ensureSession } from '@/lib/supabase-client'
import { useAuth } from '@/contexts/AuthContext'

interface PendingOrder {
  id: string
  order_number: string
  channel: string | null
  order_type: string | null
  customer_name: string | null
  customer_phone: string | null
  total: number
  status: string
  created_at: string
}

export default function PendingOrders() {
  const { organization } = useAuth()
  const orgId = organization?.id ?? (typeof window !== 'undefined' ? localStorage.getItem('current_organization_id') : null)
  const [pending, setPending] = useState<PendingOrder[]>([])
  const [busyId, setBusyId] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!orgId) return
    await ensureSession()
    const { data } = await supabase
      .from('orders')
      .select('id, order_number, channel, order_type, customer_name, customer_phone, total, status, created_at')
      .eq('organization_id', orgId)
      .in('status', ['pending', 'ready', 'served'])
      .order('created_at', { ascending: false })
      .limit(30)
    setPending((data ?? []) as PendingOrder[])
  }, [orgId])

  useEffect(() => {
    void load()
    const timer = setInterval(load, 15000)
    return () => clearInterval(timer)
  }, [load])

  const setStatus = async (order: PendingOrder, status: string) => {
    if (!orgId) return
    setBusyId(order.id)
    await ensureSession()
    await supabase
      .from('orders')
      .update({ status })
      .eq('id', order.id)
      .eq('organization_id', orgId)
    setBusyId(null)
    void load()
  }

  const printBill = (order: PendingOrder) => {
    const w = window.open('', '_blank', 'width=380,height=560')
    if (!w) return
    w.document.write(`<html><head><title>Bill ${order.order_number}</title></head>
      <body style="font-family:monospace;padding:16px">
      <h2 style="text-align:center;margin:0">${organization?.name ?? 'Restaurant'}</h2>
      <p style="text-align:center">🥡 Takeaway Bill</p><hr/>
      <p>Order: <b>${order.order_number}</b><br/>
      Customer: ${order.customer_name ?? '-'}<br/>
      Phone: ${order.customer_phone ?? '-'}<br/>
      Time: ${new Date(order.created_at).toLocaleString()}</p><hr/>
      <h3 style="text-align:right">Total: ৳${Number(order.total).toLocaleString()}</h3>
      <p style="text-align:center">ধন্যবাদ!</p>
      <script>window.print()</script></body></html>`)
    w.document.close()
  }

  const newOrders = pending.filter(o => o.status === 'pending')
  const takeawayPanel = pending.filter(o => o.status === 'ready' || o.status === 'served')

  const row = (order: PendingOrder) => (
    <div key={order.id} className="flex flex-wrap items-center gap-3 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2.5">
      <span className={`px-2 py-1 rounded-full text-xs font-black ${order.channel === 'website' ? 'bg-sky-100 text-sky-700' : 'bg-emerald-100 text-emerald-700'}`}>
        {order.channel === 'website' ? '🌐 Website' : '🧾 POS'}{order.order_type === 'takeaway' ? ' · 🥡 Takeaway' : order.order_type === 'dine-in' ? ' · 🍽️ Dine-in' : ''}
      </span>
      <div className="flex-1 min-w-[140px]">
        <div className="font-black text-slate-900 text-sm">{order.order_number}</div>
        <div className="text-xs font-semibold text-slate-500">
          {order.customer_name ?? 'Customer'}
          {order.customer_phone ? ` · ${order.customer_phone}` : ''}
          {' · '}{new Date(order.created_at).toLocaleTimeString('en-BD', { hour: 'numeric', minute: '2-digit' })}
        </div>
      </div>
      <span className={`px-2 py-1 rounded-full text-xs font-black ${order.status === 'ready' ? 'bg-emerald-600 text-white' : order.status === 'served' ? 'bg-slate-200 text-slate-700' : 'bg-amber-200 text-amber-900'}`}>
        {order.status === 'ready' ? '✅ Ready' : order.status === 'served' ? '🍽️ Served' : '⏳ Pending'}
      </span>
      <div className="font-black text-emerald-700">৳{Number(order.total).toLocaleString()}</div>

      {order.status === 'pending' && (
        <button
          type="button"
          disabled={busyId === order.id}
          onClick={() => setStatus(order, 'ready')}
          className="px-3 py-2 rounded-lg bg-emerald-600 text-white text-sm font-black disabled:opacity-50"
        >
          ✅ Mark Ready
        </button>
      )}
      {(order.status === 'ready' || order.status === 'served') && (
        <>
          <button
            type="button"
            onClick={() => printBill(order)}
            className="px-3 py-2 rounded-lg bg-slate-900 text-white text-sm font-black"
          >
            🖨️ Bill Print
          </button>
          {order.status === 'ready' && (
            <button
              type="button"
              disabled={busyId === order.id}
              onClick={() => setStatus(order, 'served')}
              className="px-3 py-2 rounded-lg bg-sky-600 text-white text-sm font-black disabled:opacity-50"
            >
              🍽️ Serve
            </button>
          )}
          <Link href="/billing" className="px-3 py-2 rounded-lg bg-amber-500 text-white text-sm font-black">
            💰 Billing
          </Link>
        </>
      )}
    </div>
  )

  return (
    <>
      <div className="bg-white rounded-2xl border-2 border-amber-300 shadow-sm p-4 mb-4">
        <div className="flex items-center justify-between mb-3">
          <h2 className="font-black text-slate-900 text-lg">
            🔔 নতুন Order — Pending
            <span className="ml-2 px-2.5 py-0.5 rounded-full bg-rose-600 text-white text-sm">{newOrders.length}</span>
          </h2>
          <button type="button" onClick={load} className="text-sm font-bold text-slate-500">🔄 Refresh</button>
        </div>
        {newOrders.length === 0 ? (
          <p className="font-semibold text-slate-500 py-2">এখন কোনো pending order নেই। Website/POS থেকে order এলেই এখানে দেখাবে।</p>
        ) : (
          <div className="space-y-2">{newOrders.map(row)}</div>
        )}
      </div>

      <div className="bg-white rounded-2xl border-2 border-emerald-300 shadow-sm p-4 mb-4">
        <div className="flex items-center justify-between mb-3">
          <h2 className="font-black text-slate-900 text-lg">
            🥡 Takeaway Panel — Ready
            <span className="ml-2 px-2.5 py-0.5 rounded-full bg-emerald-600 text-white text-sm">{takeawayPanel.length}</span>
          </h2>
        </div>
        {takeawayPanel.length === 0 ? (
          <p className="font-semibold text-slate-500 py-2">Mark Ready দিলে order এখানে আসবে — তারপর Bill print বা Serve করা যাবে।</p>
        ) : (
          <div className="space-y-2">{takeawayPanel.map(row)}</div>
        )}
      </div>
    </>
  )
}
