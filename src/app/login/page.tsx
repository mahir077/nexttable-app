'use client'

import { useState, useEffect } from 'react'
import { useAuth } from '@/contexts/AuthContext'
import { useRouter } from 'next/navigation'

export default function LoginPage() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  // Phase 1.2: first-login onboarding (account confirmed by email
  // but never provisioned — signIn returns needsOnboarding).
  const [needsOnboarding, setNeedsOnboarding] = useState(false)
  const [orgName, setOrgName] = useState('')

  const { signIn, completeOnboarding } = useAuth()
  const router = useRouter()

  // Warm the dashboard route while the user types, so entry feels instant.
  useEffect(() => {
    router.prefetch('/dashboard')
  }, [router])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError('')

    if (!email || !password) {
      setError('Please fill in all fields')
      return
    }

    setLoading(true)

    try {
      const { error: signInError, needsOnboarding: onboarding } = await signIn(email, password)

      if (signInError) {
        setError(signInError.message || 'Invalid email or password')
      } else if (onboarding) {
        setNeedsOnboarding(true)
      }
      // Success case is handled by signIn (redirects to dashboard)
    } catch (err) {
      setError('Failed to sign in. Please try again.')
    } finally {
      setLoading(false)
    }
  }

  const handleOnboarding = async (e: React.FormEvent) => {
    e.preventDefault()
    setError('')
    if (!orgName.trim()) {
      setError('Please enter your restaurant name')
      return
    }
    setLoading(true)
    try {
      const { error: onboardingError } = await completeOnboarding(orgName.trim())
      if (onboardingError) {
        setError(onboardingError.message || 'Could not finish setting up your account')
      }
      // Success redirects to the dashboard inside completeOnboarding.
    } catch (err) {
      setError('Failed to finish setup. Please try again.')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-evergreen-800 via-evergreen-900 to-evergreen-950 flex items-center justify-center p-4">
      <div className="w-full max-w-md">
        {/* Logo/Brand */}
        <div className="text-center mb-8">
          <h1 className="text-4xl lg:text-5xl font-display font-bold text-white mb-3 tracking-wide">
            🍽️ NextTable
          </h1>
          <div className="mx-auto w-16 h-px bg-gold mb-3"></div>
          <p className="text-emerald-50/70 tracking-[0.25em] uppercase text-xs font-semibold">Restaurant Management System</p>
        </div>

        {/* Login Card */}
        <div className="bg-[#ffffff] rounded-3xl shadow-2xl p-8 border border-[#cdeadd]">
          <h2 className="text-2xl font-display font-bold text-slate-900 mb-6">{needsOnboarding ? 'Finish Setting Up' : 'Sign In'}</h2>

          {needsOnboarding ? (
            <>
              <p className="text-sm text-slate-600 mb-4">
                Your email is confirmed — one last step. Tell us your restaurant&apos;s name to create your account.
              </p>
              {error && (
                <div className="mb-4 p-3 bg-red-50 border-2 border-red-200 rounded-lg text-red-700 text-sm">
                  ⚠️ {error}
                </div>
              )}
              <form onSubmit={handleOnboarding} className="space-y-4">
                <div>
                  <label className="block text-sm font-bold text-slate-700 mb-2">
                    Restaurant Name
                  </label>
                  <input
                    type="text"
                    value={orgName}
                    onChange={(e) => setOrgName(e.target.value)}
                    disabled={loading}
                    className="w-full px-4 py-3 border-2 border-slate-200 rounded-xl text-slate-900 focus:border-emerald-500 focus:outline-none disabled:bg-slate-100"
                    placeholder="e.g. Mahraat Cafe"
                    autoComplete="organization"
                  />
                </div>
                <button
                  type="submit"
                  disabled={loading}
                  className={`w-full py-3 rounded-lg font-bold text-white text-lg transition-colors ${
                    loading
                      ? 'bg-slate-400 cursor-not-allowed'
                      : 'bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 shadow-lg shadow-emerald-600/30'
                  }`}
                >
                  {loading ? 'Setting up...' : 'Create My Restaurant'}
                </button>
              </form>
            </>
          ) : (
          <>

          {error && (
            <div className="mb-4 p-3 bg-red-50 border-2 border-red-200 rounded-lg text-red-700 text-sm">
              ⚠️ {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-sm font-bold text-slate-700 mb-2">
                Email Address
              </label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={loading}
                className="w-full px-4 py-3 border-2 border-slate-200 rounded-xl text-slate-900 focus:border-emerald-500 focus:outline-none disabled:bg-slate-100"
                placeholder="your@email.com"
                autoComplete="email"
              />
            </div>

            <div>
              <label className="block text-sm font-bold text-slate-700 mb-2">
                Password
              </label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={loading}
                className="w-full px-4 py-3 border-2 border-slate-200 rounded-lg text-slate-900 focus:border-emerald-500 focus:outline-none disabled:bg-slate-100"
                placeholder="••••••••"
                autoComplete="current-password"
              />
            </div>

            <button
              type="submit"
              disabled={loading}
              className={`w-full py-3 rounded-lg font-bold text-white text-lg transition-colors ${
                loading
                  ? 'bg-slate-400 cursor-not-allowed'
                  : 'bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 shadow-lg shadow-emerald-600/30'
              }`}
            >
              {loading ? 'Signing in...' : 'Sign In'}
            </button>
          </form>
          </>
          )}
        </div>
      </div>
    </div>
  )
}
