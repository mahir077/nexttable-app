'use client'

import { useState, useEffect, useRef } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import Sidebar from '@/components/Sidebar'
import { getFloors, getTablesByFloor, getAllTables, Floor, Table } from '@/app/lib/api/tables'
import { getTodayStats, getWeeklyStats } from '@/app/lib/api/orders'
import type { Order } from '@/app/lib/api/orders'
import TableModal from '@/components/TableModal'
import LoadingSpinner from '@/components/LoadingSpinner'
import Toast from '@/components/Toast'
import { useToast } from '@/hooks/useToast'
import { useAuth } from '@/contexts/AuthContext'
import { fetchRestaurantDisplayName } from '@/app/lib/db/org'
import {
  fetchActiveOrdersByTables,
  fetchOrdersForTablesMerge,
  moveOrdersToTable,
  updateOrderTable,
  fetchActiveDineInOrders,
} from '@/app/lib/db/orders'
import { updateTableStatus, setTablesAvailable } from '@/app/lib/db/tables'
import { supabase } from '@/lib/supabase-client'

interface TodayStats {
  totalRevenue: number
  totalOrders: number
  paymentBreakdown: Record<string, number>
  popularItems: Array<{
    name: string
    name_bangla: string | null
    quantity: number
    revenue: number
  }>
}

export default function DashboardPage() {
  const router = useRouter()
  const { user, organization, loading: authLoading, isSuperAdmin, role } = useAuth()
  const { toast, showToast, hideToast } = useToast()
  // Role gates mirror Sidebar's model. role is null while loading / no staff
  // row; Sidebar shows everything then, so do the same here.
  const canPOS = !role || ['owner', 'manager', 'cashier', 'waiter', 'staff'].includes(role)
  const canBilling = !role || ['owner', 'manager', 'cashier', 'staff'].includes(role)
  const canManage = !role || ['owner', 'manager'].includes(role)
  const canSeeSales = !role || ['owner', 'manager', 'cashier', 'staff'].includes(role)
  const [currentDate, setCurrentDate] = useState<string>('')
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(false)
  const [floors, setFloors] = useState<Floor[]>([])
  const [selectedFloor, setSelectedFloor] = useState<Floor | null>(null)
  const [tables, setTables] = useState<Table[]>([])
  const [loading, setLoading] = useState(true)
  const [selectedTable, setSelectedTable] = useState<Table | null>(null)
  const [isModalOpen, setIsModalOpen] = useState(false)
  
  // Analytics states
  const [todayStats, setTodayStats] = useState<TodayStats>({
    totalRevenue: 0,
    totalOrders: 0,
    paymentBreakdown: {},
    popularItems: []
  })
  const [weeklyRevenue, setWeeklyRevenue] = useState(0)
  // Per-table food status: 'kot' = in kitchen, 'table' = at table
  const [tableFoodStatus, setTableFoodStatus] = useState<Record<string, 'kot' | 'table'>>({})
  // Pending bill amount per table (ready + served orders)
  const [tablePendingBills, setTablePendingBills] = useState<Record<string, number>>({})

  // Merge Table modal
  const [showMergeModal, setShowMergeModal] = useState(false)
  const [allTables, setAllTables] = useState<Table[]>([])
  const [mergeSelectedIds, setMergeSelectedIds] = useState<Set<string>>(new Set())
  const [mergePrimaryId, setMergePrimaryId] = useState<string>('')
  const [mergeLoading, setMergeLoading] = useState(false)
  // Merge Token (combine active bills into one)
  const [showMergeTokenModal, setShowMergeTokenModal] = useState(false)
  const [tokenOrders, setTokenOrders] = useState<Array<{ id: string; order_number?: string | null; token_number?: string | number | null; total: number; status: string; customer_name?: string | null }>>([])
  const [tokenSelectedIds, setTokenSelectedIds] = useState<Set<string>>(new Set())
  const [tokenPrimaryId, setTokenPrimaryId] = useState('')
  const [tokenLoading, setTokenLoading] = useState(false)

  // Change Table modal
  const [showChangeModal, setShowChangeModal] = useState(false)
  const [activeDineInOrders, setActiveDineInOrders] = useState<Order[]>([])
  const [availableTables, setAvailableTables] = useState<Table[]>([])
  const [changeOrderId, setChangeOrderId] = useState<string>('')
  const [changeNewTableId, setChangeNewTableId] = useState<string>('')
  const [changeLoading, setChangeLoading] = useState(false)

  // Restaurant name: org first (no wrong-tenant default), then DB, then fallback
  const [restaurantName, setRestaurantName] = useState<string>('')

  // Available tables count (for Dine-in quick action)
  const [availableTablesCount, setAvailableTablesCount] = useState<number>(0)

  const [orgIdFromStorage, setOrgIdFromStorage] = useState<string | null>(null)
  useEffect(() => {
    if (typeof window === 'undefined') return
    setOrgIdFromStorage(localStorage.getItem('current_organization_id'))
  }, [])

  const orgId = organization?.id ?? orgIdFromStorage
  // Offline: org id from storage is enough to open POS/dashboard;
  // the full organization object refreshes when back online.
  const hasOrg = !!orgId

  // Super admin: redirect to admin dashboard (no restaurant org)
  useEffect(() => {
    if (authLoading) return
    if (isSuperAdmin && !hasOrg && typeof window !== 'undefined') {
      window.location.href = '/admin/dashboard'
      return
    }
  }, [authLoading, isSuperAdmin])

  const orgIdStable = organization?.id ?? null
  const orgDisplayName = organization?.display_name ?? organization?.name ?? null

  useEffect(() => {
    if (orgDisplayName) setRestaurantName(orgDisplayName)
  }, [orgIdStable, orgDisplayName])

  useEffect(() => {
    const fetchRestaurantInfo = async () => {
      if (!orgId) return
      const timeout = (ms: number) => new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
      try {
        const result = await Promise.race([
          fetchRestaurantDisplayName(orgId),
          timeout(25000),
        ]) as { data: { display_name?: string } | null; error: unknown }

        if (!result.error && result.data?.display_name) {
          setRestaurantName(String(result.data.display_name))
          return
        }
      } catch (e) {
        if (e instanceof Error && e.message !== 'timeout') console.error('Error fetching restaurant info:', e)
      }
      if (typeof window !== 'undefined') {
        try {
          const saved = localStorage.getItem('restaurantInfo')
          if (saved) {
            const info = JSON.parse(saved) as { name?: string }
            if (info.name && typeof info.name === 'string') setRestaurantName(info.name)
          }
        } catch {
          // keep current
        }
      }
    }
    fetchRestaurantInfo()
  }, [orgId])

  // Set current date
  useEffect(() => {
    const today = new Date()
    const options: Intl.DateTimeFormatOptions = {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    }
    setCurrentDate(today.toLocaleDateString('en-US', options).toUpperCase())
  }, [])

  // Fetch floors only when organization is available from AuthContext (avoids timing issue + null orgId in production)
  useEffect(() => {
    const orgId = organization?.id ?? null
    if (orgId == null) {
      setLoading(false)
      setFloors([])
      setSelectedFloor(null)
      setTables([])
      return
    }
    const timeout = (ms: number) => new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
    async function loadFloors() {
      try {
        const floorsData = await Promise.race([getFloors((orgId ?? '')), timeout(25000)])
        setFloors(floorsData)
        if (floorsData.length > 0) {
          setSelectedFloor(floorsData[0])
          setLoading(false)
        } else {
          setSelectedFloor(null)
          setTables([])
          setLoading(false)
        }
      } catch {
        setFloors([])
        setSelectedFloor(null)
        setTables([])
        setLoading(false)
      }
    }
    loadFloors()
  }, [organization?.id])

  useEffect(() => {
    if (!hasOrg || !orgId || !selectedFloor) {
      if (!hasOrg || !orgId) setLoading(false)
      return
    }
    const floor = selectedFloor
    const oid = orgId
    const timeout = (ms: number) => new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
    async function loadTables() {
      setLoading(true)
      try {
        const tablesData = await Promise.race([getTablesByFloor(floor.id, oid), timeout(25000)])
        setTables(tablesData)
      } catch {
        setTables([])
      } finally {
        setLoading(false)
      }
    }
    loadTables()
  }, [hasOrg, orgId, selectedFloor])

  useEffect(() => {
    if (!hasOrg || !orgId) return
    const oid = orgId

    async function loadDashboardData() {
      try {
        const [floorsData, allTablesData, today, weekly] = await Promise.all([
          getFloors(oid),
          getAllTables(oid),
          getTodayStats(oid),
          getWeeklyStats(oid),
        ])

        setFloors(floorsData)
        if (!selectedFloor && floorsData.length > 0) {
          setSelectedFloor(floorsData[0])
        }

        setAvailableTablesCount(allTablesData.filter(t => t.status === 'available').length)
        setTodayStats(today)
        setWeeklyRevenue(weekly.totalRevenue)
      } catch {
        // Permission or network; keep default empty stats
      }
    }

    loadDashboardData()
    const interval = setInterval(loadDashboardData, 30000)
    return () => clearInterval(interval)
  }, [hasOrg, orgId, selectedFloor])

  useEffect(() => {
    if (!hasOrg || !orgId || tables.length === 0) {
      setTableFoodStatus({})
      setTablePendingBills({})
      return
    }
    const oid = orgId
    const tableIds = tables.map(t => t.id)
    async function fetchFoodStatusAndBills() {
      try {
        const { data } = await fetchActiveOrdersByTables(oid, tableIds, [
          'pending',
          'preparing',
          'ready',
          'served',
        ])
        const statusMap: Record<string, 'kot' | 'table'> = {}
        const billsMap: Record<string, number> = {}
        ;(data || []).forEach((row: { table_id: string | null; status: string; total?: number }) => {
          if (!row.table_id) return
          if (row.status === 'preparing' || row.status === 'pending') statusMap[row.table_id] = 'kot'
          if (row.status === 'ready' || row.status === 'served') statusMap[row.table_id] = 'table'
          if (row.status === 'ready' || row.status === 'served') {
            billsMap[row.table_id] = (billsMap[row.table_id] || 0) + (row.total ?? 0)
          }
        })
        setTableFoodStatus(statusMap)
        setTablePendingBills(billsMap)
      } catch {
        setTableFoodStatus({})
        setTablePendingBills({})
      }
    }
    fetchFoodStatusAndBills()
  }, [hasOrg, orgId, tables])

  // Handle table click — go to POS for that table
  const handleTableClick = (table: Table) => {
    if (table.status === 'occupied' || table.status === 'billing') {
      if (canBilling) router.push(`/billing?tableId=${table.id}`)
    } else if (canPOS) {
      router.push(`/pos?type=dine-in&tableId=${table.id}&floorId=${table.floor_id}`)
    }
  }

  // Handle status change
  const handleStatusChange = async (tableId: string, newStatus: string) => {
    if (!orgId) return
    try {
      const { error } = await updateTableStatus(orgId, tableId, newStatus)

      if (error) throw error

      setTables(prevTables =>
        prevTables.map(table =>
          table.id === tableId
            ? { ...table, status: newStatus as (typeof table)['status'] }
            : table
        )
      )
    } catch (error) {
      console.error('Error updating table status:', error)
      showToast('Failed to update table status', 'error')
    }
  }

  const openMergeTokenModal = async () => {
    if (!orgId) return
    setShowMergeTokenModal(true)
    setTokenSelectedIds(new Set())
    setTokenPrimaryId('')
    const { data, error } = await supabase.from('orders')
      .select('id, order_number, token_number, total, status, customer_name')
      .eq('organization_id', orgId)
      .in('status', ['pending', 'preparing', 'ready', 'served'])
      .order('created_at', { ascending: false })
    if (error) { showToast('Failed to load active bills', 'error'); return }
    setTokenOrders(data ?? [])
  }

  const handleMergeTokens = async () => {
    const selected = Array.from(tokenSelectedIds)
    if (selected.length < 2 || !tokenPrimaryId) { showToast('Select 2+ bills and the main bill to keep.', 'error'); return }
    setTokenLoading(true)
    try {
      const others = selected.filter(id => id !== tokenPrimaryId)
      // Move items into the primary bill, then remove the emptied bills.
      const { error: moveErr } = await supabase.from('order_items')
        .update({ order_id: tokenPrimaryId })
        .eq('organization_id', (orgId ?? ''))
        .in('order_id', others)
      if (moveErr) throw moveErr
      const { data: items } = await supabase.from('order_items')
        .select('quantity, unit_price').eq('organization_id', (orgId ?? '')).eq('order_id', tokenPrimaryId)
      const newTotal = (items ?? []).reduce((sum, i) => sum + (i.quantity || 0) * (i.unit_price || 0), 0)
      const { error: totErr } = await supabase.from('orders')
        .update({ subtotal: newTotal, total: newTotal, updated_at: new Date().toISOString() })
        .eq('id', tokenPrimaryId).eq('organization_id', (orgId ?? ''))
      if (totErr) throw totErr
      const { error: delErr } = await supabase.from('orders')
        .delete().eq('organization_id', (orgId ?? '')).in('id', others)
      if (delErr) throw delErr
      setShowMergeTokenModal(false)
      showToast('Bills merged into one token.', 'success')
    } catch (e) {
      console.error(e)
      showToast('Failed to merge bills', 'error')
    } finally { setTokenLoading(false) }
  }

  // Open Merge Table modal: load all tables
  const openMergeModal = async () => {
    if (!orgId) return
    setShowMergeModal(true)
    setMergeSelectedIds(new Set())
    setMergePrimaryId('')
    try {
      const tables = await getAllTables(orgId)
      setAllTables(tables)
    } catch (e) {
      console.error(e)
      showToast('Failed to load tables', 'error')
    }
  }

  const toggleMergeTable = (tableId: string) => {
    setMergeSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(tableId)) next.delete(tableId)
      else next.add(tableId)
      return next
    })
  }

  const handleMergeTables = async () => {
    const selected = Array.from(mergeSelectedIds)
    if (selected.length < 2) {
      showToast('Select at least 2 tables to merge.', 'error')
      return
    }
    if (!mergePrimaryId || !selected.includes(mergePrimaryId)) {
      showToast('Choose which table is the primary (table to keep).', 'error')
      return
    }
    setMergeLoading(true)
    try {
      const otherIds = selected.filter(id => id !== mergePrimaryId)
      const { data: ordersToMove } = await fetchOrdersForTablesMerge((orgId ?? ''), otherIds, [
        'pending',
        'preparing',
        'ready',
        'served',
      ])
      if (ordersToMove && ordersToMove.length > 0) {
        await moveOrdersToTable(
          (orgId ?? ''),
          ordersToMove.map(o => o.id),
          mergePrimaryId,
          new Date().toISOString(),
        )
      }
      await setTablesAvailable((orgId ?? ''), otherIds)
      setShowMergeModal(false)
      if (selectedFloor && orgId) {
        const tablesData = await getTablesByFloor(selectedFloor.id, (orgId ?? ''))
        setTables(tablesData)
      }
      showToast('Tables merged. All orders are now on the primary table.', 'success')
    } catch (e) {
      console.error(e)
      showToast('Failed to merge tables', 'error')
    } finally {
      setMergeLoading(false)
    }
  }

  // Open Change Table modal: load active dine-in orders and available tables
  const openChangeModal = async () => {
    if (!orgId) return
    setShowChangeModal(true)
    setChangeOrderId('')
    setChangeNewTableId('')
    try {
      const [ordersRes, tablesRes] = await Promise.all([
        fetchActiveDineInOrders((orgId ?? '')),
        getAllTables((orgId ?? '')),
      ])
      const tablesList = tablesRes || []
      setActiveDineInOrders((ordersRes.data as unknown as Order[]) || [])
      setAvailableTables(tablesList.filter(t => t.status === 'available'))
      setAllTables(tablesList)
    } catch (e) {
      console.error(e)
      showToast('Failed to load data', 'error')
    }
  }

  const handleChangeTable = async () => {
    if (!changeOrderId || !changeNewTableId) {
      showToast('Select an order and a new table.', 'error')
      return
    }
    const order = activeDineInOrders.find(o => o.id === changeOrderId)
    if (!order || !order.table_id) return
    const oldTableId = order.table_id
    if (oldTableId === changeNewTableId) {
      showToast('New table must be different from current table.', 'error')
      return
    }
    setChangeLoading(true)
    try {
      await updateOrderTable((orgId ?? ''), changeOrderId, changeNewTableId, new Date().toISOString())
      await updateTableStatus((orgId ?? ''), oldTableId, 'available')
      await updateTableStatus((orgId ?? ''), changeNewTableId, 'occupied')
      setShowChangeModal(false)
      if (selectedFloor && orgId) {
        const tablesData = await getTablesByFloor(selectedFloor.id, orgId)
        setTables(tablesData)
      }
      showToast('Order moved to new table.', 'success')
    } catch (e) {
      console.error(e)
      showToast('Failed to change table', 'error')
    } finally {
      setChangeLoading(false)
    }
  }

  const getStatusColors = (status: string) => {
    switch (status) {
      case 'billing':
        return {
          bg: 'bg-sky-50/80',
          border: 'border-sky-200',
          text: 'text-sky-700',
          badge: 'bg-sky-500/90'
        }
      case 'reserved':
        return {
          bg: 'bg-amber-50/80',
          border: 'border-amber-200',
          text: 'text-amber-700',
          badge: 'bg-amber-500/90'
        }
      case 'occupied':
        return {
          bg: 'bg-rose-50/80',
          border: 'border-rose-200',
          text: 'text-rose-700',
          badge: 'bg-rose-500/90'
        }
      case 'available':
        return {
          bg: 'bg-emerald-50/80',
          border: 'border-emerald-200',
          text: 'text-emerald-700',
          badge: 'bg-emerald-500/90'
        }
      default:
        return {
          bg: 'bg-slate-50',
          border: 'border-slate-200',
          text: 'text-slate-700',
          badge: 'bg-slate-500/90'
        }
    }
  }

  if (!authLoading && !user && hasOrg) {
    return (
      <div className="flex h-screen bg-white overflow-hidden">
        <Sidebar isOpen={sidebarOpen} onClose={() => setSidebarOpen(false)} />
        <div className="flex-1 flex flex-col items-center justify-center p-6 text-center">
          <p className="text-slate-600 mb-2">Session expired.</p>
          <p className="text-sm text-slate-500 mb-4">Please log in again to load your data.</p>
          <Link href="/login" className="text-emerald-600 hover:underline font-medium">Log in again</Link>
        </div>
      </div>
    )
  }

  if (!authLoading && !hasOrg) {
    // Stale-session dead-end: auto-retry once (session refresh often
    // resolves it), otherwise offer a clean re-login.
    if (typeof window !== 'undefined' && !sessionStorage.getItem('nexttable.orgRetry')) {
      sessionStorage.setItem('nexttable.orgRetry', '1')
      setTimeout(() => window.location.reload(), 600)
    }
    return (
      <div className="flex h-screen bg-white overflow-hidden">
        <Sidebar isOpen={sidebarOpen} onClose={() => setSidebarOpen(false)} />
        <div className="flex-1 flex flex-col items-center justify-center p-6 text-center">
          <div className="w-14 h-14 rounded-3xl bg-gradient-to-br from-amber-500 to-orange-600 shadow-[0_10px_28px_rgba(245,158,11,0.4)] flex items-center justify-center text-2xl mb-4">🏪</div>
          <p className="text-slate-800 font-black text-lg mb-1">Restaurant not loaded</p>
          <p className="text-sm text-slate-500 mb-5">Retrying… if this stays, log in again.</p>
          <div className="flex gap-3">
            <button type="button" onClick={() => { sessionStorage.removeItem('nexttable.orgRetry'); window.location.reload() }} className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-500 text-white font-bold shadow">Retry</button>
            <Link href="/login" className="px-5 py-2.5 rounded-xl bg-neutral-100 hover:bg-neutral-200 text-neutral-800 font-bold">Log in again</Link>
          </div>
        </div>
      </div>
    )
  }
  if (hasOrg && typeof window !== 'undefined') sessionStorage.removeItem('nexttable.orgRetry')

  return (
    <div className="flex h-screen bg-white overflow-hidden">
      <Sidebar isOpen={sidebarOpen} onClose={() => setSidebarOpen(false)} />

      <div className="flex-1 flex flex-col overflow-hidden bg-neutral-50">
        {/* Header - compact on mobile */}
        <header className="bg-white border-b border-slate-100 px-4 sm:px-5 md:px-6 lg:px-8 py-3 sm:py-4 flex items-center justify-between gap-4">
          <div className="flex items-center gap-2 min-w-0">
            <button
              onClick={() => setSidebarOpen(!sidebarOpen)}
              className="lg:hidden flex-shrink-0 p-2 rounded-lg hover:bg-slate-50 text-slate-600"
              aria-label="Open menu"
            >
              <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
              </svg>
            </button>
            <div className="min-w-0">
              <h1 className="text-base sm:text-lg md:text-xl font-display font-bold text-slate-800 truncate tracking-wide">{organization ? (organization.display_name || organization.name || restaurantName || 'Restaurant') : (restaurantName || 'Restaurant')}</h1>
              <p className="text-xs text-slate-400 hidden sm:block">{currentDate}</p>
            </div>
          </div>
          {canSeeSales && (
          <div className="text-right flex-shrink-0">
            <div className="text-xs sm:text-sm font-bold text-white whitespace-nowrap bg-neutral-950 rounded-full px-3 py-1">
              ৳{todayStats.totalRevenue.toFixed(0)} · {todayStats.totalOrders} orders
            </div>
          </div>
          )}
        </header>

        {/* Main Content - row by row, responsive: mobile → tablet → PC */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 md:p-6 lg:p-8 bg-neutral-50">
          <div className="w-full space-y-8 md:space-y-10">
            {/* Row 1: Today stats */}
            {canSeeSales && (
            <section>
              <h2 className="text-xs font-semibold text-slate-600 uppercase tracking-widest mb-3 sm:mb-4">Today</h2>
              <div className="grid grid-cols-2 sm:grid-cols-2 md:grid-cols-4 gap-3 sm:gap-4">
                <Link href="/reports" className="block bg-gradient-to-br from-emerald-600 to-teal-500 text-white rounded-3xl p-4 sm:p-5 shadow-[0_14px_32px_rgba(15,23,42,0.25)] hover:-translate-y-0.5 hover:shadow-[0_18px_36px_rgba(5,150,105,0.35)] active:scale-[0.98] transition-all cursor-pointer">
                  <div className="flex items-center justify-between text-xs text-white/85 font-black uppercase tracking-wide">Daily Sale <span aria-hidden>→</span></div>
                  <div className="text-lg sm:text-xl md:text-2xl font-black text-white font-brand mt-0.5">৳{todayStats.totalRevenue.toLocaleString()}</div>
                </Link>
                <Link href="/orders" className="block bg-gradient-to-br from-amber-500 to-orange-500 text-white rounded-3xl p-4 sm:p-5 shadow-[0_14px_32px_rgba(15,23,42,0.25)] hover:-translate-y-0.5 hover:shadow-[0_18px_36px_rgba(245,158,11,0.35)] active:scale-[0.98] transition-all cursor-pointer">
                  <div className="flex items-center justify-between text-xs text-white/85 font-black uppercase tracking-wide">Orders <span aria-hidden>→</span></div>
                  <div className="text-lg sm:text-xl md:text-2xl font-black text-white font-brand mt-0.5">{todayStats.totalOrders}</div>
                </Link>
                <Link href="/reports" className="block bg-gradient-to-br from-sky-500 to-blue-600 text-white rounded-3xl p-4 sm:p-5 shadow-[0_14px_32px_rgba(15,23,42,0.25)] hover:-translate-y-0.5 hover:shadow-[0_18px_36px_rgba(14,165,233,0.35)] active:scale-[0.98] transition-all cursor-pointer">
                  <div className="flex items-center justify-between text-xs text-white/85 font-black uppercase tracking-wide">Weekly <span aria-hidden>→</span></div>
                  <div className="text-lg sm:text-xl md:text-2xl font-black text-white font-brand mt-0.5">৳{weeklyRevenue.toLocaleString()}</div>
                </Link>
                <Link href="/reports" className="block bg-gradient-to-br from-sky-500 to-blue-600 text-white rounded-3xl p-4 sm:p-5 shadow-[0_14px_32px_rgba(15,23,42,0.25)] hover:-translate-y-0.5 hover:shadow-[0_18px_36px_rgba(14,165,233,0.35)] active:scale-[0.98] transition-all cursor-pointer">
                  <div className="flex items-center justify-between text-xs text-white/85 font-black uppercase tracking-wide">Avg Order <span aria-hidden>→</span></div>
                  <div className="text-lg sm:text-xl md:text-2xl font-black text-white font-brand mt-0.5">৳{todayStats.totalOrders > 0 ? (todayStats.totalRevenue / todayStats.totalOrders).toFixed(0) : '0'}</div>
                </Link>
              </div>
            </section>
            )}

            {/* Row 2: Order type */}
            {canPOS && (
            <section>
          <h3 className="text-xs font-semibold text-slate-600 uppercase tracking-widest mb-3 sm:mb-4">Order type</h3>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            <Link href="/pos?type=dine-in" className="group flex items-center gap-2.5 sm:gap-3 px-3 sm:px-4 py-3 sm:py-3.5 min-w-0 rounded-2xl bg-white border border-neutral-200/80 shadow-[0_2px_10px_rgba(15,23,42,0.05)] hover:shadow-[0_8px_24px_rgba(15,23,42,0.12)] hover:-translate-y-0.5 active:scale-[0.98] text-neutral-800 text-sm font-bold whitespace-nowrap transition-all cursor-pointer">
              <span className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-gradient-to-br from-emerald-500 to-teal-500 shadow-[0_6px_16px_rgba(16,185,129,0.4)] flex items-center justify-center flex-shrink-0 group-hover:scale-110 transition-transform"><svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h18M3 14h18m-9-4v8m-7 0h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" /></svg></span>
              <span>Dine-in</span>
              <span className="ml-auto text-[11px] font-black text-emerald-700 bg-emerald-50 border border-emerald-100 rounded-full px-2 py-0.5 whitespace-nowrap">{availableTablesCount} free</span>
            </Link>
            <Link href="/pos?type=takeaway" className="group flex items-center gap-2.5 sm:gap-3 px-3 sm:px-4 py-3 sm:py-3.5 min-w-0 rounded-2xl bg-white border border-neutral-200/80 shadow-[0_2px_10px_rgba(15,23,42,0.05)] hover:shadow-[0_8px_24px_rgba(15,23,42,0.12)] hover:-translate-y-0.5 active:scale-[0.98] text-neutral-800 text-sm font-bold whitespace-nowrap transition-all cursor-pointer">
              <span className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-gradient-to-br from-amber-500 to-orange-500 shadow-[0_6px_16px_rgba(245,158,11,0.4)] flex items-center justify-center flex-shrink-0 group-hover:scale-110 transition-transform"><svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4" /></svg></span>
              Takeaway
            </Link>
            <Link href="/pos?type=online" className="group flex items-center gap-2.5 sm:gap-3 px-3 sm:px-4 py-3 sm:py-3.5 min-w-0 rounded-2xl bg-white border border-neutral-200/80 shadow-[0_2px_10px_rgba(15,23,42,0.05)] hover:shadow-[0_8px_24px_rgba(15,23,42,0.12)] hover:-translate-y-0.5 active:scale-[0.98] text-neutral-800 text-sm font-bold whitespace-nowrap transition-all cursor-pointer">
              <span className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-gradient-to-br from-sky-500 to-blue-600 shadow-[0_6px_16px_rgba(14,165,233,0.4)] flex items-center justify-center flex-shrink-0 group-hover:scale-110 transition-transform"><svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 18h.01M8 21h8a2 2 0 002-2V5a2 2 0 00-2-2H8a2 2 0 00-2 2v14a2 2 0 002 2z" /></svg></span>
              Online
            </Link>
            <Link href="/pos?type=event" className="group flex items-center gap-2.5 sm:gap-3 px-3 sm:px-4 py-3 sm:py-3.5 min-w-0 rounded-2xl bg-white border border-neutral-200/80 shadow-[0_2px_10px_rgba(15,23,42,0.05)] hover:shadow-[0_8px_24px_rgba(15,23,42,0.12)] hover:-translate-y-0.5 active:scale-[0.98] text-neutral-800 text-sm font-bold whitespace-nowrap transition-all cursor-pointer">
              <span className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-gradient-to-br from-orange-500 to-rose-500 shadow-[0_6px_16px_rgba(249,115,22,0.4)] flex items-center justify-center flex-shrink-0 group-hover:scale-110 transition-transform"><svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 3v4M3 5h4M6 17v4m-2-2h4m5-16l2.286 6.857L21 12l-5.714 2.143L13 21l-2.286-6.857L5 12l5.714-2.143L13 3z" /></svg></span>
              Event
            </Link>
            <Link href="/reservations" className="group flex items-center gap-2.5 sm:gap-3 px-3 sm:px-4 py-3 sm:py-3.5 min-w-0 rounded-2xl bg-white border border-neutral-200/80 shadow-[0_2px_10px_rgba(15,23,42,0.05)] hover:shadow-[0_8px_24px_rgba(15,23,42,0.12)] hover:-translate-y-0.5 active:scale-[0.98] text-neutral-800 text-sm font-bold whitespace-nowrap transition-all cursor-pointer">
              <span className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-gradient-to-br from-sky-500 to-blue-600 shadow-[0_6px_16px_rgba(14,165,233,0.4)] flex items-center justify-center flex-shrink-0 group-hover:scale-110 transition-transform"><svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg></span>
              Reservation
            </Link>
          </div>
            </section>
            )}

            {/* Row 3: Quick Actions (same style as Order type) */}
            <section>
              <h3 className="text-xs font-semibold text-slate-600 uppercase tracking-widest mb-3 sm:mb-4">Quick Actions</h3>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
                {canBilling && (
                <Link href="/billing" className="group flex items-center gap-2.5 sm:gap-3 px-3 sm:px-4 py-3 sm:py-3.5 min-w-0 rounded-2xl bg-white border border-neutral-200/80 shadow-[0_2px_10px_rgba(15,23,42,0.05)] hover:shadow-[0_8px_24px_rgba(15,23,42,0.12)] hover:-translate-y-0.5 active:scale-[0.98] text-neutral-800 text-sm font-bold whitespace-nowrap transition-all cursor-pointer">
                  <span className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-gradient-to-br from-emerald-600 to-green-500 shadow-[0_6px_16px_rgba(5,150,105,0.4)] flex items-center justify-center flex-shrink-0 group-hover:scale-110 transition-transform"><svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 9V7a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2m2 4h10a2 2 0 002-2v-6a2 2 0 00-2-2H9a2 2 0 00-2 2v6a2 2 0 002 2zm7-5a2 2 0 11-4 0 2 2 0 014 0z" /></svg></span>
                  <span>Billing Hub</span>
                </Link>
                )}
                <Link href="/orders" className="group flex items-center gap-2.5 sm:gap-3 px-3 sm:px-4 py-3 sm:py-3.5 min-w-0 rounded-2xl bg-white border border-neutral-200/80 shadow-[0_2px_10px_rgba(15,23,42,0.05)] hover:shadow-[0_8px_24px_rgba(15,23,42,0.12)] hover:-translate-y-0.5 active:scale-[0.98] text-neutral-800 text-sm font-bold whitespace-nowrap transition-all cursor-pointer">
                  <span className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-gradient-to-br from-blue-500 to-blue-600 shadow-[0_6px_16px_rgba(59,130,246,0.4)] flex items-center justify-center flex-shrink-0 group-hover:scale-110 transition-transform"><svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" /></svg></span>
                  <span>Sales History</span>
                </Link>
                <Link href="/kitchen" className="group flex items-center gap-2.5 sm:gap-3 px-3 sm:px-4 py-3 sm:py-3.5 min-w-0 rounded-2xl bg-white border border-neutral-200/80 shadow-[0_2px_10px_rgba(15,23,42,0.05)] hover:shadow-[0_8px_24px_rgba(15,23,42,0.12)] hover:-translate-y-0.5 active:scale-[0.98] text-neutral-800 text-sm font-bold whitespace-nowrap transition-all cursor-pointer">
                  <span className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-gradient-to-br from-rose-500 to-rose-600 shadow-[0_6px_16px_rgba(244,63,94,0.35)] flex items-center justify-center flex-shrink-0 group-hover:scale-110 transition-transform"><svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" /></svg></span>
                  <span>KOT Screen</span>
                </Link>
                {canPOS && (
                <button type="button" onClick={openMergeTokenModal} className="group flex items-center gap-2.5 sm:gap-3 px-3 sm:px-4 py-3 sm:py-3.5 min-w-0 rounded-2xl bg-white border border-neutral-200/80 shadow-[0_2px_10px_rgba(15,23,42,0.05)] hover:shadow-[0_8px_24px_rgba(15,23,42,0.12)] hover:-translate-y-0.5 active:scale-[0.98] text-neutral-800 text-sm font-bold whitespace-nowrap transition-all cursor-pointer">
                  <span className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-gradient-to-br from-teal-500 to-sky-600 shadow-[0_6px_16px_rgba(20,184,166,0.4)] flex items-center justify-center flex-shrink-0 group-hover:scale-110 transition-transform"><svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4" /></svg></span>
                  <span>Merge Token</span>
                </button>
                )}
                {canPOS && (
                <button type="button" onClick={openMergeModal} className="group flex items-center gap-2.5 sm:gap-3 px-3 sm:px-4 py-3 sm:py-3.5 min-w-0 rounded-2xl bg-white border border-neutral-200/80 shadow-[0_2px_10px_rgba(15,23,42,0.05)] hover:shadow-[0_8px_24px_rgba(15,23,42,0.12)] hover:-translate-y-0.5 active:scale-[0.98] text-neutral-800 text-sm font-bold whitespace-nowrap transition-all cursor-pointer">
                  <span className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-gradient-to-br from-sky-500 to-sky-600 shadow-[0_6px_16px_rgba(14,165,233,0.4)] flex items-center justify-center flex-shrink-0 group-hover:scale-110 transition-transform"><svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4" /></svg></span>
                  <span>Merge Table</span>
                </button>
                )}
                {canPOS && (
                <button type="button" onClick={openChangeModal} className="group flex items-center gap-2.5 sm:gap-3 px-3 sm:px-4 py-3 sm:py-3.5 min-w-0 rounded-2xl bg-white border border-neutral-200/80 shadow-[0_2px_10px_rgba(15,23,42,0.05)] hover:shadow-[0_8px_24px_rgba(15,23,42,0.12)] hover:-translate-y-0.5 active:scale-[0.98] text-neutral-800 text-sm font-bold whitespace-nowrap transition-all cursor-pointer">
                  <span className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-gradient-to-br from-blue-500 to-sky-600 shadow-[0_6px_16px_rgba(59,130,246,0.4)] flex items-center justify-center flex-shrink-0 group-hover:scale-110 transition-transform"><svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 16V4m0 0L3 8m4-4l4 4m6 4v12m0 0l4-4m-4 4l-4-4" /></svg></span>
                  <span>Change Table</span>
                </button>
                )}
                {canManage && (
                <Link href="/stock" className="group flex items-center gap-2.5 sm:gap-3 px-3 sm:px-4 py-3 sm:py-3.5 min-w-0 rounded-2xl bg-white border border-neutral-200/80 shadow-[0_2px_10px_rgba(15,23,42,0.05)] hover:shadow-[0_8px_24px_rgba(15,23,42,0.12)] hover:-translate-y-0.5 active:scale-[0.98] text-neutral-800 text-sm font-bold whitespace-nowrap transition-all cursor-pointer">
                  <span className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-gradient-to-br from-amber-600 to-yellow-500 shadow-[0_6px_16px_rgba(217,119,6,0.4)] flex items-center justify-center flex-shrink-0 group-hover:scale-110 transition-transform"><svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4" /></svg></span>
                  <span>Stock</span>
                </Link>
                )}
                {canManage && (
                <Link href="/menu" className="group flex items-center gap-2.5 sm:gap-3 px-3 sm:px-4 py-3 sm:py-3.5 min-w-0 rounded-2xl bg-white border border-neutral-200/80 shadow-[0_2px_10px_rgba(15,23,42,0.05)] hover:shadow-[0_8px_24px_rgba(15,23,42,0.12)] hover:-translate-y-0.5 active:scale-[0.98] text-neutral-800 text-sm font-bold whitespace-nowrap transition-all cursor-pointer">
                  <span className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-gradient-to-br from-amber-500 to-orange-600 shadow-[0_6px_16px_rgba(245,158,11,0.4)] flex items-center justify-center flex-shrink-0 group-hover:scale-110 transition-transform"><svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253" /></svg></span>
                  <span>Menu</span>
                </Link>
                )}
              </div>
            </section>

            {/* Row 4: Tables */}
            <section>
              <h2 className="text-xs font-semibold text-slate-600 uppercase tracking-widest mb-3 sm:mb-4">Tables</h2>
              <div className="flex gap-2 mb-4 overflow-x-auto pb-1 -mx-1 px-1 sm:mx-0 sm:px-0">
                {floors.map((floor) => (
                  <button
                    key={floor.id}
                    onClick={() => setSelectedFloor(floor)}
                    className={`flex-shrink-0 px-4 py-2.5 rounded-xl text-sm font-semibold whitespace-nowrap transition-all ${
                      selectedFloor?.id === floor.id ? 'bg-slate-200 text-slate-800 shadow-sm' : 'bg-white text-slate-500 hover:bg-slate-50 border border-slate-200'
                    }`}
                  >
                    {floor.name}
                  </button>
                ))}
              </div>
              {loading ? (
                <div className="flex items-center justify-center h-48 sm:h-56 rounded-xl bg-white border border-slate-100">
                  <LoadingSpinner size="lg" />
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-4 xl:grid-cols-5 gap-3 lg:gap-4">
                  {tables.map((table) => {
                    const foodStatus = tableFoodStatus[table.id]
                    // Active order on the table means occupied, even if
                    // the stored status lagged behind (kitchen orders).
                    const effectiveStatus = foodStatus && table.status === 'available' ? 'occupied' : table.status
                    const pendingBill = tablePendingBills[table.id] ?? 0
                    return (
                      <div
                        key={table.id}
                        onClick={() => handleTableClick(table)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleTableClick(table); } }}
                        className="group bg-white rounded-3xl overflow-hidden border border-neutral-200/80 shadow-[0_2px_12px_rgba(15,23,42,0.06)] hover:shadow-[0_14px_32px_rgba(15,23,42,0.14)] hover:-translate-y-1 active:scale-[0.98] transition-all cursor-pointer"
                      >
                        <div className={`relative px-4 pt-4 pb-3 text-white bg-gradient-to-br ${
                          effectiveStatus === 'available' ? 'from-emerald-500 to-teal-600' :
                          effectiveStatus === 'occupied' ? 'from-rose-900 to-rose-800' :
                          effectiveStatus === 'reserved' ? 'from-amber-500 to-orange-500' :
                          effectiveStatus === 'billing' ? 'from-sky-500 to-blue-600' :
                          'from-slate-500 to-neutral-600'
                        }`}>
                          <div className="absolute -right-4 -top-6 w-20 h-20 rounded-full bg-white/15" />
                          <div className="absolute -right-1 top-8 w-10 h-10 rounded-full bg-white/10" />
                          <div className="relative flex items-start justify-between gap-2">
                            <div>
                              <div className="text-[10px] font-black uppercase tracking-[0.2em] text-white/80">Table</div>
                              <div className="text-4xl sm:text-5xl font-black font-brand leading-none mt-1">{table.table_number}</div>
                            </div>
                            <span className="inline-flex items-center gap-1.5 bg-white/20 backdrop-blur px-2 py-1 rounded-full text-[10px] flex-shrink-0 font-black uppercase tracking-wide whitespace-nowrap">
                              <span className={`w-2 h-2 rounded-full bg-white ${effectiveStatus === 'occupied' ? 'animate-pulse' : ''}`} />
                              {effectiveStatus}
                            </span>
                          </div>
                        </div>
                        <div className="px-4 py-3.5">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="inline-flex items-center gap-1.5 bg-neutral-100 text-neutral-700 px-2.5 py-1 rounded-full text-xs font-bold">
                              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 20h5v-2a4 4 0 00-3-3.87M9 20H4v-2a4 4 0 015-3.87m6-1.13a4 4 0 10-4-4m4 4a4 4 0 01-4-4m4 4v.01" /></svg>
                              {table.seats} seats
                            </span>
                            {table.floor && (
                              <span className="inline-flex items-center gap-1 bg-neutral-100 text-neutral-600 px-2.5 py-1 rounded-full text-xs font-semibold truncate max-w-full">
                                <svg className="w-3.5 h-3.5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17.657 16.657L13.414 20.9a2 2 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 11a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
                                {table.floor.name}
                              </span>
                            )}
                            {foodStatus && (
                              <span className={`px-2.5 py-1 rounded-full text-[11px] font-black uppercase tracking-wide ${foodStatus === 'kot' ? 'bg-amber-100 text-amber-800 border border-amber-200' : 'bg-emerald-100 text-emerald-800 border border-emerald-200'}`}>
                                {foodStatus === 'kot' ? '🍳 KOT' : '🍽 At Table'}
                              </span>
                            )}
                          </div>
                          {pendingBill > 0 ? (
                            <div className="mt-3 flex items-center justify-between bg-gradient-to-r from-emerald-50 to-teal-50 border border-emerald-100 rounded-2xl px-3.5 py-2.5">
                              <span className="text-[11px] font-black uppercase tracking-wide text-emerald-600">Pending bill</span>
                              <span className="text-lg font-black font-brand text-emerald-700">৳{pendingBill.toLocaleString()}</span>
                            </div>
                          ) : (
                            <div className="mt-3 text-xs font-semibold text-neutral-400 whitespace-nowrap overflow-hidden text-ellipsis">
                              {effectiveStatus === 'available' ? 'Tap to start an order →' : effectiveStatus === 'occupied' ? 'Tap to view order →' : effectiveStatus === 'billing' ? 'Tap to take payment →' : 'Tap to open →'}
                            </div>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </section>

            {/* Row 5: Top selling (if any) */}
          {canSeeSales && todayStats.popularItems.length > 0 && (
            <div className="mb-8">
              <h2 className="text-xs font-semibold text-slate-600 uppercase tracking-widest mb-3">Top selling today</h2>
              <div className="bg-white rounded-xl border border-slate-100 overflow-hidden shadow-sm">
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[500px]">
                    <thead className="bg-slate-50/50">
                      <tr>
                        <th className="px-3 lg:px-4 py-2.5 text-left text-xs font-medium text-slate-500">#</th>
                        <th className="px-3 lg:px-4 py-2.5 text-left text-xs font-medium text-slate-500">Item</th>
                        <th className="px-3 lg:px-4 py-2.5 text-right text-xs font-medium text-slate-500">Qty</th>
                        <th className="px-3 lg:px-4 py-2.5 text-right text-xs font-medium text-slate-500">Revenue</th>
                      </tr>
                    </thead>
                    <tbody>
                      {todayStats.popularItems.slice(0, 5).map((item, index) => (
                        <tr key={index} className="border-t border-slate-100">
                          <td className="px-3 lg:px-4 py-2.5 text-slate-400 text-sm">{index + 1}</td>
                          <td className="px-3 lg:px-4 py-2.5">
                            <div className="font-medium text-slate-800 text-sm">{item.name}</div>
                            {item.name_bangla && (
                              <div className="text-xs text-slate-400">{item.name_bangla}</div>
                            )}
                          </td>
                          <td className="px-3 lg:px-4 py-2.5 text-right font-medium text-slate-700 text-sm">×{item.quantity}</td>
                          <td className="px-3 lg:px-4 py-2.5 text-right font-medium text-slate-700 text-sm">৳{item.revenue.toFixed(0)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
          </div>
        </div>

        {/* Table Modal */}
        <TableModal
          table={selectedTable}
          isOpen={isModalOpen}
          onClose={() => setIsModalOpen(false)}
          onStatusChange={handleStatusChange}
        />

        {showMergeTokenModal && (
          <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={() => setShowMergeTokenModal(false)}>
            <div className="bg-white rounded-2xl shadow-xl max-w-md w-full max-h-[90vh] overflow-hidden flex flex-col" onClick={e => e.stopPropagation()}>
              <div className="p-4 border-b border-slate-200 flex items-center justify-between">
                <h2 className="text-lg font-bold text-slate-900">🧾 Merge Token</h2>
                <button type="button" onClick={() => setShowMergeTokenModal(false)} className="p-2 rounded-lg hover:bg-slate-100 text-slate-600">✕</button>
              </div>
              <div className="p-4 overflow-y-auto space-y-4">
                <p className="text-sm text-slate-600">Select 2+ active bills to combine into one. Items move to the main bill.</p>
                {tokenOrders.length === 0 ? <p className="text-sm text-slate-500">No active bills.</p> : (
                  <div className="space-y-2 max-h-56 overflow-y-auto">
                    {tokenOrders.map(o => (
                      <label key={o.id} className="flex items-center gap-2 cursor-pointer">
                        <input type="checkbox" checked={tokenSelectedIds.has(o.id)} onChange={() => setTokenSelectedIds(prev => { const n = new Set(prev); if (n.has(o.id)) n.delete(o.id); else n.add(o.id); return n })} className="rounded border-slate-300 text-emerald-500 focus:ring-emerald-500" />
                        <span className="font-medium text-slate-800">{o.order_number || (o.token_number ? `#${o.token_number}` : `#${o.id.slice(0, 8)}`)}{o.customer_name ? ` · ${o.customer_name}` : ''}</span>
                        <span className="text-xs text-slate-500">({o.status} · ৳{o.total})</span>
                      </label>
                    ))}
                  </div>
                )}
                {tokenSelectedIds.size >= 2 && (
                  <div>
                    <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-2">Main bill (keep this one)</label>
                    <select value={tokenPrimaryId} onChange={e => setTokenPrimaryId(e.target.value)} className="w-full px-4 py-3 rounded-xl border-2 border-slate-200 focus:border-emerald-500 focus:outline-none text-slate-900">
                      <option value="">Select main bill</option>
                      {Array.from(tokenSelectedIds).map(id => { const o = tokenOrders.find(x => x.id === id); return o ? <option key={o.id} value={o.id}>{o.order_number || `#${o.id.slice(0, 8)}`} · ৳{o.total}</option> : null })}
                    </select>
                  </div>
                )}
              </div>
              <div className="p-4 border-t border-slate-200 flex gap-3">
                <button type="button" onClick={() => setShowMergeTokenModal(false)} className="flex-1 py-3 rounded-xl bg-slate-100 text-slate-700 font-bold hover:bg-slate-200">Cancel</button>
                <button type="button" onClick={handleMergeTokens} disabled={tokenLoading || tokenSelectedIds.size < 2 || !tokenPrimaryId} className="flex-1 py-3 rounded-xl bg-emerald-500 text-white font-bold hover:bg-emerald-600 disabled:opacity-50 disabled:cursor-not-allowed">{tokenLoading ? 'Merging...' : 'Merge Bills'}</button>
              </div>
            </div>
          </div>
        )}

        {/* Merge Table Modal */}
        {showMergeModal && (
          <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={() => setShowMergeModal(false)}>
            <div className="bg-white rounded-2xl shadow-xl max-w-md w-full max-h-[90vh] overflow-hidden flex flex-col" onClick={e => e.stopPropagation()}>
              <div className="p-4 border-b border-slate-200 flex items-center justify-between">
                <h2 className="text-lg font-bold text-slate-900">🔀 Merge Table</h2>
                <button type="button" onClick={() => setShowMergeModal(false)} className="p-2 rounded-lg hover:bg-slate-100 text-slate-600">
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
                </button>
              </div>
              <div className="p-4 overflow-y-auto space-y-4">
                <p className="text-sm text-slate-600">Select 2+ tables, then choose the primary table (orders will move there).</p>
                <div>
                  <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-2">Tables</label>
                  <div className="space-y-2 max-h-48 overflow-y-auto">
                    {allTables.map(t => (
                      <label key={t.id} className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={mergeSelectedIds.has(t.id)}
                          onChange={() => toggleMergeTable(t.id)}
                          className="rounded border-slate-300 text-emerald-500 focus:ring-emerald-500"
                        />
                        <span className="font-medium text-slate-800">Table {t.table_number}{t.floor?.name ? ` · ${t.floor.name}` : ''}</span>
                        <span className="text-xs text-slate-500">({t.seats} seats · {t.status})</span>
                      </label>
                    ))}
                  </div>
                </div>
                {mergeSelectedIds.size >= 2 && (
                  <div>
                    <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-2">Primary table (keep this one)</label>
                    <select
                      value={mergePrimaryId}
                      onChange={e => setMergePrimaryId(e.target.value)}
                      className="w-full px-4 py-3 rounded-xl border-2 border-slate-200 focus:border-emerald-500 focus:outline-none text-slate-900"
                    >
                      <option value="">Select primary table</option>
                      {Array.from(mergeSelectedIds).map(id => {
                        const t = allTables.find(x => x.id === id)
                        return t ? <option key={t.id} value={t.id}>Table {t.table_number}{t.floor?.name ? ` · ${t.floor.name}` : ''}</option> : null
                      })}
                    </select>
                  </div>
                )}
              </div>
              <div className="p-4 border-t border-slate-200 flex gap-3">
                <button type="button" onClick={() => setShowMergeModal(false)} className="flex-1 py-3 rounded-xl bg-slate-100 text-slate-700 font-bold hover:bg-slate-200">
                  Cancel
                </button>
                <button type="button" onClick={handleMergeTables} disabled={mergeLoading || mergeSelectedIds.size < 2 || !mergePrimaryId} className="flex-1 py-3 rounded-xl bg-emerald-500 text-white font-bold hover:bg-emerald-600 disabled:opacity-50 disabled:cursor-not-allowed">
                  {mergeLoading ? 'Merging...' : 'Merge'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Change Table Modal */}
        {showChangeModal && (
          <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={() => setShowChangeModal(false)}>
            <div className="bg-white rounded-2xl shadow-xl max-w-md w-full overflow-hidden flex flex-col" onClick={e => e.stopPropagation()}>
              <div className="p-4 border-b border-slate-200 flex items-center justify-between">
                <h2 className="text-lg font-bold text-slate-900">↔️ Change Table</h2>
                <button type="button" onClick={() => setShowChangeModal(false)} className="p-2 rounded-lg hover:bg-slate-100 text-slate-600">
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
                </button>
              </div>
              <div className="p-4 space-y-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-2">Order</label>
                  <select
                    value={changeOrderId}
                    onChange={e => setChangeOrderId(e.target.value)}
                    className="w-full px-4 py-3 rounded-xl border-2 border-slate-200 focus:border-emerald-500 focus:outline-none text-slate-900"
                  >
                    <option value="">Select order</option>
                    {activeDineInOrders.map(o => {
                      const tbl = allTables.find(t => t.id === o.table_id) || { table_number: '?' }
                      return (
                        <option key={o.id} value={o.id}>
                          {o.order_number} (Table {tbl.table_number})
                        </option>
                      )
                    })}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-2">New table</label>
                  <select
                    value={changeNewTableId}
                    onChange={e => setChangeNewTableId(e.target.value)}
                    className="w-full px-4 py-3 rounded-xl border-2 border-slate-200 focus:border-emerald-500 focus:outline-none text-slate-900"
                  >
                    <option value="">Select new table</option>
                    {availableTables.map(t => (
                      <option key={t.id} value={t.id}>Table {t.table_number} ({t.seats} seats)</option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="p-4 border-t border-slate-200 flex gap-3">
                <button type="button" onClick={() => setShowChangeModal(false)} className="flex-1 py-3 rounded-xl bg-slate-100 text-slate-700 font-bold hover:bg-slate-200">
                  Cancel
                </button>
                <button type="button" onClick={handleChangeTable} disabled={changeLoading || !changeOrderId || !changeNewTableId} className="flex-1 py-3 rounded-xl bg-emerald-500 text-white font-bold hover:bg-emerald-600 disabled:opacity-50 disabled:cursor-not-allowed">
                  {changeLoading ? 'Changing...' : 'Change'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
