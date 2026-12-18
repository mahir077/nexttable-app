'use client'

// In-app confirmation dialog. Native confirm()/alert() are
// suppressed in some in-app browsers, which silently broke
// delete/cancel actions (same class as the old menu-delete bug).
export interface PendingConfirm {
  title: string
  message: string
  confirmLabel?: string
  action: () => void | Promise<void>
}

export default function ConfirmModal({
  pending,
  onClose,
}: {
  pending: PendingConfirm | null
  onClose: () => void
}) {
  if (!pending) return null
  return (
    <div
      className="fixed inset-0 bg-black/50 z-[60] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-3xl p-6 w-full max-w-sm shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-rose-500 to-red-600 shadow-[0_8px_20px_rgba(244,63,94,0.4)] flex items-center justify-center text-xl mb-4">
          ⚠️
        </div>
        <h3 className="text-lg font-black text-slate-900 mb-1">{pending.title}</h3>
        <p className="text-sm text-slate-600 mb-6 whitespace-pre-line">{pending.message}</p>
        <div className="flex gap-3">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 py-3 rounded-xl bg-neutral-100 hover:bg-neutral-200 text-neutral-800 font-bold transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={async () => {
              onClose()
              await pending.action()
            }}
            className="flex-1 py-3 rounded-xl bg-gradient-to-r from-rose-500 to-red-600 hover:from-rose-400 hover:to-red-500 text-white font-black shadow-[0_8px_20px_rgba(244,63,94,0.4)] transition-all active:scale-[0.98]"
          >
            {pending.confirmLabel ?? 'Delete'}
          </button>
        </div>
      </div>
    </div>
  )
}
