'use client'

import { useState, useEffect } from 'react'
import { ensureSession, supabase } from '@/lib/supabase-client'
import BackButton from '@/components/BackButton'
import { useToast } from '@/hooks/useToast'
import Toast from '@/components/Toast'
import { useAuth } from '@/contexts/AuthContext'
import {
  fetchPurchasesWithSuppliers,
  fetchActiveSuppliers,
  fetchMenuItemsForPurchases,
  createPurchase,
  insertPurchaseItems,
  getOrCreateRawMaterialMenuItemId
} from '@/app/lib/db/purchases'
import {
  insertBazaarStockMovement,
  insertStockMovements,
} from '@/app/lib/db/stock'

interface Supplier {
  id: string
  name: string
}

interface MenuItem {
  id: string
  name: string
  cost: number
}

interface PurchaseItem {
  menu_item_id: string
  menu_item_name: string
  quantity: number
  unit_cost: number
  total_cost: number
}

interface Purchase {
  id: string
  purchase_number: string
  supplier_id: string
  supplier: { name: string }
  purchase_date: string
  total_amount: number
  paid_amount: number
  payment_status: string
  notes: string | null
  created_at: string
}

export default function PurchasesPage() {
  const { organization } = useAuth()
  const orgId = organization?.id ?? (typeof window !== 'undefined' ? localStorage.getItem('current_organization_id') : null)
  const [purchases, setPurchases] = useState<Purchase[]>([])
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [menuItems, setMenuItems] = useState<MenuItem[]>([])
  const [loading, setLoading] = useState(true)
  const [showForm, setShowForm] = useState(false)

  const [formData, setFormData] = useState({
    supplier_id: '',
    purchase_date: new Date().toISOString().split('T')[0],
    paid_amount: 0,
    notes: ''
  })

  const [purchaseItems, setPurchaseItems] = useState<PurchaseItem[]>([])
  const [selectedItem, setSelectedItem] = useState('')
  const [itemQuantity, setItemQuantity] = useState('')
  const [itemCost, setItemCost] = useState('')

  // Bazaar / Raw material entry (amount only, no menu items)
  const [entryMode, setEntryMode] = useState<'items' | 'bazaar'>('items')
  const [bazaarAmount, setBazaarAmount] = useState('')
  const [bazaarDate, setBazaarDate] = useState(new Date().toISOString().split('T')[0])
  const [bazaarNotes, setBazaarNotes] = useState('')

  const { toast, showToast, hideToast } = useToast()

  useEffect(() => {
    if (orgId) fetchData()
    else setLoading(false)
  }, [orgId])

  const fetchData = async () => {
    await ensureSession()
    if (!orgId) return
    try {
      setLoading(true)

      const { data: purchasesData, error: purchasesError } = await fetchPurchasesWithSuppliers(orgId)

      if (purchasesError) throw purchasesError
      setPurchases(purchasesData || [])

      const { data: suppliersData } = await fetchActiveSuppliers(orgId)

      setSuppliers(suppliersData || [])

      const { data: itemsData } = await fetchMenuItemsForPurchases(orgId)

      setMenuItems((itemsData || []).filter((i: MenuItem) => i.name !== 'বাজার / Raw material'))
    } catch (error) {
      console.error('Error:', error)
      showToast('Failed to load data', 'error')
    } finally {
      setLoading(false)
    }
  }

  const handleAddItem = () => {
    if (!selectedItem || !itemQuantity || !itemCost) {
      showToast('Please fill all item fields', 'error')
      return
    }

    const item = menuItems.find(i => i.id === selectedItem)
    if (!item) return

    const quantity = parseFloat(itemQuantity)
    const cost = parseFloat(itemCost)
    const total = quantity * cost

    const newItem: PurchaseItem = {
      menu_item_id: item.id,
      menu_item_name: item.name,
      quantity,
      unit_cost: cost,
      total_cost: total
    }

    setPurchaseItems([...purchaseItems, newItem])
    setSelectedItem('')
    setItemQuantity('')
    setItemCost('')
    showToast('Item added to purchase', 'success')
  }

  const handleRemoveItem = (index: number) => {
    setPurchaseItems(purchaseItems.filter((_, i) => i !== index))
  }

  const calculateTotal = () => {
    return purchaseItems.reduce((sum, item) => sum + item.total_cost, 0)
  }

  const handleSubmitBazaar = async (e: React.FormEvent) => {
    e.preventDefault()
    const amount = parseFloat(bazaarAmount)
    if (!amount || amount <= 0) {
      showToast('Please enter a valid amount (৳)', 'error')
      return
    }
    if (!orgId) {
      showToast('Organization not loaded. Please refresh.', 'error')
      return
    }
    try {
      const rawMaterialId = await getOrCreateRawMaterialMenuItemId(orgId)
      if (!rawMaterialId) {
        showToast('Could not create raw material item. Try again.', 'error')
        return
      }
      const payload = {
        menu_item_id: rawMaterialId,
        movement_type: 'purchase' as const,
        quantity: 0,
        unit_cost: 0,
        total_value: amount,
        notes: bazaarNotes.trim() ? `Bazaar: ${bazaarNotes.trim()}` : 'Bazaar / Raw material',
        organization_id: orgId,
      }
      // Also create a purchases record for bazaar
const { error: purchaseError } = await supabase
.from('purchases')
.insert({
  organization_id: orgId,
  supplier_id: null,
  total_amount: amount,
  paid_amount: amount,
  payment_status: 'paid',
  purchase_date: bazaarDate || new Date().toISOString().split('T')[0],
  notes: bazaarNotes.trim() ? `Bazaar: ${bazaarNotes.trim()}` : 'বাজার / Raw material',
  purchase_number: 'BZ-' + new Date().toISOString().split('T')[0].replace(/-/g, ''),
})
if (purchaseError) throw purchaseError
      const movementDate = bazaarDate ? `${bazaarDate}T00:00:00` : undefined
      const { error } = await insertBazaarStockMovement(payload, movementDate)
      if (error) throw error
      showToast('✅ Bazaar entry added! Stock value increased by ৳' + amount.toFixed(2), 'success')
      setShowForm(false)
      setEntryMode('items')
      setBazaarAmount('')
      setBazaarDate(new Date().toISOString().split('T')[0])
      setBazaarNotes('')
      fetchData()
    } catch (err) {
      const msg = (err && typeof err === 'object' && (err as { message?: string }).message) ||
        (err instanceof Error ? err.message : String(err))
      console.error('Bazaar entry error:', msg, err)
      const short = String(msg).slice(0, 100)
      showToast(short ? `Failed: ${short}` : 'Failed to add bazaar entry. Please try again.', 'error')
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()

    if (entryMode === 'bazaar') {
      handleSubmitBazaar(e)
      return
    }

    if (!formData.supplier_id) {
      showToast('Please select a supplier', 'error')
      return
    }

    if (purchaseItems.length === 0) {
      showToast('Please add at least one item', 'error')
      return
    }

    try {
      const totalAmount = calculateTotal()

      // Create purchase
      const { data: purchase, error: purchaseError } = await createPurchase({
        supplier_id: formData.supplier_id,
        purchase_date: formData.purchase_date,
        total_amount: totalAmount,
        paid_amount: formData.paid_amount,
        payment_status: formData.paid_amount >= totalAmount ? 'paid' :
          formData.paid_amount > 0 ? 'partial' : 'pending',
        notes: formData.notes,
        ...(orgId && { organization_id: orgId }),
      })

      if (purchaseError) throw purchaseError

      // Create purchase items
      const items = purchaseItems.map(item => ({
        purchase_id: purchase.id,
        menu_item_id: item.menu_item_id,
        quantity: item.quantity,
        unit_cost: item.unit_cost,
        total_cost: item.total_cost,
        ...(orgId && { organization_id: orgId }),
      }))

      const { error: itemsError } = await insertPurchaseItems(items)

      if (itemsError) throw itemsError

      // Create stock movements (IN)
      const movements = purchaseItems.map(item => ({
        menu_item_id: item.menu_item_id,
        movement_type: 'purchase',
        quantity: item.quantity,
        unit_cost: item.unit_cost,
        total_value: item.total_cost,
        reference_type: 'purchase',
        reference_id: purchase.id,
        notes: `Purchase ${(purchase as Purchase).purchase_number || purchase.id}`,
        ...(orgId && { organization_id: orgId }),
      }))

      const { error: movementsError } = await insertStockMovements(movements)

      if (movementsError) throw movementsError

      // Stock quantity + value IN (summary is the POS/stock source)
      for (const item of purchaseItems) {
        const { data: existing } = await supabase.from('stock_summary')
          .select('current_quantity, current_value, total_in_value')
          .eq('organization_id', orgId).eq('menu_item_id', item.menu_item_id).maybeSingle()
        const payload = {
          organization_id: orgId,
          menu_item_id: item.menu_item_id,
          current_quantity: Number(existing?.current_quantity ?? 0) + Number(item.quantity || 0),
          current_value: Number(existing?.current_value ?? 0) + Number(item.total_cost || 0),
          total_in_value: Number(existing?.total_in_value ?? 0) + Number(item.total_cost || 0),
          last_updated: new Date().toISOString(),
        }
        let { error: sumErr } = await supabase.from('stock_summary')
          .upsert(payload, { onConflict: 'organization_id,menu_item_id' })
        if (sumErr?.message?.includes('ON CONFLICT')) {
          ;({ error: sumErr } = await supabase.from('stock_summary')
            .upsert(payload, { onConflict: 'menu_item_id,organization_id' }))
        }
        if (sumErr) console.error('stock summary update failed', sumErr)
      }

      showToast('✅ Purchase created successfully!', 'success')

      // Reset form
      setShowForm(false)
      setFormData({
        supplier_id: '',
        purchase_date: new Date().toISOString().split('T')[0],
        paid_amount: 0,
        notes: ''
      })
      setPurchaseItems([])

      fetchData()
    } catch (error) {
      console.error('Error:', error)
      showToast('Failed to create purchase: ' + (error as Error).message, 'error')
    }
  }

  const totalPurchases = purchases.reduce((sum, p) => sum + p.total_amount, 0)
  const totalPaid = purchases.reduce((sum, p) => sum + p.paid_amount, 0)
  const totalDue = totalPurchases - totalPaid

  return (
    <div className="min-h-screen bg-neutral-50 p-3 lg:p-6">
      {/* Header */}
      <div className="mb-4 lg:mb-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="flex items-center gap-3 lg:gap-4">
          <BackButton />
          <div>
            <h1 className="flex items-center gap-3 text-2xl lg:text-3xl font-display font-black tracking-wide text-slate-900"><span className="w-11 h-11 rounded-2xl bg-gradient-to-br from-sky-500 to-blue-600 shadow-lg flex items-center justify-center text-xl flex-shrink-0">📦</span>Purchases</h1>
            <p className="text-xs lg:text-sm text-slate-600">Purchase entry & history</p>
          </div>
        </div>

        <button
          onClick={() => setShowForm(true)}
          className="w-full sm:w-auto px-6 py-3 bg-emerald-500 text-white rounded-lg font-bold hover:bg-emerald-600"
        >
          + New Purchase
        </button>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-3 gap-3 lg:gap-4 mb-6">
        <div className="bg-gradient-to-br from-sky-500 to-blue-600 shadow-[0_8px_24px_rgba(14,165,233,0.35)] text-white rounded-2xl p-4 min-w-0">
          <div className="text-xs text-white/85 font-black uppercase tracking-wide mb-1">Total Purchases</div>
          <div className="text-2xl lg:text-xl sm:text-2xl font-black text-white font-brand whitespace-nowrap">৳{totalPurchases.toFixed(2)}</div>
        </div>
        <div className="bg-gradient-to-br from-emerald-600 to-teal-500 shadow-[0_8px_24px_rgba(5,150,105,0.35)] text-white rounded-2xl p-4 min-w-0">
          <div className="text-xs text-white/85 font-black uppercase tracking-wide mb-1">Total Paid</div>
          <div className="text-2xl lg:text-xl sm:text-2xl font-black text-white font-brand whitespace-nowrap">৳{totalPaid.toFixed(2)}</div>
        </div>
        <div className="bg-gradient-to-br from-rose-500 to-red-600 shadow-[0_8px_24px_rgba(244,63,94,0.35)] text-white rounded-2xl p-4 min-w-0">
          <div className="text-xs text-white/85 font-black uppercase tracking-wide mb-1">Total Due</div>
          <div className="text-2xl lg:text-xl sm:text-2xl font-black text-white font-brand whitespace-nowrap">৳{totalDue.toFixed(2)}</div>
        </div>
      </div>

      {/* Purchase Form Modal */}
      {showForm && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4 overflow-y-auto">
          <div className="bg-white rounded-xl max-w-4xl w-full p-6 my-8">
            <div className="flex items-center justify-between mb-6">
              <h2 className="text-2xl font-bold">New Purchase Entry</h2>
              <button type="button" onClick={() => { setShowForm(false); setEntryMode('items'); setBazaarAmount(''); setBazaarNotes(''); }} className="text-2xl">×</button>
            </div>

            {/* Entry type: Item-wise | Bazaar */}
            <div className="flex gap-2 mb-6 border-2 border-slate-200 rounded-lg p-1">
              <button
                type="button"
                onClick={() => setEntryMode('items')}
                className={`flex-1 py-2 rounded-md font-bold text-sm ${entryMode === 'items' ? 'bg-emerald-500 text-white' : 'bg-slate-100 text-slate-600'}`}
              >
                Item-wise
              </button>
              <button
                type="button"
                onClick={() => setEntryMode('bazaar')}
                className={`flex-1 py-2 rounded-md font-bold text-sm ${entryMode === 'bazaar' ? 'bg-emerald-500 text-white' : 'bg-slate-100 text-slate-600'}`}
              >
                বাজার / Raw material (Amount only)
              </button>
            </div>

            {entryMode === 'bazaar' ? (
              <form onSubmit={handleSubmitBazaar}>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
                  <div>
                    <label className="block text-sm font-bold text-slate-700 mb-2">Amount (৳) *</label>
                    <input
                      type="number"
                      value={bazaarAmount}
                      onChange={(e) => setBazaarAmount(e.target.value)}
                      step="0.01"
                      min="0"
                      required
                      placeholder="e.g. 5000"
                      className="w-full px-4 py-3 border-2 border-slate-200 rounded-lg text-slate-900"
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-bold text-slate-700 mb-2">Date *</label>
                    <input
                      type="date"
                      value={bazaarDate}
                      onChange={(e) => setBazaarDate(e.target.value)}
                      className="w-full px-4 py-3 border-2 border-slate-200 rounded-lg text-slate-900"
                    />
                  </div>
                </div>
                <div className="mb-6">
                  <label className="block text-sm font-bold text-slate-700 mb-2">Notes (optional)</label>
                  <textarea
                    value={bazaarNotes}
                    onChange={(e) => setBazaarNotes(e.target.value)}
                    rows={2}
                    placeholder="e.g. গরু, মুরগি, মশালা..."
                    className="w-full px-4 py-3 border-2 border-slate-200 rounded-lg text-slate-900"
                  />
                </div>
                <div className="flex gap-3">
                  <button type="button" onClick={() => setShowForm(false)} className="flex-1 px-4 py-3 bg-slate-200 text-slate-700 rounded-lg font-bold">Cancel</button>
                  <button type="submit" className="flex-1 px-4 py-3 bg-emerald-500 text-white rounded-lg font-bold hover:bg-emerald-600">Add to Stock</button>
                </div>
              </form>
            ) : (
            <form onSubmit={handleSubmit}>
              {/* Purchase Info */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
                <div>
                  <label className="block text-sm font-bold text-slate-700 mb-2">
                    Supplier *
                  </label>
                  <select
                    value={formData.supplier_id}
                    onChange={(e) => setFormData({...formData, supplier_id: e.target.value})}
                    required
                    className="w-full px-4 py-3 border-2 border-slate-200 rounded-lg text-slate-900"
                  >
                    <option value="">Select Supplier</option>
                    {suppliers.map(supplier => (
                      <option key={supplier.id} value={supplier.id}>{supplier.name}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-sm font-bold text-slate-700 mb-2">
                    Purchase Date *
                  </label>
                  <input
                    type="date"
                    value={formData.purchase_date}
                    onChange={(e) => setFormData({...formData, purchase_date: e.target.value})}
                    required
                    className="w-full px-4 py-3 border-2 border-slate-200 rounded-lg text-slate-900"
                  />
                </div>
              </div>

              {/* Add Items Section */}
              <div className="bg-slate-50 rounded-lg p-4 mb-6 border-2 border-slate-200">
                <h3 className="font-bold text-slate-900 mb-4">Add Items</h3>

                <div className="grid grid-cols-1 md:grid-cols-4 gap-3 mb-4">
                  <select
                    value={selectedItem}
                    onChange={(e) => {
                      setSelectedItem(e.target.value)
                      const item = menuItems.find(i => i.id === e.target.value)
                      if (item && item.cost) {
                        setItemCost(item.cost.toString())
                      }
                    }}
                    className="w-full px-4 py-3 border-2 border-slate-200 rounded-lg text-slate-900"
                  >
                    <option value="">Select Item</option>
                    {menuItems.map(item => (
                      <option key={item.id} value={item.id}>{item.name}</option>
                    ))}
                  </select>

                  <input
                    type="number"
                    value={itemQuantity}
                    onChange={(e) => setItemQuantity(e.target.value)}
                    placeholder="Quantity"
                    step="0.01"
                    className="w-full px-4 py-3 border-2 border-slate-200 rounded-lg text-slate-900"
                  />

                  <input
                    type="number"
                    value={itemCost}
                    onChange={(e) => setItemCost(e.target.value)}
                    placeholder="Unit Cost (৳)"
                    step="0.01"
                    className="w-full px-4 py-3 border-2 border-slate-200 rounded-lg text-slate-900"
                  />

                  <button
                    type="button"
                    onClick={handleAddItem}
                    className="px-4 py-3 bg-blue-500 text-white rounded-lg font-bold hover:bg-blue-600"
                  >
                    + Add Item
                  </button>
                </div>

                {/* Items List */}
                {purchaseItems.length > 0 && (
                  <div className="bg-white rounded-lg border overflow-hidden">
                    <table className="w-full text-sm">
                      <thead className="bg-slate-100">
                        <tr>
                          <th className="px-4 py-2 text-left text-xs font-bold">Item</th>
                          <th className="px-4 py-2 text-right text-xs font-bold">Qty</th>
                          <th className="px-4 py-2 text-right text-xs font-bold">Unit Cost</th>
                          <th className="px-4 py-2 text-right text-xs font-bold">Total</th>
                          <th className="px-4 py-2 text-xs font-bold">Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {purchaseItems.map((item, index) => (
                          <tr key={index} className="border-t">
                            <td className="px-4 py-2 font-semibold">{item.menu_item_name}</td>
                            <td className="px-4 py-2 text-right">{item.quantity}</td>
                            <td className="px-4 py-2 text-right">৳{item.unit_cost.toFixed(2)}</td>
                            <td className="px-4 py-2 text-right font-bold">৳{item.total_cost.toFixed(2)}</td>
                            <td className="px-4 py-2 text-center">
                              <button
                                type="button"
                                onClick={() => handleRemoveItem(index)}
                                className="px-2 py-1 bg-red-500 text-white rounded text-xs hover:bg-red-600"
                              >
                                Remove
                              </button>
                            </td>
                          </tr>
                        ))}
                        <tr className="border-t-2 bg-emerald-50">
                          <td colSpan={3} className="px-4 py-3 font-bold text-right">TOTAL:</td>
                          <td className="px-4 py-3 text-right font-black text-lg text-emerald-600">
                            ৳{calculateTotal().toFixed(2)}
                          </td>
                          <td></td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Payment & Notes */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
                <div>
                  <label className="block text-sm font-bold text-slate-700 mb-2">
                    Paid Amount (৳)
                  </label>
                  <input
                    type="number"
                    value={formData.paid_amount}
                    onChange={(e) => setFormData({...formData, paid_amount: parseFloat(e.target.value) || 0})}
                    step="0.01"
                    min="0"
                    max={calculateTotal()}
                    className="w-full px-4 py-3 border-2 border-slate-200 rounded-lg text-slate-900"
                    placeholder="0.00"
                  />
                  <p className="text-xs text-slate-500 mt-1">
                    Due: ৳{(calculateTotal() - formData.paid_amount).toFixed(2)}
                  </p>
                </div>

                <div>
                  <label className="block text-sm font-bold text-slate-700 mb-2">
                    Notes
                  </label>
                  <textarea
                    value={formData.notes}
                    onChange={(e) => setFormData({...formData, notes: e.target.value})}
                    rows={3}
                    className="w-full px-4 py-3 border-2 border-slate-200 rounded-lg text-slate-900"
                    placeholder="Additional notes..."
                  />
                </div>
              </div>

              {/* Submit Buttons */}
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => setShowForm(false)}
                  className="flex-1 px-4 py-3 bg-slate-200 text-slate-700 rounded-lg font-bold hover:bg-slate-300"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={purchaseItems.length === 0}
                  className={`flex-1 px-4 py-3 rounded-lg font-bold ${
                    purchaseItems.length > 0
                      ? 'bg-emerald-500 text-white hover:bg-emerald-600'
                      : 'bg-slate-300 text-slate-500 cursor-not-allowed'
                  }`}
                >
                  Create Purchase
                </button>
              </div>
            </form>
            )}
          </div>
        </div>
      )}

      {/* Purchase History */}
      {loading ? (
        <div className="bg-white rounded-xl p-12 text-center">
          <div className="text-4xl mb-3">⏳</div>
          <div className="text-slate-500">Loading...</div>
        </div>
      ) : purchases.length === 0 ? (
        <div className="bg-white rounded-xl p-12 text-center border-2 border-slate-200">
          <div className="text-6xl mb-4">📦</div>
          <div className="text-xl font-bold text-slate-900 mb-2">No Purchases Yet</div>
          <div className="text-slate-600 mb-4">Create your first purchase entry</div>
          <button
            onClick={() => setShowForm(true)}
            className="px-6 py-3 bg-emerald-500 text-white rounded-lg font-bold hover:bg-emerald-600"
          >
            + New Purchase
          </button>
        </div>
      ) : (
        <div className="bg-white rounded-xl border overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[800px] text-sm">
              <thead className="bg-slate-50 border-b">
                <tr>
                  <th className="px-4 py-3 text-left text-xs font-bold">Purchase #</th>
                  <th className="px-4 py-3 text-left text-xs font-bold">Date</th>
                  <th className="px-4 py-3 text-left text-xs font-bold">Supplier</th>
                  <th className="px-4 py-3 text-right text-xs font-bold">Total</th>
                  <th className="px-4 py-3 text-right text-xs font-bold">Paid</th>
                  <th className="px-4 py-3 text-right text-xs font-bold">Due</th>
                  <th className="px-4 py-3 text-center text-xs font-bold">Status</th>
                </tr>
              </thead>
              <tbody>
                {purchases.map(purchase => (
                  <tr key={purchase.id} className="border-b hover:bg-slate-50">
                    <td className="px-4 py-3 font-bold">{purchase.purchase_number}</td>
                    <td className="px-4 py-3">
                      {new Date(purchase.purchase_date).toLocaleDateString()}
                    </td>
                    <td className="px-4 py-3">{purchase.supplier?.name}</td>
                    <td className="px-4 py-3 text-right font-bold">৳{purchase.total_amount.toFixed(2)}</td>
                    <td className="px-4 py-3 text-right text-emerald-600">৳{purchase.paid_amount.toFixed(2)}</td>
                    <td className="px-4 py-3 text-right text-red-600 font-bold">
                      ৳{(purchase.total_amount - purchase.paid_amount).toFixed(2)}
                    </td>
                    <td className="px-4 py-3 text-center">
                      <span className={`px-2 py-1 rounded text-xs font-bold ${
                        purchase.payment_status === 'paid'
                          ? 'bg-emerald-100 text-emerald-700'
                          : purchase.payment_status === 'partial'
                            ? 'bg-yellow-100 text-yellow-700'
                            : 'bg-red-100 text-red-700'
                      }`}>
                        {purchase.payment_status}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {toast && <Toast message={toast.message} type={toast.type} onClose={hideToast} />}
    </div>
  )
}
