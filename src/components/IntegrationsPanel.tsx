'use client'

import { useCallback, useEffect, useState } from 'react'
import { useAuth } from '@/contexts/AuthContext'
import { supabase } from '@/lib/supabase-client'
import { useToast } from '@/hooks/useToast'
import Toast from '@/components/Toast'

/**
 * Settings → Integrations: Foodpanda channel configuration.
 * Everything here works today except actually sending events to
 * Foodpanda — that needs Delivery Hero's partner approval and
 * issued credentials (see docs/FOODPANDA_INTEGRATION.md).
 */
/**
 * Access token for the integration APIs. Reads the persisted session
 * from localStorage first: supabase.auth.getSession() can stall for a
 * very long time behind a stuck token refresh on a slow network. The
 * localStorage read is instant and lock-free; getSession() is only a
 * time-boxed fallback.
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

export default function IntegrationsPanel() {
  const { organization, role } = useAuth()
  const orgId = organization?.id ?? null
  const { toast, showToast, hideToast } = useToast()
  const [loading, setLoading] = useState(true)
  const [remoteId, setRemoteId] = useState('')
  const [enabled, setEnabled] = useState(false)
  const [hasSecret, setHasSecret] = useState(false)
  const [hasApiCreds, setHasApiCreds] = useState(false)
  const [secretInput, setSecretInput] = useState('')
  const [allowUnsigned, setAllowUnsigned] = useState(false)
  const [queued, setQueued] = useState(0)
  const [saving, setSaving] = useState(false)
  const [busy, setBusy] = useState(false)

  const call = useCallback(async (path: string, payload: Record<string, unknown>) => {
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
        const res = await fetch(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ access_token: accessToken, organization_id: orgId, ...payload }),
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
      const json = await call('/api/integrations/foodpanda/config', { action: 'get' })
      setRemoteId(json.remote_id ?? '')
      setEnabled(!!json.is_enabled)
      setHasSecret(!!json.has_secret)
      setHasApiCreds(!!json.has_api_credentials)
      setAllowUnsigned(!!json.allow_unsigned)
      setQueued(json.queued_events ?? 0)
    } catch (e) {
      showToast('Could not load integration settings: ' + (e as Error).message, 'error')
    } finally {
      setLoading(false)
    }
  }, [call, orgId, showToast])

  useEffect(() => { load() }, [load])

  if (role && !['owner', 'manager'].includes(role)) {
    return (
      <div className="bg-white rounded-xl lg:rounded-2xl p-4 lg:p-8 border-2 border-slate-200">
        <h2 className="text-xl font-bold text-slate-900 mb-2">Integrations</h2>
        <p className="text-slate-600">Only the owner or a manager can manage integrations.</p>
        {toast && <Toast message={toast.message} type={toast.type} onClose={hideToast} />}
      </div>
    )
  }

  const webhookUrl = typeof window !== 'undefined'
    ? `${window.location.origin}/api/integrations/foodpanda/orders${remoteId ? `?remote_id=${encodeURIComponent(remoteId)}` : ''}`
    : ''

  const handleSave = async () => {
    setSaving(true)
    try {
      await call('/api/integrations/foodpanda/config', {
        action: 'save',
        remote_id: remoteId,
        is_enabled: enabled,
        webhook_secret: secretInput || undefined,
        allow_unsigned: allowUnsigned,
      })
      setSecretInput('')
      showToast('✅ Integration settings saved', 'success')
      await load()
    } catch (e) {
      showToast('Save failed: ' + (e as Error).message, 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleExport = async () => {
    setBusy(true)
    try {
      const catalog = await call('/api/integrations/foodpanda/menu-export', {})
      const blob = new Blob([JSON.stringify(catalog, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = 'foodpanda-menu-export.json'
      a.click()
      URL.revokeObjectURL(url)
      showToast('✅ Menu export downloaded', 'success')
    } catch (e) {
      showToast('Export failed: ' + (e as Error).message, 'error')
    } finally {
      setBusy(false)
    }
  }

  const handleDispatch = async () => {
    setBusy(true)
    try {
      const json = await call('/api/integrations/foodpanda/dispatch', {})
      showToast(json.note ?? `Sent ${json.sent} event(s); ${json.queued} still queued`, json.sent > 0 ? 'success' : 'info')
      await load()
    } catch (e) {
      showToast('Dispatch failed: ' + (e as Error).message, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="bg-white rounded-xl lg:rounded-2xl p-4 lg:p-8 border-2 border-slate-200">
      <h2 className="text-xl lg:text-2xl font-bold text-slate-900 mb-2">🐼 Foodpanda Integration</h2>
      <p className="text-slate-600 text-sm mb-6">
        Inbound orders and the menu export work as soon as this is configured. Sending order
        status back to Foodpanda needs Delivery Hero&apos;s partner approval and issued API
        credentials — until then, status events are safely queued ({queued} waiting).
      </p>

      {loading ? (
        <p className="text-slate-500">Loading…</p>
      ) : (
        <div className="space-y-4 max-w-2xl">
          <label className="flex items-center gap-2 font-bold text-slate-700">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="w-4 h-4 accent-emerald-500" />
            Foodpanda channel enabled
          </label>

          <div>
            <label className="block text-sm font-bold text-slate-600 mb-1">Vendor / Remote ID (Foodpanda থেকে পাওয়া)</label>
            <input
              type="text" value={remoteId} onChange={(e) => setRemoteId(e.target.value)}
              placeholder="e.g. vendor code from Foodpanda"
              className="w-full px-3 py-2.5 rounded-lg border-2 border-slate-200 font-semibold"
            />
          </div>

          <div>
            <label className="block text-sm font-bold text-slate-600 mb-1">
              Webhook secret {hasSecret ? <span className="text-emerald-600">(set ✓ — নতুন দিলে বদলে যাবে)</span> : <span className="text-red-500">(not set)</span>}
            </label>
            <input
              type="password" value={secretInput} onChange={(e) => setSecretInput(e.target.value)}
              placeholder="Shared secret for order webhook signatures"
              className="w-full px-3 py-2.5 rounded-lg border-2 border-slate-200 font-semibold"
            />
          </div>

          <label className="flex items-center gap-2 text-sm font-semibold text-slate-600">
            <input type="checkbox" checked={allowUnsigned} onChange={(e) => setAllowUnsigned(e.target.checked)} className="w-4 h-4 accent-amber-500" />
            Allow unsigned webhooks (শুধু local testing-এর জন্য — live-এ বন্ধ রাখুন)
          </label>

          <div className="p-3 bg-slate-50 rounded-lg border border-slate-200">
            <div className="text-xs font-bold text-slate-500 mb-1">ORDER WEBHOOK URL (Foodpanda-কে এই ঠিকানা দিতে হবে)</div>
            <code className="text-xs break-all text-slate-800">{webhookUrl}</code>
          </div>

          <div className="text-sm">
            <span className="font-bold text-slate-600">Outbound API credentials:</span>{' '}
            {hasApiCreds ? <span className="text-emerald-600 font-bold">configured ✓</span> : <span className="text-slate-500">not yet — Delivery Hero approval-এর পর পাওয়া যাবে</span>}
          </div>

          <div className="flex flex-wrap gap-2 pt-2">
            <button type="button" onClick={handleSave} disabled={saving} className="px-5 py-2.5 rounded-lg bg-emerald-500 hover:bg-emerald-600 text-white font-bold disabled:bg-slate-300">
              {saving ? 'Saving…' : 'Save settings'}
            </button>
            <button type="button" onClick={handleExport} disabled={busy} className="px-5 py-2.5 rounded-lg bg-slate-900 text-white font-bold disabled:bg-slate-300">
              ⬇ Menu export (JSON)
            </button>
            <button type="button" onClick={handleDispatch} disabled={busy} className="px-5 py-2.5 rounded-lg bg-white border-2 border-slate-300 font-bold disabled:opacity-50">
              Send queued events ({queued})
            </button>
          </div>
        </div>
      )}
      {toast && <Toast message={toast.message} type={toast.type} onClose={hideToast} />}
    </div>
  )
}
