'use client'

import { useState, useEffect, useMemo } from 'react'
import { useParams } from 'next/navigation'

interface Item {
  id: string
  name: string
  description: string | null
  price: number
  image_url: string | null
  category_id: string | null
}

interface Category { id: string; name: string }

export default function StorefrontPage() {
  const params = useParams()
  const slug = String(params.slug ?? '') || 'golden-restaurant'
  const [restaurant, setRestaurant] = useState<{ name: string; address?: string; phone?: string; delivery_charge?: number } | null>(null)
  const [categories, setCategories] = useState<Category[]>([])
  const [items, setItems] = useState<Item[]>([])
  const [cart, setCart] = useState<Record<string, number>>({})
  const [loading, setLoading] = useState(true)
  const [notFound, setNotFound] = useState(false)
  const [showCheckout, setShowCheckout] = useState(false)
  const [form, setForm] = useState({ name: '', phone: '', address: '', note: '' })
  const [placing, setPlacing] = useState(false)
  const [done, setDone] = useState<{ order_number: string; total: number } | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    fetch(`${window.location.hostname.endsWith('nexttable.netlify.app') ? '' : 'https://nexttable.netlify.app'}/api/public/menu?slug=${encodeURIComponent(slug)}`)
      .then(async r => {
        const data = await r.json()
        if (!r.ok) { setNotFound(true); return }
        setRestaurant(data.restaurant)
        setCategories(data.categories)
        setItems(data.items)
      })
      .catch(() => setNotFound(true))
      .finally(() => setLoading(false))
  }, [slug])

  const cartCount = Object.values(cart).reduce((s, q) => s + q, 0)
  const cartTotal = useMemo(
    () => items.reduce((s, i) => s + Number(i.price) * (cart[i.id] ?? 0), 0),
    [items, cart]
  )

  const setQty = (id: string, qty: number) =>
    setCart(prev => {
      const next = { ...prev }
      if (qty <= 0) delete next[id]
      else next[id] = qty
      return next
    })

  const placeOrder = async () => {
    setPlacing(true)
    setError('')
    try {
      const res = await fetch(`${window.location.hostname.endsWith('nexttable.netlify.app') ? '' : 'https://nexttable.netlify.app'}/api/public/order`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug,
          customerName: form.name,
          customerPhone: form.phone,
          address: form.address,
          note: form.note,
          orderKey: sessionStorage.getItem('nt-order-key') ?? (() => { const k = Math.random().toString(36).slice(2) + Date.now().toString(36); sessionStorage.setItem('nt-order-key', k); return k })(),
          items: Object.entries(cart).map(([menu_item_id, quantity]) => ({ menu_item_id, quantity })),
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? 'Order failed')
      setDone(data)
      sessionStorage.removeItem('nt-order-key')
      setCart({})
      setShowCheckout(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Order failed')
    } finally {
      setPlacing(false)
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-emerald-700 to-teal-600 flex items-center justify-center text-white">
        <div className="text-center">
          <div className="text-6xl mb-3 animate-bounce">🍽️</div>
          <p className="font-black text-lg">Menu লোড হচ্ছে…</p>
        </div>
      </div>
    )
  }

  if (notFound || !restaurant) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="text-center">
          <div className="text-6xl mb-3">😔</div>
          <h1 className="text-2xl font-black text-slate-900">Restaurant পাওয়া যায়নি</h1>
          <p className="text-slate-500 font-semibold mt-1">Website-টা এখনো চালু হয়নি, অথবা ঠিকানা ভুল।</p>
        </div>
      </div>
    )
  }

  if (done) {
    return (
      <div className="min-h-screen bg-gradient-to-b from-emerald-50 to-white flex items-center justify-center p-6">
        <div className="text-center max-w-sm">
          <div className="text-7xl mb-4">🎉</div>
          <h1 className="text-3xl font-black text-slate-900">Order হয়ে গেছে!</h1>
          <p className="font-bold text-slate-600 mt-2">
            Order নম্বর: <span className="text-emerald-700">{done.order_number}</span>
          </p>
          <p className="font-bold text-slate-600">মোট: ৳{Number(done.total).toLocaleString()} (Cash on Delivery)</p>
          <p className="text-slate-500 font-semibold mt-3">
            {restaurant.name} থেকে ফোনে confirm করা হবে। ধন্যবাদ! 🙏
          </p>
          <button
            onClick={() => setDone(null)}
            className="mt-6 px-6 py-3 bg-gradient-to-r from-emerald-600 to-teal-500 text-white rounded-2xl font-black shadow-lg"
          >
            আরো Order করো
          </button>
        </div>
      </div>
    )
  }

  const grouped = categories
    .map(cat => ({ cat, list: items.filter(i => i.category_id === cat.id) }))
    .filter(g => g.list.length > 0)
  const uncategorized = items.filter(i => !categories.some(c => c.id === i.category_id))

  const renderItem = (item: Item) => (
    <div key={item.id} className="bg-white rounded-3xl border-2 border-emerald-50 shadow-sm p-4 flex gap-3">
      <div className="w-20 h-20 rounded-2xl bg-emerald-50 flex-shrink-0 overflow-hidden flex items-center justify-center text-3xl">
        {item.image_url
          ? // eslint-disable-next-line @next/next/no-img-element
            <img src={item.image_url} alt={item.name} className="w-full h-full object-cover" />
          : '🍽️'}
      </div>
      <div className="flex-1 min-w-0">
        <div className="font-black text-slate-900 truncate">{item.name}</div>
        {item.description && <div className="text-xs text-slate-500 font-semibold line-clamp-2">{item.description}</div>}
        <div className="flex items-center justify-between mt-2">
          <span className="font-black text-emerald-700 text-lg">৳{Number(item.price).toLocaleString()}</span>
          {(cart[item.id] ?? 0) === 0 ? (
            <button
              onClick={() => setQty(item.id, 1)}
              className="px-4 py-2 bg-gradient-to-r from-emerald-600 to-teal-500 text-white rounded-xl font-black shadow"
            >
              ➕ Add
            </button>
          ) : (
            <div className="flex items-center gap-2">
              <button onClick={() => setQty(item.id, cart[item.id] - 1)} className="w-9 h-9 rounded-xl bg-rose-100 text-rose-700 font-black">−</button>
              <span className="font-black w-6 text-center">{cart[item.id]}</span>
              <button onClick={() => setQty(item.id, cart[item.id] + 1)} className="w-9 h-9 rounded-xl bg-emerald-100 text-emerald-700 font-black">+</button>
            </div>
          )}
        </div>
      </div>
    </div>
  )

  return (
    <div className="min-h-screen bg-gradient-to-b from-emerald-50 via-white to-slate-50 pb-28">
      <div className="bg-gradient-to-r from-emerald-800 via-teal-700 to-emerald-600 text-white p-6 lg:p-10 rounded-b-[2rem] shadow-xl">
        <div className="max-w-4xl mx-auto text-center">
          <div className="text-5xl mb-2">🍽️</div>
          <h1 className="text-3xl lg:text-5xl font-black">{restaurant.name}</h1>
          {restaurant.address && <p className="text-white/85 font-semibold mt-1">📍 {restaurant.address}</p>}
          {restaurant.phone && <p className="text-white/85 font-semibold">📞 {restaurant.phone}</p>}
          <p className="mt-3 inline-block px-4 py-1.5 bg-white/15 backdrop-blur rounded-full font-bold text-sm">
            🛵 Online Order · Cash on Delivery
          </p>
        </div>
      </div>

      <div className="max-w-4xl mx-auto p-4 lg:p-6 space-y-8">
        {grouped.map(({ cat, list }) => (
          <section key={cat.id}>
            <h2 className="text-xl font-black text-slate-900 mb-3">{cat.name}</h2>
            <div className="grid gap-3 sm:grid-cols-2">{list.map(renderItem)}</div>
          </section>
        ))}
        {uncategorized.length > 0 && (
          <section>
            <h2 className="text-xl font-black text-slate-900 mb-3">Menu</h2>
            <div className="grid gap-3 sm:grid-cols-2">{uncategorized.map(renderItem)}</div>
          </section>
        )}
        {items.length === 0 && (
          <p className="text-center text-slate-500 font-bold py-12">এখনো কোনো item যোগ হয়নি।</p>
        )}
        <p className="text-center text-xs font-bold text-slate-400">Powered by NextTable · Mahraat IT</p>
      </div>

      {cartCount > 0 && !showCheckout && (
        <button
          onClick={() => setShowCheckout(true)}
          className="fixed bottom-5 left-1/2 -translate-x-1/2 z-40 px-7 py-4 bg-gradient-to-r from-emerald-600 to-teal-500 text-white rounded-full font-black text-lg shadow-2xl whitespace-nowrap"
        >
          🛒 {cartCount}টা item · ৳{cartTotal.toLocaleString()} — Order করো →
        </button>
      )}

      {showCheckout && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4">
          <div className="bg-white w-full max-w-md rounded-t-3xl sm:rounded-3xl p-6 max-h-[92dvh] overflow-y-auto">
            <h2 className="text-2xl font-black text-slate-900 mb-1">🛵 Delivery তথ্য</h2>
            <p className="text-sm font-semibold text-slate-500 mb-4">Cash on Delivery — খাবার পেয়ে টাকা দাও</p>

            <div className="space-y-3">
              {items.filter(i => cart[i.id]).map(i => (
                <div key={i.id} className="flex justify-between font-bold text-slate-700">
                  <span>{i.name} ×{cart[i.id]}</span>
                  <span>৳{(Number(i.price) * cart[i.id]).toLocaleString()}</span>
                </div>
              ))}
              {(restaurant.delivery_charge ?? 0) > 0 && (
                <div className="flex justify-between font-bold text-slate-700">
                  <span>🛵 Delivery charge</span>
                  <span>৳{Number(restaurant.delivery_charge).toLocaleString()}</span>
                </div>
              )}
              <div className="border-t-2 border-dashed pt-2 flex justify-between font-black text-lg text-emerald-700">
                <span>মোট</span><span>৳{(cartTotal + Number(restaurant.delivery_charge ?? 0)).toLocaleString()}</span>
              </div>
            </div>

            <div className="space-y-3 mt-5">
              <input value={form.name} onChange={e => setForm({ ...form, name: e.target.value })}
                placeholder="তোমার নাম *" className="w-full px-4 py-3 rounded-2xl border-2 border-slate-200 font-bold text-slate-900" />
              <input value={form.phone} onChange={e => setForm({ ...form, phone: e.target.value })} type="tel"
                placeholder="মোবাইল নম্বর *" className="w-full px-4 py-3 rounded-2xl border-2 border-slate-200 font-bold text-slate-900" />
              <textarea value={form.address} onChange={e => setForm({ ...form, address: e.target.value })} rows={2}
                placeholder="Delivery ঠিকানা" className="w-full px-4 py-3 rounded-2xl border-2 border-slate-200 font-bold text-slate-900" />
              <input value={form.note} onChange={e => setForm({ ...form, note: e.target.value })}
                placeholder="বিশেষ নির্দেশ (ঝাল কম, ইত্যাদি)" className="w-full px-4 py-3 rounded-2xl border-2 border-slate-200 font-bold text-slate-900" />
            </div>

            {error && <p className="mt-3 font-bold text-rose-600">⚠️ {error}</p>}

            <div className="flex gap-2 mt-5">
              <button onClick={() => setShowCheckout(false)}
                className="px-5 py-3.5 rounded-2xl bg-slate-100 font-black text-slate-700">← ফিরো</button>
              <button
                onClick={placeOrder}
                disabled={placing || !form.name.trim() || !form.phone.trim()}
                className="flex-1 py-3.5 rounded-2xl bg-gradient-to-r from-emerald-600 to-teal-500 text-white font-black text-lg shadow-lg disabled:opacity-50"
              >
                {placing ? 'Order হচ্ছে…' : `✅ Order Confirm · ৳${(cartTotal + Number(restaurant.delivery_charge ?? 0)).toLocaleString()}`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
