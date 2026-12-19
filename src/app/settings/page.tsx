'use client'

import { useState, useEffect, useRef } from 'react'
import { useAuth } from '@/contexts/AuthContext'
import { getTablesByFloor, Floor, Table } from '@/app/lib/api/tables'
import { getCashDrawerUrl, setCashDrawerUrl as saveCashDrawerUrl } from '@/app/lib/cashDrawer'
import BackButton from '@/components/BackButton'
import Toast from '@/components/Toast'
import ConfirmModal, { type PendingConfirm } from '@/components/ConfirmModal'
import { useToast } from '@/hooks/useToast'
import { ensureSession } from '@/lib/supabase-client'
import StaffManager from '@/components/StaffManager'
import BranchManager from '@/components/BranchManager'
import IntegrationsPanel from '@/components/IntegrationsPanel'
import WebsitePanel from '@/components/WebsitePanel'
import {
  fetchOrganizationById,
  fetchRestaurantSettingsForOrg,
  upsertRestaurantSettings,
  updateOrganizationDisplayName,
  fetchInvoiceSettings,
  upsertInvoiceSettings,
} from '@/app/lib/db/org'
import {
  fetchFloorsForOrg,
  createFloor,
  updateFloorName,
  deleteFloorById,
  createTable,
  updateTable,
  deleteTable,
} from '@/app/lib/db/tables'

type InvoiceSettings = {
  show_logo: boolean
  show_business_info: boolean
  show_table_number: boolean
  show_order_type: boolean
  show_customer_name: boolean
  show_date_time: boolean
  show_item_prices: boolean
  show_thank_you: boolean
  custom_header: string
  custom_footer: string
}

const defaultInvoiceSettings: InvoiceSettings = {
  show_logo: true,
  show_business_info: true,
  show_table_number: true,
  show_order_type: true,
  show_customer_name: true,
  show_date_time: true,
  show_item_prices: true,
  show_thank_you: true,
  custom_header: '',
  custom_footer: 'Thank you for your visit!\nPlease come again'
}

export default function SettingsPage() {
  // ===== FIX 1: Get org from AuthContext + localStorage fallback =====
  const { user, organization, refreshOrganization } = useAuth()
  const [orgId, setOrgId] = useState<string | null>(null)

  // Load orgId from localStorage in browser only (avoid SSR)
  useEffect(() => {
    if (typeof window === 'undefined') return
    const stored = localStorage.getItem('current_organization_id')
    if (stored) setOrgId(stored)
  }, [])
  useEffect(() => {
    if (organization?.id && organization.id !== orgId) {
      setOrgId(organization.id)
    }
  }, [organization])

  const [activeTab, setActiveTab] = useState<'restaurant' | 'tables' | 'printer' | 'invoice' | 'staff' | 'branches' | 'integrations' | 'website'>('restaurant')
  
  // Restaurant info state
  const [restaurantInfo, setRestaurantInfo] = useState({
    name: '',
    address: '',
    phone: '',
    email: ''
  })
  const [restaurantSettingsId, setRestaurantSettingsId] = useState<string | null>(null)
  const [restaurantInfoLoading, setRestaurantInfoLoading] = useState(false)
  const [savingRestaurantInfo, setSavingRestaurantInfo] = useState(false)

  // Track if loadSettings has run to prevent re-runs
  const loadSettingsRanRef = useRef(false)

  // Tables state
  const [floors, setFloors] = useState<Floor[]>([])
  const [selectedFloor, setSelectedFloor] = useState<Floor | null>(null)
  const [tables, setTables] = useState<Table[]>([])
  const [loading, setLoading] = useState(true)

  // Modals
  const [showFloorModal, setShowFloorModal] = useState(false)
  const [showTableModal, setShowTableModal] = useState(false)
  const [editingFloor, setEditingFloor] = useState<Floor | null>(null)
  const [editingTable, setEditingTable] = useState<Table | null>(null)

  // Form states
  const [floorForm, setFloorForm] = useState({ name: '' })
  const [tableForm, setTableForm] = useState<{ 
    table_number: string
    floor_id: string
    seats: string
  }>({ 
    table_number: '', 
    floor_id: '',
    seats: '4'
  })

  // Printer & Cash Drawer
  const [cashDrawerUrl, setCashDrawerUrl] = useState('')

  // Invoice customization
  const [invoiceSettings, setInvoiceSettings] = useState<InvoiceSettings>(defaultInvoiceSettings)
  const [showInvoicePreview, setShowInvoicePreview] = useState(false)

  const { toast, showToast, hideToast } = useToast()
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null)

  // Fetch data when org is available
  useEffect(() => {
    if (!orgId) return
    const controller = new AbortController()
    fetchFloors(controller.signal)
    return () => controller.abort()
  }, [orgId])

  useEffect(() => {
    if (!selectedFloor) return
    const controller = new AbortController()
    fetchTables(controller.signal)
    return () => controller.abort()
  }, [selectedFloor])

  useEffect(() => {
    setCashDrawerUrl(getCashDrawerUrl())
  }, [activeTab])

  useEffect(() => {
    if (!orgId) return
    const controller = new AbortController()
    loadInvoiceSettings(controller.signal)
    return () => controller.abort()
  }, [orgId])

  // loadSettings with timeout to prevent hanging on slow/serverless; use overrideOrgId when loading from AuthContext
  const loadSettings = async (skipLoadingState?: boolean, overrideOrgId?: string | null, signal?: AbortSignal) => {
    const effectiveOrgId = overrideOrgId ?? orgId
    if (!effectiveOrgId) return
    if (!skipLoadingState) {
      setRestaurantInfoLoading(true)
      const safetyTimer = setTimeout(() => setRestaurantInfoLoading(false), 10000)
      try {
        await loadSettingsInner(false, effectiveOrgId, signal)
      } finally {
        clearTimeout(safetyTimer)
        setRestaurantInfoLoading(false)
      }
      return
    }
    await loadSettingsInner(true, effectiveOrgId, signal)
  }

  const loadSettingsInner = async (skipLoadingState: boolean, effectiveOrgId: string, signal?: AbortSignal) => {
    if (!effectiveOrgId) return
    if (signal?.aborted) return
    const sessionResult = await ensureSession()
    const timeout = (ms: number) => new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
    try {
      let orgData: { id: string; name: string; display_name?: string | null } | null = null

      if (signal?.aborted) return
      const { data: orgResp, error: orgError } = await Promise.race([
        fetchOrganizationById(effectiveOrgId),
        timeout(25000)
      ]) as Awaited<ReturnType<typeof fetchOrganizationById>>

      if (signal?.aborted) return
      if (orgResp && !orgError) {
        orgData = orgResp
        setRestaurantInfo(prev => ({
          ...prev,
          name: (orgResp.display_name || orgResp.name) ?? prev.name
        }))
      }

      if (signal?.aborted) return
      const { data: settingsData, error: settingsError } = await Promise.race([
        fetchRestaurantSettingsForOrg(effectiveOrgId),
        timeout(25000)
      ]) as Awaited<ReturnType<typeof fetchRestaurantSettingsForOrg>>

      if (signal?.aborted) return

      if (settingsData && !settingsError) {
        setRestaurantSettingsId(settingsData.id)
        const restaurantInfoToSet = {
          name: (settingsData.display_name as string) || orgData?.name || '',
          address: (settingsData.address as string) ?? '',
          phone: (settingsData.phone as string) ?? '',
          email: (settingsData.email as string) ?? ''
        }
        setRestaurantInfo(restaurantInfoToSet)
      } else {
        // No restaurant_settings row: form only from org (name) and empty for rest — never from localStorage/cache
        setRestaurantInfo({
          name: (orgData?.display_name || orgData?.name) ?? '',
          address: '',
          phone: '',
          email: ''
        })
      }
    } catch (e) {
      if (e instanceof Error && (e.name === 'AbortError' || e.message === 'timeout')) return
      console.error('Load settings error:', e)
    } finally {
      if (!skipLoadingState) setRestaurantInfoLoading(false)
    }
  }

  // Run loadSettings when organization is available from AuthContext (avoids empty form / timing in production)
  useEffect(() => {
    const effectiveOrgId = organization?.id ?? null
    if (!effectiveOrgId) return
    loadSettingsRanRef.current = false
    const controller = new AbortController()
    loadSettings(false, effectiveOrgId, controller.signal)
    return () => controller.abort()
  }, [organization?.id])

  const fetchFloors = async (signal?: AbortSignal) => {
    if (!orgId) return
    try {
      const { data, error } = await fetchFloorsForOrg(orgId)
      if (signal?.aborted) return

      if (error) {
        console.error('Error fetching floors:', error)
        showToast('Failed to load floors', 'error')
        return
      }
      setFloors(data || [])
      if (data && data.length > 0 && !selectedFloor) {
        setSelectedFloor(data[0])
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return
      console.error('Error fetching floors:', error)
      showToast('Failed to load floors', 'error')
    } finally {
      setLoading(false)
    }
  }

  const fetchTables = async (signal?: AbortSignal) => {
    if (!selectedFloor || !orgId) return
    try {
      const data = await getTablesByFloor(selectedFloor.id, orgId)
      if (signal?.aborted) return
      setTables(data)
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return
      console.error('Error fetching tables:', error)
    }
  }

  // ===== FIX 3: Save with proper AbortError handling =====
  const handleSaveRestaurantInfo = async () => {
    if (!restaurantInfo.name?.trim()) {
      showToast('Please enter restaurant name', 'error')
      return
    }
    if (!orgId) {
      showToast('No organization selected. Please wait or refresh.', 'error')
      return
    }
    await ensureSession()
    setSavingRestaurantInfo(true)
    const safetyTimer = setTimeout(() => {
      setSavingRestaurantInfo(false)
    }, 15000)
    const timeoutMs = 12000
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Save timed out. Please try again.')), timeoutMs)
    )
    try {
      const displayName = restaurantInfo.name.trim()
      const updatedAt = new Date().toISOString()

      const savePromise = (async () => {
        // 1) Save restaurant_settings (display_name, address, phone, email)
        await upsertRestaurantSettings(orgId, {
          display_name: displayName,
          address: restaurantInfo.address?.trim() ?? null,
          phone: restaurantInfo.phone?.trim() ?? null,
          email: restaurantInfo.email?.trim() ?? null,
          updated_at: updatedAt,
        })

        // 2) Update organizations table (name and display_name with restaurant name)
        const { error: orgError } = await updateOrganizationDisplayName(orgId, displayName, updatedAt)
        if (orgError) throw orgError

        // 3) Update localStorage so sidebar and other pages see the new name immediately
        if (typeof window !== 'undefined') localStorage.setItem('restaurantInfo', JSON.stringify(restaurantInfo))
      })()

      await Promise.race([savePromise, timeoutPromise])

      showToast('Settings saved!', 'success')
      await loadSettings(true)

      // 4) Update AuthContext organization state so sidebar name updates without reload
      await refreshOrganization()
      if (typeof window !== 'undefined') {
        localStorage.setItem('restaurantInfo', JSON.stringify(restaurantInfo))
        // Update organizations cache in localStorage with new name
        const cachedOrgs = localStorage.getItem('organizations_cache')
        if (cachedOrgs) {
          try {
            const orgs = JSON.parse(cachedOrgs)
            if (Array.isArray(orgs)) {
              const updated = orgs.map((o: { id: string; name?: string; display_name?: string }) =>
                o.id === orgId ? { ...o, name: displayName, display_name: displayName } : o
              )
              localStorage.setItem('organizations_cache', JSON.stringify(updated))
            } else {
              // restore valid shape in case of corrupted cache
              localStorage.removeItem('organizations_cache')
            }
          } catch (e) {
            console.warn('Invalid organizations_cache in localStorage, clearing.', e)
            localStorage.removeItem('organizations_cache')
          }
        }
        // Update organization_cache single org
        const cachedOrg = localStorage.getItem('organization_cache')
        if (cachedOrg) {
          try {
            const org = JSON.parse(cachedOrg) as { id: string; name?: string; display_name?: string }
            if (org?.id === orgId) {
              localStorage.setItem('organization_cache', JSON.stringify({ ...org, name: displayName, display_name: displayName }))
            }
          } catch (e) {
            console.warn('Invalid organization_cache in localStorage, clearing.', e)
            localStorage.removeItem('organization_cache')
          }
        }
      }
    } catch (error) {
      // ===== FIX: Ignore AbortError silently =====
      if (error instanceof Error && error.name === 'AbortError') {
        // Do nothing - don't show error toast
      } else {
        console.error('Save error:', error)
        const msg = String((error as Error)?.message || (error as { message?: string })?.message || 'Unknown error')
        const isPermissionError = /app\.current_tenant_id|current_tenant_id|row-level security|policy|permission denied|violates row-level security/i.test(msg)
        if (msg.includes('timed out')) {
          showToast(msg, 'error')
        } else if (isPermissionError) {
          showToast(`Failed: ${msg.slice(0, 80)}${msg.length > 80 ? '…' : ''}. Already ran RUN_ONCE_settings_fix.sql? Try Save again.`, 'error')
        } else {
          showToast('Failed: ' + msg, 'error')
        }
      }
    } finally {
      clearTimeout(safetyTimer)
      setSavingRestaurantInfo(false)
    }
  }

  // Add/Edit Floor
  const handleSaveFloor = async () => {
    if (!floorForm.name.trim()) {
      showToast('Please enter floor name', 'error')
      return
    }
    if (!orgId) {
      showToast('No organization selected. Please wait or refresh.', 'error')
      return
    }
    if (editingFloor) {
      try {
        const { error } = await updateFloorName(orgId, editingFloor.id, floorForm.name.trim())

        if (error) throw error
        showToast('Floor updated!', 'success')
        setShowFloorModal(false)
        setEditingFloor(null)
        setFloorForm({ name: '' })
        setFloors(prev => prev.map(f => f.id === editingFloor.id ? { ...f, name: floorForm.name.trim() } : f))
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return
        console.error('Error saving floor:', error)
        const errMsg = error instanceof Error ? error.message : JSON.stringify(error)
        showToast('Failed to save floor: ' + errMsg, 'error')
      }
      return
    }

    // Add new floor — optimistic UI
    const tempId = `temp-floor-${Date.now()}`
    const optimisticFloor: Floor = {
      id: tempId,
      name: floorForm.name.trim(),
      display_order: floors.length,
      is_active: true
    }
    setFloors(prev => [...prev, optimisticFloor])
    setShowFloorModal(false)
    setEditingFloor(null)
    setFloorForm({ name: '' })

    try {
      const { data, error } = await createFloor(orgId, optimisticFloor.name, optimisticFloor.display_order)

      if (error) throw error
      showToast('Floor added!', 'success')
      setFloors(prev => prev.map(f => f.id === tempId ? (data as Floor) : f))
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return
      console.error('Floor insert error:', error)
      setFloors(prev => prev.filter(f => f.id !== tempId))
      const errMsg = (error as { message?: string })?.message ?? (error instanceof Error ? error.message : JSON.stringify(error))
      showToast('Failed to save floor: ' + errMsg, 'error')
    }
  }

  // Delete Floor
  const handleDeleteFloor = (floor: Floor) => {
    setPendingConfirm({
      title: `Delete floor "${floor.name}"?`,
      message: 'This will delete all tables on this floor.',
      action: () => deleteFloor(floor),
    })
  }

  const deleteFloor = async (floor: Floor) => {
    if (!orgId) return
    if (floor.id.startsWith('temp-')) {
      setFloors(prev => prev.filter(f => f.id !== floor.id))
      return
    }
    const prevFloors = floors
    setFloors(prev => prev.filter(f => f.id !== floor.id))
    if (selectedFloor?.id === floor.id) {
      const next = prevFloors.find(f => f.id !== floor.id)
      setSelectedFloor(next ?? null)
      setTables([])
    }
    try {
      const { error } = await deleteFloorById(orgId, floor.id)

      if (error) throw error
      showToast('Floor deleted!', 'success')
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return
      console.error('Error deleting floor:', error)
      setFloors(prevFloors)
      if (selectedFloor?.id === floor.id) setSelectedFloor(floor)
      showToast('Failed to delete floor', 'error')
    }
  }

  // Add/Edit Table
  const handleSaveTable = async () => {
    if (!tableForm.table_number.trim()) {
      showToast('Please enter table number', 'error')
      return
    }

    if (!editingTable && !tableForm.floor_id) {
      showToast('Please select a floor', 'error')
      return
    }

    if (editingTable) {
      try {
        const { error } = await updateTable(editingTable.id, {
          table_number: tableForm.table_number.trim(),
          seats: parseInt(tableForm.seats, 10) || 4,
        })

        if (error) throw error
        showToast('Table updated!', 'success')
        setShowTableModal(false)
        setEditingTable(null)
        setTableForm({ table_number: '', floor_id: '', seats: '4' })
        setTables(prev => prev.map(t => t.id === editingTable.id
          ? { ...t, table_number: parseInt(tableForm.table_number, 10) || t.table_number, seats: parseInt(tableForm.seats, 10) || 4 }
          : t))
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return
        console.error('Error saving table:', error)
        showToast('Failed to save table', 'error')
      }
      return
    }

    // Add new table
    if (!orgId) {
      showToast('No organization selected. Please wait or refresh.', 'error')
      return
    }
    const floorId = tableForm.floor_id
    const floor = floors.find(f => f.id === floorId)
    const tableNum = parseInt(tableForm.table_number, 10) || 0
    const seats = parseInt(tableForm.seats, 10) || 4
    const tempId = `temp-table-${Date.now()}`
    const optimisticTable: Table = {
      id: tempId,
      floor_id: floorId,
      table_number: tableNum,
      seats,
      status: 'available',
      is_active: true,
      floor: floor ?? undefined
    }
    setShowTableModal(false)
    setEditingTable(null)
    setTableForm({ table_number: '', floor_id: '', seats: '4' })
    if (floor) setSelectedFloor(floor)
    if (floorId === selectedFloor?.id) {
      setTables(prev => [...prev, optimisticTable])
    }

    try {
      const { data, error } = await createTable(orgId, floorId, String(tableNum), seats)

      if (error) throw error
      showToast('Table created successfully!', 'success')
      setTables(prev => prev.map(t => t.id === tempId ? (data as Table) : t))
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return
      console.error('Table creation error:', error)
      setTables(prev => prev.filter(t => t.id !== tempId))
      const errMsg = (error as { message?: string })?.message ?? (error instanceof Error ? error.message : JSON.stringify(error))
      showToast('Failed to create table: ' + errMsg, 'error')
    }
  }

  // Delete Table
  const handleDeleteTable = (table: Table) => {
    setPendingConfirm({
      title: `Delete Table ${table.table_number}?`,
      message: 'This table will be removed.',
      action: () => deleteTableRow(table),
    })
  }

  const deleteTableRow = async (table: Table) => {

    const prevTables = tables
    setTables(prev => prev.filter(t => t.id !== table.id))

    if (table.id.startsWith('temp-')) return

    try {
      const { error } = await deleteTable(table.id)

      if (error) throw error
      showToast('Table deleted!', 'success')
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return
      console.error('Error deleting table:', error)
      setTables(prevTables)
      showToast('Failed to delete table', 'error')
    }
  }

  const saveInvoiceSettings = async () => {
    if (!orgId) {
      showToast('No organization selected. Please wait or refresh.', 'error')
      return
    }
    try {
      const updatedAt = new Date().toISOString()
      const { error } = await upsertInvoiceSettings(orgId, invoiceSettings as unknown as Record<string, unknown>, updatedAt)
      if (error) throw error
      showToast('✅ Invoice settings saved!', 'success')
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return
      console.error('Save error:', JSON.stringify(error), error)
      showToast('Failed to save settings', 'error')
    }
  }

  const loadInvoiceSettings = async (signal?: AbortSignal) => {
    if (!orgId) return
    try {
      const { data, error } = await fetchInvoiceSettings(orgId)
      if (signal?.aborted) return

      if (!error && data) {
        setInvoiceSettings(prev => ({
          ...defaultInvoiceSettings,
          ...prev,
          ...(data as Partial<InvoiceSettings>),
        }))
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return
      // keep default invoice settings on other errors
    }
  }

  return (
    <div className="min-h-screen bg-neutral-50 p-4 lg:p-6">
      {/* Header */}
      <div className="mb-6 flex items-center gap-4">
        <BackButton />
        <div>
          <h1 className="flex items-center gap-3 text-2xl lg:text-3xl font-display font-black tracking-wide text-slate-900 mb-1"><span className="w-11 h-11 rounded-2xl bg-gradient-to-br from-slate-600 to-neutral-800 shadow-lg flex items-center justify-center text-xl flex-shrink-0">⚙️</span>Settings</h1>
          <p className="text-slate-600 text-sm">Manage your restaurant configuration</p>
        </div>
      </div>

      {!user && orgId && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-amber-800 text-sm mb-6">
          <span>
            Session expired. Please{' '}
            <a href="/login" className="underline font-bold hover:no-underline">log in again</a>
            {' '}to load and save settings.
          </span>
        </div>
      )}
      {!orgId && user && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-amber-800 text-sm mb-6">
          <span>
            No organization selected. Try{' '}
            <button type="button" onClick={() => window.location.reload()} className="underline font-bold hover:no-underline">
              refreshing the page
            </button>
            {' '}or log in again.
          </span>
        </div>
      )}

      {/* Tabs */}
      <div className="bg-white rounded-xl border-2 border-slate-200 mb-6 overflow-x-auto">
        <div className="flex min-w-max p-1">
          <button
            type="button"
            onClick={() => setActiveTab('restaurant')}
            className={`px-6 py-4 whitespace-nowrap rounded-xl font-bold transition-all ${
              activeTab === 'restaurant'
                ? 'bg-slate-900 text-white shadow-lg'
                : 'bg-white text-slate-700 border-2 border-slate-200 hover:border-slate-300'
            }`}
          >
            🏪 Restaurant Info
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('tables')}
            className={`px-6 py-4 whitespace-nowrap rounded-xl font-bold transition-all ml-1 ${
              activeTab === 'tables'
                ? 'bg-slate-900 text-white shadow-lg'
                : 'bg-white text-slate-700 border-2 border-slate-200 hover:border-slate-300'
            }`}
          >
            🪑 Tables & Floors
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('printer')}
            className={`px-6 py-4 whitespace-nowrap rounded-xl font-bold transition-all ml-1 ${
              activeTab === 'printer'
                ? 'bg-slate-900 text-white shadow-lg'
                : 'bg-white text-slate-700 border-2 border-slate-200 hover:border-slate-300'
            }`}
          >
            🖨️ Printer & Cash Drawer
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('invoice')}
            className={`px-6 py-4 whitespace-nowrap rounded-xl font-bold transition-all ml-1 ${
              activeTab === 'invoice'
                ? 'bg-slate-900 text-white shadow-lg'
                : 'bg-white text-slate-700 border-2 border-slate-200 hover:border-slate-300'
            }`}
          >
            🧾 Invoice
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('staff')}
            className={`px-6 py-4 whitespace-nowrap rounded-xl font-bold transition-all ml-1 ${
              activeTab === 'staff'
                ? 'bg-slate-900 text-white shadow-lg'
                : 'bg-white text-slate-700 border-2 border-slate-200 hover:border-slate-300'
            }`}
          >
            👥 Staff
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('branches')}
            className={`px-6 py-4 whitespace-nowrap rounded-xl font-bold transition-all ml-1 ${
              activeTab === 'branches'
                ? 'bg-slate-900 text-white shadow-lg'
                : 'bg-white text-slate-700 border-2 border-slate-200 hover:border-slate-300'
            }`}
          >
            🏢 Branches
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('integrations')}
            className={`px-6 py-4 whitespace-nowrap rounded-xl font-bold transition-all ml-1 ${
              activeTab === 'integrations'
                ? 'bg-slate-900 text-white shadow-lg'
                : 'bg-white text-slate-700 border-2 border-slate-200 hover:border-slate-300'
            }`}
          >
            🐼 Integrations
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('website')}
            className={`px-6 py-4 whitespace-nowrap rounded-xl font-bold transition-all ml-1 ${
              activeTab === 'website'
                ? 'bg-gradient-to-r from-emerald-600 to-teal-500 text-white shadow-lg'
                : 'bg-white text-slate-700 border-2 border-slate-200 hover:border-slate-300'
            }`}
          >
            🌐 Website
          </button>
        </div>
      </div>

      {/* Staff Tab */}
      {activeTab === 'staff' && <StaffManager />}

      {activeTab === 'branches' && <BranchManager />}

      {/* Integrations Tab */}
      {activeTab === 'integrations' && <IntegrationsPanel />}

      {activeTab === 'website' && <WebsitePanel />}

      {/* Restaurant Info Tab */}
      {activeTab === 'restaurant' && (
        <div className="bg-white rounded-xl lg:rounded-2xl p-4 lg:p-8 border-2 border-slate-200">
          <h2 className="text-xl lg:text-2xl font-bold text-slate-900 mb-6">Restaurant Information</h2>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="lg:col-span-2">
              <label className="block text-sm font-bold text-slate-700 mb-2">Restaurant Name (Business Name)</label>
              <input
                type="text"
                value={restaurantInfo.name}
                onChange={(e) => setRestaurantInfo({ ...restaurantInfo, name: e.target.value })}
                className="w-full px-4 py-3 text-base rounded-lg border-2 border-slate-200 focus:border-emerald-500 focus:outline-none text-slate-900 placeholder:text-slate-400"
              />
            </div>

            <div className="lg:col-span-2">
              <label className="block text-sm font-bold text-slate-700 mb-2">Address</label>
              <input
                type="text"
                value={restaurantInfo.address}
                onChange={(e) => setRestaurantInfo({ ...restaurantInfo, address: e.target.value })}
                className="w-full px-4 py-3 text-base rounded-lg border-2 border-slate-200 focus:border-emerald-500 focus:outline-none text-slate-900 placeholder:text-slate-400"
              />
            </div>

            <div>
              <label className="block text-sm font-bold text-slate-700 mb-2">Phone</label>
              <input
                type="tel"
                value={restaurantInfo.phone}
                onChange={(e) => setRestaurantInfo({ ...restaurantInfo, phone: e.target.value })}
                className="w-full px-4 py-3 text-base rounded-lg border-2 border-slate-200 focus:border-emerald-500 focus:outline-none text-slate-900 placeholder:text-slate-400"
              />
            </div>

            <div>
              <label className="block text-sm font-bold text-slate-700 mb-2">Email</label>
              <input
                type="email"
                value={restaurantInfo.email}
                onChange={(e) => setRestaurantInfo({ ...restaurantInfo, email: e.target.value })}
                className="w-full px-4 py-3 text-base rounded-lg border-2 border-slate-200 focus:border-emerald-500 focus:outline-none text-slate-900 placeholder:text-slate-400"
              />
            </div>
          </div>

          <button
            type="button"
            onClick={handleSaveRestaurantInfo}
            disabled={restaurantInfoLoading || savingRestaurantInfo || !orgId || !user}
            className="mt-6 px-8 py-4 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-500 hover:from-emerald-500 hover:to-teal-400 shadow-[0_8px_20px_rgba(5,150,105,0.35)] text-white font-bold transition-colors disabled:opacity-60"
          >
            {!user && orgId ? 'Log in to save' : !orgId ? 'No organization' : savingRestaurantInfo ? 'Saving…' : restaurantInfoLoading ? 'Loading…' : '💾 Save Restaurant Info'}
          </button>
        </div>
      )}

      {/* Printer & Cash Drawer Tab */}
      {activeTab === 'printer' && (
        <div className="bg-white rounded-xl lg:rounded-2xl p-4 lg:p-8 border-2 border-slate-200">
          <h2 className="text-xl lg:text-2xl font-bold text-slate-900 mb-6">Printer & Cash Drawer</h2>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="lg:col-span-2">
              <label className="block text-sm font-bold text-slate-700 mb-2">Cash drawer endpoint</label>
              <input
                type="text"
                value={cashDrawerUrl}
                onChange={(e) => setCashDrawerUrl(e.target.value)}
                onBlur={() => saveCashDrawerUrl(cashDrawerUrl)}
                placeholder="e.g. http://localhost:9100/open"
                className="w-full px-4 py-3 text-base rounded-lg border-2 border-slate-200 focus:border-emerald-500 focus:outline-none text-slate-900 placeholder:text-slate-400"
              />
              <button type="button" onClick={() => { saveCashDrawerUrl(cashDrawerUrl); showToast('Printer settings saved', 'success') }} className="mt-3 px-5 py-2.5 bg-emerald-500 text-white rounded-lg font-bold hover:bg-emerald-600">💾 Save Printer Settings</button>
              <p className="text-xs text-slate-500 mt-1">বিল প্রিন্ট করার সময় &quot;Print (open drawer)&quot; দিলে এই URL এ request যাবে। লোকাল সার্ভিস চালু থাকলে ক্যাশ ড্রয়ার খুলবে।</p>
            </div>
          </div>
        </div>
      )}

      {/* Invoice Tab */}
      {activeTab === 'invoice' && (
        <div className="bg-white rounded-xl p-6 border-2 border-slate-200">
          <h2 className="text-2xl font-bold mb-6">🖨️ Invoice Customization</h2>

          <div className="space-y-6">
            {/* Toggle Options */}
            <div>
              <h3 className="font-bold text-slate-700 mb-3">Show/Hide Elements</h3>
              <div className="space-y-3">
                {(
                  [
                    { key: 'show_business_info' as const, label: 'Business Info (Name, Address, Phone)' },
                    { key: 'show_table_number' as const, label: 'Table Number' },
                    { key: 'show_order_type' as const, label: 'Order Type (Dine-in/Takeaway)' },
                    { key: 'show_customer_name' as const, label: 'Customer Name' },
                    { key: 'show_date_time' as const, label: 'Date & Time' },
                    { key: 'show_item_prices' as const, label: 'Individual Item Prices' },
                    { key: 'show_thank_you' as const, label: 'Thank You Message' }
                  ] as const
                ).map(option => (
                  <label key={option.key} className="flex items-center justify-between p-3 bg-slate-50 rounded-lg cursor-pointer hover:bg-slate-100">
                    <span className="font-medium text-slate-900">{option.label}</span>
                    <div className="flex items-center gap-3">
                      <input
                        type="checkbox"
                        checked={invoiceSettings[option.key]}
                        onChange={(e) =>
                          setInvoiceSettings({
                            ...invoiceSettings,
                            [option.key]: e.target.checked
                          })
                        }
                        className="w-5 h-5 text-emerald-500 rounded focus:ring-emerald-500"
                      />
                      <span
                        className={`text-xs font-bold ${
                          invoiceSettings[option.key] ? 'text-emerald-600' : 'text-slate-400'
                        }`}
                      >
                        {invoiceSettings[option.key] ? 'ON' : 'OFF'}
                      </span>
                    </div>
                  </label>
                ))}
              </div>
            </div>

            {/* Custom Header */}
            <div>
              <label className="block font-bold text-slate-700 mb-2">Custom Header Text (Optional)</label>
              <input
                type="text"
                value={invoiceSettings.custom_header}
                onChange={(e) =>
                  setInvoiceSettings({
                    ...invoiceSettings,
                    custom_header: e.target.value
                  })
                }
                placeholder="e.g., Welcome to our restaurant!"
                className="w-full px-4 py-3 border-2 border-slate-200 rounded-lg text-slate-900"
              />
              <p className="text-xs text-slate-500 mt-1">Will appear at the top of invoice</p>
            </div>

            {/* Custom Footer */}
            <div>
              <label className="block font-bold text-slate-700 mb-2">Custom Footer Text</label>
              <textarea
                value={invoiceSettings.custom_footer}
                onChange={(e) =>
                  setInvoiceSettings({
                    ...invoiceSettings,
                    custom_footer: e.target.value
                  })
                }
                rows={3}
                className="w-full px-4 py-3 border-2 border-slate-200 rounded-lg text-slate-900"
              />
              <p className="text-xs text-slate-500 mt-1">Will appear at the bottom of invoice</p>
            </div>

            {/* Save & Preview */}
            <div className="flex gap-3 pt-4 border-t-2">
              <button
                type="button"
                onClick={saveInvoiceSettings}
                className="flex-1 py-3 bg-emerald-500 text-white rounded-lg font-bold hover:bg-emerald-600"
              >
                💾 Save Invoice Settings
              </button>
              <button
                type="button"
                onClick={() => setShowInvoicePreview(v => !v)}
                className="flex-1 py-3 bg-blue-500 text-white rounded-lg font-bold hover:bg-blue-600"
              >
                👁️ Preview Invoice
              </button>
            </div>
            {showInvoicePreview && (
              <div className="mt-4 mx-auto max-w-[280px] bg-white border-2 border-dashed border-slate-300 rounded-lg p-4 font-mono text-xs text-slate-800 shadow">
                {invoiceSettings.show_business_info && (<div className="text-center"><div className="font-black text-base">{restaurantInfo.name || 'Restaurant'}</div>{restaurantInfo.address && <div>{restaurantInfo.address}</div>}{restaurantInfo.phone && <div>{restaurantInfo.phone}</div>}</div>)}
                <div className="border-t border-dashed my-2" />
                {invoiceSettings.show_table_number && <div>Table: 1</div>}
                {invoiceSettings.show_order_type && <div>Type: Dine-in</div>}
                {invoiceSettings.show_customer_name && <div>Customer: Guest</div>}
                {invoiceSettings.show_date_time && <div>{new Date().toLocaleString()}</div>}
                <div className="border-t border-dashed my-2" />
                <div className="flex justify-between"><span>Set Menu 1 ×1</span>{invoiceSettings.show_item_prices && <span>৳300</span>}</div>
                <div className="border-t border-dashed my-2" />
                <div className="flex justify-between font-black"><span>TOTAL</span><span>৳300</span></div>
                {invoiceSettings.custom_footer && <div className="text-center mt-2">{invoiceSettings.custom_footer}</div>}
                {invoiceSettings.show_thank_you && <div className="text-center mt-1">Thank you!</div>}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Tables & Floors Tab */}
      {activeTab === 'tables' && (
        <div className="space-y-6">
          {/* Floors Section */}
          <div className="bg-white rounded-xl lg:rounded-2xl p-4 lg:p-8 border-2 border-slate-200">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6">
              <h2 className="text-xl lg:text-2xl font-bold text-slate-900">Floors ({floors.length})</h2>
              <button
                type="button"
                onClick={() => {
                  setEditingFloor(null)
                  setFloorForm({ name: '' })
                  setShowFloorModal(true)
                }}
                className="w-full sm:w-auto px-6 py-3 rounded-xl bg-gradient-to-r from-sky-500 to-blue-600 hover:from-sky-400 hover:to-blue-500 shadow-[0_8px_20px_rgba(14,165,233,0.35)] text-white font-bold transition-colors"
              >
                ➕ Add Floor
              </button>
            </div>

            <div className="overflow-x-auto">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 min-w-0">
              {floors.map(floor => (
                <div key={floor.id} className="bg-gradient-to-br from-slate-600 to-neutral-700 shadow-[0_8px_24px_rgba(71,85,105,0.35)] text-white rounded-2xl p-4 min-w-0">
                  <div className="flex items-center justify-between mb-2">
                    <h3 className="font-bold text-lg">{floor.name}</h3>
                    <div className="flex gap-2">
                      <button
                        onClick={() => {
                          setEditingFloor(floor)
                          setFloorForm({ name: floor.name })
                          setShowFloorModal(true)
                        }}
                        className="text-white/85 font-black uppercase tracking-wide hover:text-white font-brand whitespace-nowrap font-bold text-sm"
                      >
                        ✏️
                      </button>
                      <button
                        onClick={() => handleDeleteFloor(floor)}
                        className="text-rose-600 hover:text-rose-700 font-bold text-sm"
                      >
                        🗑️
                      </button>
                    </div>
                  </div>
                  <button
                    onClick={() => setSelectedFloor(floor)}
                    className={`w-full py-2 rounded-lg font-semibold text-sm transition-colors ${
                      selectedFloor?.id === floor.id
                        ? 'bg-emerald-500 text-white'
                        : 'bg-white text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    View Tables
                  </button>
                </div>
              ))}
              </div>
            </div>
          </div>

          {/* Tables Section */}
          {selectedFloor && (
            <div className="bg-white rounded-xl lg:rounded-2xl p-4 lg:p-8 border-2 border-slate-200">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6">
                <h2 className="text-xl lg:text-2xl font-bold text-slate-900">
                  Tables on {selectedFloor.name} ({tables.length})
                </h2>
                <button
                  type="button"
                  onClick={() => {
                    setEditingTable(null)
                    setTableForm({
                      table_number: '',
                      floor_id: selectedFloor?.id ?? floors[0]?.id ?? '',
                      seats: '4'
                    })
                    setShowTableModal(true)
                  }}
                  className="w-full sm:w-auto px-6 py-3 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-500 hover:from-emerald-500 hover:to-teal-400 shadow-[0_8px_20px_rgba(5,150,105,0.35)] text-white font-bold transition-colors"
                >
                  ➕ Add Table
                </button>
              </div>

              <div className="overflow-x-auto">
                <div className="grid grid-cols-1 md:grid-cols-4 gap-4 min-w-0">
                  {tables.map(table => (
                    <div key={table.id} className="bg-gradient-to-br from-slate-600 to-neutral-700 shadow-[0_8px_24px_rgba(71,85,105,0.35)] text-white rounded-2xl p-4 min-w-0">
                      <div className="text-center mb-3">
                        <div className="text-3xl font-brand font-black text-white">
                          {table.table_number}
                        </div>
                        <div className="text-sm text-white/80 font-semibold">{table.seats} seats</div>
                      </div>
                      <div className="flex gap-2">
                        <button
                          onClick={() => {
                            setEditingTable(table)
                            setTableForm({
                              table_number: table.table_number.toString(),
                              floor_id: table.floor_id,
                              seats: table.seats.toString()
                            })
                            setShowTableModal(true)
                          }}
                          className="flex-1 inline-flex items-center justify-center gap-1.5 py-2 rounded-lg border border-blue-500 text-blue-600 bg-white hover:bg-blue-50 font-semibold text-xs sm:text-sm shadow-sm transition-colors"
                        >
                          ✏️ <span>Edit</span>
                        </button>
                        <button
                          onClick={() => handleDeleteTable(table)}
                          className="w-10 h-10 inline-flex items-center justify-center rounded-full bg-rose-50 border border-rose-200 text-rose-600 hover:bg-rose-100 text-sm font-bold shadow-sm transition-colors"
                        >
                          🗑️
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Floor Modal */}
      {showFloorModal && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={() => setShowFloorModal(false)}>
          <div className="bg-white rounded-2xl lg:rounded-3xl p-4 lg:p-8 max-w-md w-full" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-xl lg:text-2xl font-bold text-slate-900 mb-6">
              {editingFloor ? '✏️ Edit Floor' : '➕ Add Floor'}
            </h2>
            <div className="mb-6">
              <label className="block text-sm font-bold text-slate-700 mb-2">Floor Name</label>
              <input
                type="text"
                value={floorForm.name}
                onChange={(e) => setFloorForm({ name: e.target.value })}
                placeholder="e.g., Ground Floor"
                className="w-full px-4 py-3 text-base rounded-lg border-2 border-slate-200 focus:border-emerald-500 focus:outline-none text-slate-900 placeholder:text-slate-400"
              />
            </div>
            <div className="flex flex-col sm:flex-row gap-3">
              <button
                type="button"
                onClick={() => setShowFloorModal(false)}
                className="flex-1 py-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveFloor}
                className="flex-1 py-3 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-500 hover:from-emerald-500 hover:to-teal-400 shadow-[0_8px_20px_rgba(5,150,105,0.35)] text-white font-bold"
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Table Modal */}
      {showTableModal && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={() => setShowTableModal(false)}>
          <div className="bg-white rounded-2xl lg:rounded-3xl p-4 lg:p-8 max-w-md w-full max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-xl lg:text-2xl font-bold text-slate-900 mb-6">
              {editingTable ? '✏️ Edit Table' : '➕ Add Table'}
            </h2>
            {!editingTable && (
              <div className="mb-4">
                <label className="block text-sm font-bold text-slate-700 mb-2">Floor *</label>
                <select
                  value={tableForm.floor_id}
                  onChange={(e) => setTableForm({ ...tableForm, floor_id: e.target.value })}
                  required
                  className="w-full px-4 py-3 border-2 border-slate-200 rounded-lg text-slate-900 focus:border-emerald-500 focus:outline-none"
                >
                  <option value="">Select Floor</option>
                  {floors.map(floor => (
                    <option key={floor.id} value={floor.id}>
                      {floor.name}
                    </option>
                  ))}
                </select>
                {floors.length === 0 && (
                  <div className="text-xs text-red-600 mt-1">
                    No floors found! Please create floors first in the Floors tab.
                  </div>
                )}
              </div>
            )}
            {editingTable && selectedFloor && (
              <div className="mb-4">
                <label className="block text-sm font-bold text-slate-700 mb-2">Floor</label>
                <div className="w-full px-4 py-3 rounded-lg bg-slate-100 text-slate-700 font-medium">
                  {selectedFloor.name}
                </div>
              </div>
            )}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-6">
              <div className="lg:col-span-2">
                <label className="block text-sm font-bold text-slate-700 mb-2">Table Number *</label>
                <input
                  type="text"
                  value={tableForm.table_number}
                  onChange={(e) => setTableForm({ ...tableForm, table_number: e.target.value })}
                  placeholder="e.g., 1, A1, VIP-1"
                  className="w-full px-4 py-3 text-base rounded-lg border-2 border-slate-200 focus:border-emerald-500 focus:outline-none text-slate-900 placeholder:text-slate-400"
                />
              </div>
              <div>
                <label className="block text-sm font-bold text-slate-700 mb-2">Number of Seats *</label>
                <input
                  type="number"
                  min={1}
                  value={tableForm.seats}
                  onChange={(e) => setTableForm({ ...tableForm, seats: e.target.value })}
                  className="w-full px-4 py-3 text-base rounded-lg border-2 border-slate-200 focus:border-emerald-500 focus:outline-none text-slate-900 placeholder:text-slate-400"
                />
              </div>
            </div>
            <div className="flex flex-col sm:flex-row gap-3">
              <button
                type="button"
                onClick={() => setShowTableModal(false)}
                className="flex-1 py-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveTable}
                className="flex-1 py-3 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-500 hover:from-emerald-500 hover:to-teal-400 shadow-[0_8px_20px_rgba(5,150,105,0.35)] text-white font-bold"
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}
      {toast && <Toast message={toast.message} type={toast.type} onClose={hideToast} />}
      <ConfirmModal pending={pendingConfirm} onClose={() => setPendingConfirm(null)} />
    </div>
  )
}
