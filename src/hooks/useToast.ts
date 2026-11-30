import { useCallback, useState } from 'react'

interface ToastState {
  message: string
  type: 'success' | 'error' | 'info'
}

export function useToast() {
  const [toast, setToast] = useState<ToastState | null>(null)

  // These MUST be stable across renders: components put showToast in
  // useCallback/useEffect dependency arrays, and a fresh function every
  // render re-triggers those effects forever (this once left the Staff
  // panel reloading in an endless loop, stuck on its loading spinner).
  const showToast = useCallback((message: string, type: 'success' | 'error' | 'info' = 'info') => {
    setToast({ message, type })
  }, [])

  const hideToast = useCallback(() => {
    setToast(null)
  }, [])

  return { toast, showToast, hideToast }
}
