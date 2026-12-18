'use client'

import { useCallback, useEffect, useState } from 'react'
import { useAuth } from '@/contexts/AuthContext'
import { supabase } from '@/lib/supabase-client'
import { useToast } from '@/hooks/useToast'
import Toast from '@/components/Toast'

interface BranchRow {
  id: string
  name: string
  display_name: string | null
  parent_organization_id: string | null
}

/**
 * Branch management (Settings → Branches, owner only).
 * A branch is its own organization under the main restaurant;
 * creating one goes through the create_branch RPC, which checks
 * ownership server-side and can copy floors/tables + menu.
 */
export default function BranchManager() {
  const { organization, role, switchOrganization } = useAuth()
  const { toast, showToast, hideToast } = useToast()
  const [branches, setBranches] = useState<BranchRow[]>([])
  const [loading, setLoading] = useState(true)
  const [name, setName] = useState('')
  const [copyMenu, setCopyMenu] = useState(true)
  const [creating, setCreating] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    const { data, error } = await supabase
      .from('organizations')
      .select('id, name, display_name, parent_organization_id')
      .order('created_at', { ascending: true })
    if (!error && data) setBranches(data as BranchRow[])
    setLoading(false)
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const current = branches.find((b) => b.id === organization?.id)
  const parentId = current?.parent_organization_id ?? organization?.id

  const createBranch = async () => {
    const branchName = name.trim()
    if (!branchName || !parentId) return
    setCreating(true)
    const { data, error } = await supabase.rpc('create_branch', {
      p_parent_org_id: parentId,
      p_branch_name: branchName,
      p_copy_menu: copyMenu,
    })
    setCreating(false)
    if (error) {
      showToast(`Branch তৈরি হয়নি: ${error.message}`, 'error')
      return
    }
    setName('')
    showToast('Branch তৈরি হয়েছে', 'success')
    await load()
    if (typeof data === 'string') {
      // Switch straight into the new branch. switchOrganization only
      // knows orgs loaded at login, so persist + reload directly.
      localStorage.setItem('current_organization_id', data)
      window.location.reload()
    }
  }

  if (role !== 'owner') {
    return (
      <div className="bg-white rounded-xl border-2 border-slate-200 p-6 text-slate-600">
        শুধু owner branch বানাতে বা দেখতে পারবে।
      </div>
    )
  }

  return (
    <div className="bg-white rounded-xl border-2 border-slate-200 p-4 lg:p-8">
      {toast && <Toast message={toast.message} type={toast.type} onClose={hideToast} />}
      <h2 className="text-xl font-bold text-slate-900 mb-1">Branches</h2>
      <p className="text-sm text-slate-500 mb-6">
        প্রতিটা branch-এর order, staff, stock আর report আলাদা। Sidebar থেকে branch বদলে চালাতে পারবে।
      </p>

      {loading ? (
        <p className="text-slate-500">Loading…</p>
      ) : (
        <div className="space-y-2 mb-8">
          {branches.map((b) => (
            <div
              key={b.id}
              className="flex items-center justify-between gap-3 border border-slate-200 rounded-xl px-4 py-3"
            >
              <div className="min-w-0">
                <div className="font-bold text-slate-900 truncate">
                  {b.display_name || b.name}
                  {b.id === organization?.id && (
                    <span className="ml-2 text-xs font-semibold bg-neutral-950 text-white rounded-full px-2 py-0.5">
                      এখন এখানে আছো
                    </span>
                  )}
                </div>
                <div className="text-xs text-slate-500">
                  {b.parent_organization_id ? 'Branch' : 'Main restaurant'}
                </div>
              </div>
              {b.id !== organization?.id && (
                <button
                  type="button"
                  onClick={() => switchOrganization(b.id)}
                  className="flex-shrink-0 px-4 py-2 rounded-lg border-2 border-slate-200 font-semibold text-slate-700 hover:border-neutral-950 hover:bg-neutral-950 hover:text-white transition-colors"
                >
                  Switch
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="border-t border-slate-200 pt-6">
        <h3 className="font-bold text-slate-900 mb-3">নতুন branch যোগ করো</h3>
        <div className="flex flex-col sm:flex-row gap-3">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Branch-এর নাম (যেমন: Mirpur Branch)"
            className="flex-1 border-2 border-slate-200 rounded-xl px-4 py-3 outline-none focus:border-neutral-950"
          />
          <button
            type="button"
            disabled={creating || !name.trim()}
            onClick={createBranch}
            className="px-6 py-3 rounded-xl bg-neutral-950 text-white font-bold disabled:bg-slate-300"
          >
            {creating ? 'তৈরি হচ্ছে…' : 'Add Branch'}
          </button>
        </div>
        <label className="flex items-center gap-2 mt-3 text-sm text-slate-600 cursor-pointer">
          <input
            type="checkbox"
            checked={copyMenu}
            onChange={(e) => setCopyMenu(e.target.checked)}
            className="w-4 h-4 accent-neutral-950"
          />
          Main restaurant-এর menu আর table copy করো
        </label>
      </div>
    </div>
  )
}
