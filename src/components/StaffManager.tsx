'use client'

import { useCallback, useEffect, useState } from 'react'
import { useAuth } from '@/contexts/AuthContext'
import { supabase } from '@/lib/supabase-client'
import { useToast } from '@/hooks/useToast'
import Toast from '@/components/Toast'

const ROLES = ['owner', 'manager', 'cashier', 'waiter', 'kitchen', 'staff'] as const

interface StaffRow {
  id: string
  auth_user_id: string
  name: string | null
  email: string | null
  role: string
  is_active: boolean
  created_at: string
}

/**
 * Staff management (Settings → Staff). All writes go through
 * /api/staff, which verifies the caller is owner/manager and
 * uses the service role to create auth accounts.
 */
/**
 * Access token for the staff API. Reads the persisted session from
 * localStorage first: supabase.auth.getSession() can stall for a very
 * long time behind a stuck token refresh on a slow network, which
 * left this panel spinning forever. The localStorage read is instant
 * and lock-free; getSession() is only a time-boxed fallback.
 */
async function getAccessToken(): Promise<string> {
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key && key.startsWith('sb-') && key.endsWith('-auth-token')) {
        const parsed = JSON.parse(localStorage.getItem(key) ?? 'null') as
          | { access_token?: string; currentSession?: { access_token?: string } }
          | null
        const token = parsed?.access_token ?? parsed?.currentSession?.access_token
        if (typeof token === 'string' && token) return token
      }
    }
  } catch { /* fall through to the client */ }
  try {
    const raced = await Promise.race([
      supabase.auth.getSession(),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 5000)),
    ])
    return raced?.data?.session?.access_token ?? ''
  } catch {
    return ''
  }
}

export default function StaffManager() {
  const { organization, role } = useAuth()
  const orgId = organization?.id ?? null
  const { toast, showToast, hideToast } = useToast()
  const [staff, setStaff] = useState<StaffRow[]>([])
  const [loading, setLoading] = useState(true)
  const [form, setForm] = useState({ name: '', email: '', password: '', role: 'waiter' })
  const [creating, setCreating] = useState(false)

  const callApi = useCallback(async (payload: Record<string, unknown>) => {
    const accessToken = await getAccessToken()
    // The serverless API can be slow to wake (cold start) and a first
    // request may fail at the network level — retry those a couple of
    // times; the retry reaches a warm function and normally succeeds.
    let lastErr: unknown = null
    for (let attempt = 0; attempt < 3; attempt++) {
      // Per-attempt timeout: without it a stalled request can spin
      // forever instead of failing over to a retry.
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 20000)
      try {
        const res = await fetch('/api/staff', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            access_token: accessToken,
            organization_id: orgId,
            ...payload,
          }),
          signal: controller.signal,
        })
        const json = await res.json().catch(() => ({}))
        if (!res.ok) {
          if ([502, 503, 504].includes(res.status) && attempt < 2) {
            await new Promise(r => setTimeout(r, 2000 * (attempt + 1)))
            continue
          }
          throw new Error(json?.error ?? `Request failed (${res.status})`)
        }
        return json
      } catch (e) {
        lastErr = e
        const retryable = e instanceof TypeError || (e instanceof DOMException && e.name === 'AbortError')
        if (retryable && attempt < 2) {
          await new Promise(r => setTimeout(r, 2000 * (attempt + 1)))
          continue
        }
        throw e
      } finally {
        clearTimeout(timer)
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Request failed')
  }, [orgId])

  const load = useCallback(async () => {
    if (!orgId) return
    setLoading(true)
    try {
      const json = await callApi({ action: 'list' })
      setStaff((json.staff ?? []) as StaffRow[])
    } catch (e) {
      showToast('Could not load staff: ' + (e as Error).message, 'error')
    } finally {
      setLoading(false)
    }
  }, [callApi, orgId, showToast])

  useEffect(() => { load() }, [load])

  if (role && !['owner', 'manager'].includes(role)) {
    return (
      <div className="bg-white rounded-xl lg:rounded-2xl p-4 lg:p-8 border-2 border-slate-200">
        <h2 className="text-xl font-bold text-slate-900 mb-2">Staff</h2>
        <p className="text-slate-600">Only the owner or a manager can manage staff accounts.</p>
        {toast && <Toast message={toast.message} type={toast.type} onClose={hideToast} />}
      </div>
    )
  }

  const handleCreate = async () => {
    if (!form.name.trim() || !form.email.trim() || form.password.length < 6) {
      showToast('Name, email and a 6+ character password are required', 'error')
      return
    }
    setCreating(true)
    try {
      await callApi({ action: 'create', ...form })
      showToast('✅ Staff account created — they can log in now', 'success')
      setForm({ name: '', email: '', password: '', role: 'waiter' })
      await load()
    } catch (e) {
      showToast('Create failed: ' + (e as Error).message, 'error')
    } finally {
      setCreating(false)
    }
  }

  const handleUpdate = async (row: StaffRow, patch: { role?: string; is_active?: boolean }) => {
    try {
      const json = await callApi({ action: 'update', staff_id: row.id, ...patch })
      setStaff(prev => prev.map(s => (s.id === row.id ? (json.staff as StaffRow) : s)))
      showToast('✅ Staff updated', 'success')
    } catch (e) {
      showToast('Update failed: ' + (e as Error).message, 'error')
    }
  }

  return (
    <div className="bg-white rounded-xl lg:rounded-2xl p-4 lg:p-8 border-2 border-slate-200">
      <h2 className="text-xl lg:text-2xl font-bold text-slate-900 mb-6">Staff Accounts</h2>

      {/* Create */}
      <div className="grid grid-cols-1 lg:grid-cols-5 gap-3 mb-8 p-4 bg-slate-50 rounded-xl border border-slate-200">
        <input
          type="text" placeholder="Full name" value={form.name}
          onChange={(e) => setForm({ ...form, name: e.target.value })}
          className="px-3 py-2.5 rounded-lg border-2 border-slate-200 font-semibold"
        />
        <input
          type="email" placeholder="Email (login)" value={form.email}
          onChange={(e) => setForm({ ...form, email: e.target.value })}
          className="px-3 py-2.5 rounded-lg border-2 border-slate-200 font-semibold"
        />
        <input
          type="text" placeholder="Password (min 6)" value={form.password}
          onChange={(e) => setForm({ ...form, password: e.target.value })}
          className="px-3 py-2.5 rounded-lg border-2 border-slate-200 font-semibold"
        />
        <select
          value={form.role}
          onChange={(e) => setForm({ ...form, role: e.target.value })}
          className="px-3 py-2.5 rounded-lg border-2 border-slate-200 font-semibold capitalize"
        >
          {ROLES.map(r => <option key={r} value={r}>{r}</option>)}
        </select>
        <button
          type="button" onClick={handleCreate} disabled={creating}
          className="py-2.5 rounded-lg bg-emerald-500 hover:bg-emerald-600 text-white font-bold disabled:bg-slate-300"
        >
          {creating ? 'Creating…' : '+ Add Staff'}
        </button>
      </div>

      {/* List */}
      {loading ? (
        <p className="text-slate-500">Loading staff…</p>
      ) : staff.length === 0 ? (
        <p className="text-slate-500">No staff accounts yet.</p>
      ) : (
        <div className="space-y-2">
          {staff.map(row => (
            <div key={row.id} className="flex flex-wrap items-center gap-3 p-3 rounded-xl border-2 border-slate-200">
              <div className="flex-1 min-w-[180px]">
                <div className="font-bold text-slate-900">{row.name || '(no name)'}</div>
                <div className="text-sm text-slate-500">{row.email}</div>
              </div>
              <select
                value={row.role}
                disabled={row.role === 'owner'}
                title={row.role === 'owner' ? 'Owner role cannot be changed here' : undefined}
                onChange={(e) => handleUpdate(row, { role: e.target.value })}
                className="px-3 py-2 rounded-lg border-2 border-slate-200 font-semibold capitalize"
              >
                {ROLES.map(r => <option key={r} value={r}>{r}</option>)}
              </select>
              <button
                type="button"
                disabled={row.role === 'owner'}
                title={row.role === 'owner' ? 'Owner cannot be deactivated' : undefined}
                onClick={() => handleUpdate(row, { is_active: !row.is_active })}
                className={`px-4 py-2 rounded-lg font-bold text-white ${row.is_active ? 'bg-emerald-500' : 'bg-slate-400'}`}
              >
                {row.is_active ? 'Active' : 'Deactivated'}
              </button>
            </div>
          ))}
        </div>
      )}
      <p className="text-xs text-slate-400 mt-4">
        Deactivating a staff account also blocks their login immediately. Roles control which pages appear in their sidebar.
      </p>
      {toast && <Toast message={toast.message} type={toast.type} onClose={hideToast} />}
    </div>
  )
}
