'use client'

import { useState, useEffect } from 'react'
import { supabase, ensureSession } from '@/lib/supabase-client'
import { useAuth } from '@/contexts/AuthContext'
import { useToast } from '@/hooks/useToast'

export default function WebsitePanel() {
  const { organization } = useAuth()
  const orgId = organization?.id ?? (typeof window !== 'undefined' ? localStorage.getItem('current_organization_id') : null)
  const { showToast } = useToast()
  const [slug, setSlug] = useState('')
  const [enabled, setEnabled] = useState(false)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!orgId) return
    ;(async () => {
      await ensureSession()
      const { data } = await supabase
        .from('organizations')
        .select('slug, website_enabled')
        .eq('id', orgId)
        .maybeSingle()
      setSlug(data?.slug ?? '')
      setEnabled(Boolean(data?.website_enabled))
      setLoading(false)
    })()
  }, [orgId])

  const url = typeof window !== 'undefined' && slug ? `${window.location.origin}/r/${slug}` : ''

  const toggle = async () => {
    if (!orgId) return
    setSaving(true)
    const next = !enabled
    const { error } = await supabase
      .from('organizations')
      .update({ website_enabled: next })
      .eq('id', orgId)
    setSaving(false)
    if (error) {
      showToast('সেভ হয়নি: ' + error.message, 'error')
      return
    }
    setEnabled(next)
    showToast(next ? '🌐 Website চালু হয়েছে!' : 'Website বন্ধ করা হয়েছে', 'success')
  }

  if (loading) return <div className="bg-white rounded-2xl border-2 border-slate-200 p-8 font-bold text-slate-500">লোড হচ্ছে…</div>

  return (
    <div className="bg-white rounded-2xl border-2 border-slate-200 p-4 lg:p-8">
      <div className="rounded-3xl bg-gradient-to-r from-emerald-800 via-teal-700 to-emerald-600 text-white p-6 mb-6">
        <h2 className="text-2xl font-black">🌐 তোমার Restaurant Website</h2>
        <p className="text-white/85 font-semibold mt-1">
          Customer online-এ menu দেখে order করবে — order সরাসরি Kitchen + Billing-এ আসবে। Cash on Delivery।
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-4 mb-6">
        <div>
          <div className="font-black text-slate-900 text-lg">{enabled ? '✅ Website চালু আছে' : '⏸️ Website বন্ধ আছে'}</div>
          <div className="text-sm font-semibold text-slate-500">চালু করলেই customer order করতে পারবে</div>
        </div>
        <button
          type="button"
          onClick={toggle}
          disabled={saving || !slug}
          className={`px-6 py-3.5 rounded-2xl font-black text-white shadow-lg disabled:opacity-50 ${
            enabled ? 'bg-gradient-to-r from-rose-600 to-red-500' : 'bg-gradient-to-r from-emerald-600 to-teal-500'
          }`}
        >
          {saving ? 'সেভ হচ্ছে…' : enabled ? '🔒 বন্ধ করো' : '🚀 চালু করো'}
        </button>
      </div>

      {slug ? (
        <div className="bg-emerald-50 border-2 border-emerald-200 rounded-2xl p-4">
          <div className="text-xs font-black uppercase tracking-wide text-emerald-700 mb-1">তোমার Website-এর ঠিকানা</div>
          <div className="font-black text-slate-900 break-all">{url}</div>
          <div className="flex gap-2 mt-3">
            <button
              type="button"
              onClick={() => { navigator.clipboard.writeText(url); showToast('📋 Link copy হয়েছে', 'success') }}
              className="px-4 py-2.5 bg-emerald-600 text-white rounded-xl font-black"
            >
              📋 Copy Link
            </button>
            <a href={url} target="_blank" rel="noreferrer"
              className="px-4 py-2.5 bg-white border-2 border-emerald-300 text-emerald-700 rounded-xl font-black">
              👀 দেখো
            </a>
            <a
              href={`https://wa.me/?text=${encodeURIComponent(`আমাদের online menu থেকে order করুন: ${url}`)}`}
              target="_blank" rel="noreferrer"
              className="px-4 py-2.5 bg-[#25D366] text-white rounded-xl font-black"
            >
              💬 WhatsApp-এ পাঠাও
            </a>
          </div>
        </div>
      ) : (
        <p className="font-bold text-amber-700 bg-amber-50 border-2 border-amber-200 rounded-2xl p-4">
          ⚠️ Website-এর ঠিকানা (slug) এখনো তৈরি হয়নি।
        </p>
      )}

      <ul className="mt-6 space-y-2 font-semibold text-slate-600">
        <li>🍽️ Menu page-এ যেসব item available, শুধু সেগুলোই website-এ দেখাবে</li>
        <li>💰 দাম server থেকে নেওয়া হয় — customer দাম বদলাতে পারবে না</li>
        <li>🔔 Online order Kitchen-এ pending হয়ে আসবে, ফোনে confirm করে নাও</li>
      </ul>
    </div>
  )
}
