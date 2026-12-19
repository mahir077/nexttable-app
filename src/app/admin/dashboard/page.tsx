'use client'

import { useState, useEffect, useMemo } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'

interface Client {
  id: string
  organization_id: string
  restaurant_name: string
  owner_email: string
  owner_name: string
  owner_auth_id: string | null
  plan_name: string
  monthly_fee: number
  start_date: string
  last_payment_date: string | null
  next_payment_due: string
  payment_status: 'paid' | 'unpaid' | 'overdue'
  is_active: boolean
  days_running: number
  days_until_due: number
  notes: string | null
}

export default function SuperAdminDashboard() {
  const router = useRouter()
  const [loading, setLoading] = useState(true)
  const [clients, setClients] = useState<Client[]>([])
  const [search, setSearch] = useState('')
  const [toast, setToast] = useState('')
  const [error, setError] = useState('')
  const [resetFor, setResetFor] = useState<string | null>(null)
  const [newPassword, setNewPassword] = useState('')

  const getSession = async () => {
    const { supabase } = await import('@/lib/supabase-client')
    const { data: { session } } = await supabase.auth.getSession()
    return session
  }

  const authHeaders = async () => {
    const session = await getSession()
    return {
      'Content-Type': 'application/json',
      ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
    }
  }

  useEffect(() => {
    ;(async () => {
      const session = await getSession()
      if (!session) { router.push('/admin/login'); return }
      const res = await fetch('/api/check-admin', {
        headers: { Authorization: `Bearer ${session.access_token}` },
      })
      const data = await res.json().catch(() => ({}))
      if (!data.isAdmin) { router.push('/admin/login'); return }
      await loadClients()
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const loadClients = async () => {
    setLoading(true)
    setError('')
    try {
      const res = await fetch('/api/admin/clients', { headers: await authHeaders() })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? 'Failed to load clients')
      setClients(data.clients ?? [])
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load clients')
      setClients([])
    } finally {
      setLoading(false)
    }
  }

  const patch = async (id: string, body: Record<string, unknown>, okMsg: string) => {
    try {
      const res = await fetch(`/api/admin/clients/${id}`, {
        method: 'PATCH',
        headers: await authHeaders(),
        body: JSON.stringify(body),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error ?? 'Update failed')
      setToast(okMsg)
      setTimeout(() => setToast(''), 3000)
      await loadClients()
    } catch (err) {
      setToast('⚠️ ' + (err instanceof Error ? err.message : 'Update failed'))
      setTimeout(() => setToast(''), 4000)
    }
  }

  const markPaid = (id: string) => {
    const today = new Date()
    const nextDue = new Date(today)
    nextDue.setMonth(nextDue.getMonth() + 1)
    patch(id, {
      payment_status: 'paid',
      last_payment_date: today.toISOString().split('T')[0],
      next_payment_due: nextDue.toISOString().split('T')[0],
    }, '💰 Payment recorded!')
  }

  const showToastMsg = (msg: string) => { setToast(msg); setTimeout(() => setToast(''), 3500) }

  const resetPassword = async (client: Client) => {
    if (!client.owner_auth_id || newPassword.length < 6) {
      showToastMsg('⚠️ Password কমপক্ষে 6 অক্ষর দাও')
      return
    }
    const res = await fetch('/api/admin/reset-password', {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({ authUserId: client.owner_auth_id, newPassword }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) { showToastMsg('⚠️ ' + (data.error ?? 'Password বদলানো যায়নি')); return }
    showToastMsg(`🔑 ${client.restaurant_name}-এর password বদলানো হয়েছে`)
    setResetFor(null)
    setNewPassword('')
  }

  const stats = useMemo(() => ({
    total: clients.length,
    active: clients.filter(c => c.is_active).length,
    mrr: clients.filter(c => c.is_active).reduce((s, c) => s + Number(c.monthly_fee || 0), 0),
    overdue: clients.filter(c => c.days_until_due < 0 && c.is_active).length,
    dueSoon: clients.filter(c => c.days_until_due >= 0 && c.days_until_due <= 7 && c.is_active).length,
  }), [clients])

  const filtered = clients.filter(c =>
    `${c.restaurant_name} ${c.owner_name} ${c.owner_email}`.toLowerCase().includes(search.toLowerCase())
  )

  if (loading) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center">
        <div className="text-center">
          <div className="w-12 h-12 mx-auto mb-4 rounded-2xl bg-slate-900 text-white flex items-center justify-center text-xl font-black">N</div>
          <div className="animate-spin rounded-full h-8 w-8 border-[3px] border-slate-200 border-t-violet-600 mx-auto mb-3" />
          <p className="font-bold text-slate-600">Super Admin Panel লোড হচ্ছে…</p>
        </div>
      </div>
    )
  }

  const statCards = [
    { label: 'মোট Client', value: stats.total, icon: '🏪', chip: 'bg-violet-100 text-violet-700' },
    { label: 'Active', value: stats.active, icon: '✓', chip: 'bg-emerald-100 text-emerald-700' },
    { label: 'মাসিক আয় (MRR)', value: `৳${stats.mrr.toLocaleString()}`, icon: '৳', chip: 'bg-sky-100 text-sky-700' },
    { label: 'Overdue', value: stats.overdue, icon: '!', chip: 'bg-rose-100 text-rose-700' },
    { label: '৭ দিনে Due', value: stats.dueSoon, icon: '◷', chip: 'bg-amber-100 text-amber-700' },
  ]

  return (
    <div className="min-h-screen bg-slate-100 p-4 lg:p-8">
      <div className="max-w-7xl mx-auto">
        <div className="rounded-2xl bg-slate-900 text-white px-5 py-5 lg:px-7 mb-5 shadow-lg">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h1 className="text-2xl lg:text-3xl font-black tracking-tight">Super Admin Panel</h1>
              <p className="text-slate-400 mt-0.5 text-sm font-semibold">NextTable · Mahraat IT — সব client, plan আর payment এক জায়গায়</p>
            </div>
            <div className="flex gap-2">
              <button
                onClick={() => router.push('/admin/create-client')}
                className="px-4 py-2.5 bg-violet-600 text-white rounded-xl font-black shadow hover:bg-violet-500 transition whitespace-nowrap"
              >
                + নতুন Client
              </button>
              <Link href="/dashboard" className="px-4 py-2.5 bg-white/10 text-white rounded-xl font-bold hover:bg-white/20 transition whitespace-nowrap">
                ← App-এ ফিরো
              </Link>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-5 gap-3 lg:gap-4 mb-6">
          {statCards.map(c => (
            <div key={c.label} className="bg-white rounded-2xl p-4 shadow-sm border border-slate-200/70">
              <div className={`w-9 h-9 rounded-xl ${c.chip} flex items-center justify-center font-black mb-2.5`}>{c.icon}</div>
              <div className="text-2xl lg:text-[28px] leading-none font-black text-slate-900">{c.value}</div>
              <div className="text-[11px] font-bold text-slate-500 uppercase tracking-wide mt-1.5">{c.label}</div>
            </div>
          ))}
        </div>

        <div className="flex gap-2 mb-4">
          <input
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="🔍 Restaurant / owner / email খুঁজো…"
            className="flex-1 min-w-0 px-4 py-3 rounded-xl border border-slate-200 bg-white shadow-sm font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-violet-500/40 focus:border-violet-500"
          />
          <button onClick={loadClients} className="px-4 py-3 bg-white border border-slate-200 shadow-sm text-slate-700 rounded-xl font-bold hover:bg-slate-50">
            🔄 Refresh
          </button>
        </div>

        {error && (
          <div className="mb-4 p-4 rounded-2xl bg-rose-50 border-2 border-rose-200 text-rose-700 font-semibold">
            ⚠️ {error}
          </div>
        )}

        {filtered.length === 0 ? (
          <div className="text-center py-16 bg-white rounded-3xl border-2 border-dashed border-violet-200">
            <div className="text-6xl mb-3">🏪</div>
            <p className="font-black text-slate-800 text-lg">এখনো কোনো client নেই</p>
            <p className="text-slate-500 font-semibold mt-1">প্রথম restaurant client তৈরি করো</p>
            <button
              onClick={() => router.push('/admin/create-client')}
              className="mt-5 px-6 py-3 bg-gradient-to-r from-violet-600 to-purple-500 text-white rounded-2xl font-black shadow-lg"
            >
              ➕ প্রথম Client বানাও
            </button>
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {filtered.map(client => (
              <div
                key={client.id}
                className={`bg-white rounded-2xl border p-5 shadow-sm hover:shadow-md transition ${client.is_active ? 'border-slate-200/80' : 'border-rose-200 opacity-80'}`}
              >
                <div className="flex items-start justify-between gap-2 mb-3">
                  <div className="min-w-0">
                    <div className="font-black text-[17px] text-slate-900 truncate">{client.restaurant_name}</div>
                    <div className="text-sm text-slate-500 font-semibold truncate">{client.owner_name} · {client.owner_email}</div>
                  </div>
                  {client.is_active
                    ? <span className="px-2.5 py-1 bg-emerald-100 text-emerald-700 rounded-full text-xs font-black whitespace-nowrap">✅ Active</span>
                    : <span className="px-2.5 py-1 bg-rose-100 text-rose-700 rounded-full text-xs font-black whitespace-nowrap">🔒 Suspended</span>}
                </div>

                <div className="grid grid-cols-3 gap-2 text-center mb-4">
                  <div className="bg-violet-50 rounded-xl py-2">
                    <div className="font-black text-violet-800">{client.plan_name}</div>
                    <div className="text-[11px] font-bold text-slate-500 uppercase">Plan</div>
                  </div>
                  <div className="bg-sky-50 rounded-xl py-2">
                    <div className="font-black text-sky-800">৳{Number(client.monthly_fee).toLocaleString()}</div>
                    <div className="text-[11px] font-bold text-slate-500 uppercase">/ মাস</div>
                  </div>
                  <div className={`rounded-xl py-2 ${client.days_until_due < 0 ? 'bg-rose-50' : client.days_until_due <= 7 ? 'bg-amber-50' : 'bg-emerald-50'}`}>
                    <div className={`font-black ${client.days_until_due < 0 ? 'text-rose-700' : client.days_until_due <= 7 ? 'text-amber-700' : 'text-emerald-700'}`}>
                      {client.days_until_due < 0 ? `${Math.abs(client.days_until_due)}d overdue` : `${client.days_until_due}d বাকি`}
                    </div>
                    <div className="text-[11px] font-bold text-slate-500 uppercase">Next Due</div>
                  </div>
                </div>

                <div className="bg-slate-50 rounded-xl px-3 py-2.5 mb-3 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-slate-500">👤 Login User</span>
                    <span className="text-sm font-black text-slate-800 truncate">{client.owner_email}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-slate-500">🔑 Password</span>
                    <button
                      type="button"
                      onClick={() => { setResetFor(resetFor === client.id ? null : client.id); setNewPassword('') }}
                      className="text-xs font-black text-violet-700 bg-violet-100 px-2.5 py-1 rounded-full"
                    >
                      বদলাও
                    </button>
                  </div>
                  {resetFor === client.id && (
                    <div className="flex gap-2 pt-1">
                      <input
                        type="text"
                        value={newPassword}
                        onChange={e => setNewPassword(e.target.value)}
                        placeholder="নতুন password (min 6)"
                        className="flex-1 min-w-0 px-3 py-2 rounded-lg border border-slate-200 font-bold text-slate-800 text-sm bg-white"
                      />
                      <button
                        type="button"
                        onClick={() => resetPassword(client)}
                        className="px-3 py-2 rounded-lg bg-violet-600 text-white font-black text-sm"
                      >
                        সেভ
                      </button>
                    </div>
                  )}
                </div>

                <div className="mb-3">
                  <div className="flex justify-between text-xs font-bold mb-1">
                    <span className="text-slate-500">📅 মেয়াদ: {new Date(client.start_date).toLocaleDateString('en-BD')} → {new Date(client.next_payment_due).toLocaleDateString('en-BD')}</span>
                    <span className={client.days_until_due < 0 ? 'text-rose-600' : client.days_until_due <= 7 ? 'text-amber-600' : 'text-emerald-600'}>
                      {client.days_until_due < 0 ? `${Math.abs(client.days_until_due)} দিন overdue` : `${client.days_until_due} দিন বাকি`}
                    </span>
                  </div>
                  <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
                    <div
                      className={`h-full rounded-full ${client.days_until_due < 0 ? 'bg-rose-500' : client.days_until_due <= 7 ? 'bg-amber-500' : 'bg-emerald-500'}`}
                      style={{ width: `${Math.min(100, Math.max(4, (client.days_running / Math.max(1, client.days_running + Math.max(0, client.days_until_due))) * 100))}%` }}
                    />
                  </div>
                  <div className="text-xs font-semibold text-slate-500 mt-1">
                    {client.days_running} দিন চলছে
                    {client.last_payment_date && <> · শেষ payment {new Date(client.last_payment_date).toLocaleDateString('en-BD')}</>}
                  </div>
                </div>

                <div className="flex gap-2 mb-3">
                  <select
                    defaultValue={client.plan_name}
                    onChange={e => patch(client.id, { plan_name: e.target.value }, '📦 Plan বদলানো হয়েছে')}
                    className="flex-1 min-w-0 px-3 py-2 rounded-xl border-2 border-slate-200 font-bold text-slate-800 bg-white"
                  >
                    {['Trial', 'Basic', 'Starter', 'Classic', 'Gold', 'Signature', 'Infinite'].map(p => (
                      <option key={p} value={p}>{p}</option>
                    ))}
                  </select>
                  <input
                    type="number"
                    defaultValue={client.monthly_fee}
                    placeholder="৳/মাস"
                    onBlur={e => {
                      const v = Number(e.target.value)
                      if (!Number.isNaN(v) && v !== Number(client.monthly_fee)) {
                        patch(client.id, { monthly_fee: v }, '💰 মাসিক ফি বদলানো হয়েছে')
                      }
                    }}
                    className="w-28 px-3 py-2 rounded-xl border-2 border-slate-200 font-bold text-slate-800"
                  />
                </div>

                <div className="flex gap-2">
                  <button
                    onClick={() => markPaid(client.id)}
                    className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-black shadow-sm transition"
                  >
                    💰 Paid করো
                  </button>
                  <button
                    onClick={() => patch(client.id, { is_active: !client.is_active }, client.is_active ? '🔒 Client suspend করা হয়েছে' : '✅ Client activate করা হয়েছে')}
                    className={`flex-1 py-2.5 rounded-xl font-black ${client.is_active ? 'bg-rose-100 text-rose-700' : 'bg-emerald-100 text-emerald-700'}`}
                  >
                    {client.is_active ? '🔒 Suspend' : '✅ Activate'}
                  </button>
                </div>

                <input
                  type="text"
                  placeholder="📝 Note লিখো…"
                  defaultValue={client.notes ?? ''}
                  onBlur={e => {
                    if (e.target.value !== (client.notes ?? '')) patch(client.id, { notes: e.target.value }, '📝 Note সেভ হয়েছে')
                  }}
                  className="mt-3 w-full px-3 py-2 text-sm border-2 border-slate-100 rounded-xl font-semibold text-slate-700"
                />
              </div>
            ))}
          </div>
        )}

        {toast && (
          <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 px-5 py-3 rounded-2xl bg-slate-900 text-white font-bold shadow-2xl whitespace-nowrap">
            {toast}
          </div>
        )}
      </div>
    </div>
  )
}
