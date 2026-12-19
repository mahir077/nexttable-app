'use client'

import { createContext, useContext, useEffect, useState } from 'react'
import { useSupabase } from '@/contexts/SupabaseContext'
import type { User } from '@supabase/supabase-js'
import { useRouter } from 'next/navigation'

interface Organization {
  id: string
  name: string
  display_name: string
}

interface AuthContextType {
  user: User | null
  /** Staff role in the current organization: owner|manager|cashier|waiter|kitchen|staff (null = no staff row / still loading) */
  role: string | null
  /** public.users row id for the current organization (orders.paid_by / activity logs) */
  profileId: string | null
  organization: Organization | null
  organizations: Organization[]
  loading: boolean
  isSuperAdmin: boolean
  signIn: (email: string, password: string) => Promise<{ data: unknown; error: Error | null; needsOnboarding?: boolean }>
  signUp: (email: string, password: string, orgName: string) => Promise<{ data: unknown; error: Error | null; needsConfirmation?: boolean }>
  completeOnboarding: (orgName: string) => Promise<{ error: Error | null }>
  signOut: () => Promise<void>
  switchOrganization: (orgId: string) => void
  refreshOrganization: () => Promise<void>
}

const AuthContext = createContext<AuthContextType | undefined>(undefined)

const AUTH_KEYS = {
  userId: 'auth_user_id',
  userEmail: 'auth_user_email',
  organizationId: 'current_organization_id',
  organizations: 'organizations_cache',
  restaurantInfo: 'restaurantInfo',
} as const

function clearAuthStorage() {
  if (typeof window === 'undefined') return
  Object.values(AUTH_KEYS).forEach((key) => localStorage.removeItem(key))
}

// Phase 1.2 — email-confirmation registration support.
// When Supabase email confirmation is enabled, auth.signUp() returns
// a user but NO session, so bootstrap_registration (which binds all
// provisioning to auth.uid()) cannot run yet. The chosen restaurant
// name is kept on this device; provisioning completes automatically
// at first login, or through the login page's onboarding form (via
// completeOnboarding) when the user confirms on a different device.
const PENDING_ORG_KEY = 'nexttable.pending_org_name'

type SupabaseClientLike = ReturnType<typeof useSupabase>

async function provisionOwnTenant(client: SupabaseClientLike, orgName: string, email: string): Promise<string> {
  const { data: orgId, error } = await client.rpc('bootstrap_registration', {
    p_org_name: orgName,
    p_owner_name: email.split('@')[0],
    p_owner_email: email
  })
  if (error) throw error
  return orgId as string
}

async function attemptPendingBootstrap(client: SupabaseClientLike, email: string): Promise<boolean> {
  if (typeof window === 'undefined') return false
  const pending = localStorage.getItem(PENDING_ORG_KEY)
  if (!pending) return false
  try {
    await provisionOwnTenant(client, pending, email)
    localStorage.removeItem(PENDING_ORG_KEY)
    return true
  } catch {
    return false
  }
}

interface VerifySessionResult {
  isAdmin: boolean
  isUser: boolean
  organizationId: string | null
  organizations: Organization[]
}

/**
 * One round trip for login verification (super-admin + profile + orgs).
 * Replaces the old sequential verify-admin → verify-user calls, which cost
 * two function invocations and two auth lookups on every login.
 */
async function verifySession(accessToken: string): Promise<VerifySessionResult> {
  const fallback: VerifySessionResult = { isAdmin: false, isUser: false, organizationId: null, organizations: [] }
  try {
    const res = await fetch('/api/verify-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ access_token: accessToken }),
    })
    const data = await res.json().catch(() => null)
    if (!data) return fallback
    return {
      isAdmin: data.isAdmin === true,
      isUser: data.isUser === true,
      organizationId: data.organizationId ?? null,
      organizations: Array.isArray(data.organizations) ? data.organizations : [],
    }
  } catch {
    return fallback
  }
}

function getStoredAuth(): {
  userId: string | null
  userEmail: string | null
  organizationId: string | null
  organizations: Organization[]
  hasValidCache: boolean
} {
  if (typeof window === 'undefined') {
    return { userId: null, userEmail: null, organizationId: null, organizations: [], hasValidCache: false }
  }
  const userId = localStorage.getItem(AUTH_KEYS.userId)
  const userEmail = localStorage.getItem(AUTH_KEYS.userEmail)
  const organizationId = localStorage.getItem(AUTH_KEYS.organizationId)
  let organizations: Organization[] = []
  try {
    const raw = localStorage.getItem(AUTH_KEYS.organizations)
    if (raw) organizations = JSON.parse(raw) as Organization[]
  } catch {
    // ignore
  }
  // Offline restore: org id alone is enough (name fills in online).
  if (organizationId && organizations.length === 0) {
    let name = ''
    try { name = JSON.parse(localStorage.getItem(AUTH_KEYS.restaurantInfo) || '{}').name || '' } catch { /* ignore */ }
    organizations = [{ id: organizationId, name, display_name: name }]
  }
  const hasValidCache = !!(userId && organizationId && organizations.length > 0)
  return { userId, userEmail, organizationId, organizations, hasValidCache }
}

// Multi-branch: the org the user last switched to (localStorage)
// wins over the profile org, as long as they still belong to it.
function pickOrganization(
  orgs: Organization[],
  preferredId: string | null,
  fallbackId: string
): Organization {
  return (
    orgs.find((o) => o.id === preferredId) ??
    orgs.find((o) => o.id === fallbackId) ??
    orgs[0] ?? { id: fallbackId, name: '', display_name: '' }
  )
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const supabase = useSupabase()
  const [user, setUser] = useState<User | null>(null)
  const [organization, setOrganization] = useState<Organization | null>(null)
  const [organizations, setOrganizations] = useState<Organization[]>([])
  const [loading, setLoading] = useState(true)
  const [role, setRole] = useState<string | null>(null)
  const [profileId, setProfileId] = useState<string | null>(null)
  const [isSuperAdmin, setIsSuperAdmin] = useState(false)
  const router = useRouter()

  useEffect(() => {
    let mounted = true

    const loadInitialSession = async () => {
      if (typeof window === 'undefined') {
        setLoading(false)
        return
      }

      const stored = getStoredAuth()
      if (stored.hasValidCache && mounted) {
        // Cache placeholder (id/email only) — replaced by the full session user below.
        setUser({ id: stored.userId, email: stored.userEmail ?? undefined } as unknown as User)
        const currentOrg = stored.organizations.find((o) => o.id === stored.organizationId) ?? stored.organizations[0]
        setOrganization(currentOrg ?? null)
        setOrganizations(stored.organizations)
        setLoading(false)
        // Refresh the org list even with cache: a branch created
        // since the cache was written must become switchable, and
        // the stored branch selection must be honored.
        supabase.auth.getSession().then(async ({ data: { session }, error }) => {
          if (!mounted || error?.message?.includes('Refresh') || error?.message?.includes('JWT')) return
          if (session?.access_token) {
            const verified = await verifySession(session.access_token)
            if (!mounted) return
            if (verified.isAdmin) setIsSuperAdmin(true)
            if (verified.isUser && verified.organizations.length > 0) {
              const orgs = verified.organizations as Organization[]
              const current = pickOrganization(orgs, stored.organizationId, verified.organizationId ?? orgs[0].id)
              setOrganizations(orgs)
              setOrganization(current)
              localStorage.setItem(AUTH_KEYS.organizationId, current.id)
              localStorage.setItem(AUTH_KEYS.organizations, JSON.stringify(orgs))
              localStorage.setItem(AUTH_KEYS.restaurantInfo, JSON.stringify({ name: current.display_name || current.name }))
            }
          }
        })
        return
      }

      const { data: { session }, error } = await supabase.auth.getSession()
      if (!mounted) return
      if (error?.message?.includes('Refresh') || error?.message?.includes('JWT')) {
        clearAuthStorage()
        setUser(null)
        setOrganization(null)
        setOrganizations([])
        setLoading(false)
        supabase.auth.signOut().then(() => { if (typeof window !== 'undefined') window.location.href = '/login' })
        return
      }

      if (session?.user) {
        const verified = await verifySession(session.access_token ?? '')
        if (verified.isAdmin && mounted) setIsSuperAdmin(true)
        if (verified.isAdmin && !verified.organizationId && mounted) {
          setUser(session.user)
          setOrganization(null)
          setOrganizations([])
          clearAuthStorage()
          setLoading(false)
          if (!window.location.pathname.startsWith('/admin')) window.location.href = '/admin/dashboard'
          return
        }
        const verifyUserData = verified
        if (verifyUserData?.isUser && verifyUserData?.organizationId && mounted) {
          const orgsFromApi = (verifyUserData.organizations ?? []) as Organization[]
          const orgToSet = pickOrganization(orgsFromApi, localStorage.getItem(AUTH_KEYS.organizationId), verifyUserData.organizationId as string)
          const orgId = orgToSet.id
          const orgsToSet = orgsFromApi.length > 0 ? orgsFromApi : [orgToSet]
          setUser(session.user)
          setOrganizations(orgsToSet)
          setOrganization(orgToSet)
          localStorage.setItem(AUTH_KEYS.userId, session.user.id)
          localStorage.setItem(AUTH_KEYS.userEmail, session.user.email ?? '')
          localStorage.setItem(AUTH_KEYS.organizationId, orgId)
          localStorage.setItem(AUTH_KEYS.organizations, JSON.stringify(orgsToSet))
          localStorage.setItem(AUTH_KEYS.restaurantInfo, JSON.stringify({ name: orgToSet.display_name || orgToSet.name }))
        } else if (mounted) {
          // Phase 1.2: returning from the email-confirmation link on
          // the same device — complete pending provisioning, then
          // re-verify once and enter with the organization set.
          const bootOk = session.user.email
            ? await attemptPendingBootstrap(supabase, session.user.email)
            : false
          let restored = false
          if (bootOk) {
            const retryData = await verifySession(session.access_token ?? '')
            if (retryData?.isUser && retryData?.organizationId && mounted) {
              const rOrgId = retryData.organizationId as string
              const rOrgs = (retryData.organizations ?? []) as { id: string; name: string; display_name: string }[]
              const rFirst = rOrgs[0] ?? { id: rOrgId, name: '', display_name: '' }
              const rOrgToSet = { id: rOrgId, name: rFirst.name, display_name: rFirst.display_name || rFirst.name }
              setUser(session.user)
              setOrganizations(rOrgs.length > 0 ? rOrgs : [rOrgToSet])
              setOrganization(rOrgToSet)
              localStorage.setItem(AUTH_KEYS.userId, session.user.id)
              localStorage.setItem(AUTH_KEYS.userEmail, session.user.email ?? '')
              localStorage.setItem(AUTH_KEYS.organizationId, rOrgId)
              localStorage.setItem(AUTH_KEYS.organizations, JSON.stringify(rOrgs.length > 0 ? rOrgs : [rOrgToSet]))
              localStorage.setItem(AUTH_KEYS.restaurantInfo, JSON.stringify({ name: rOrgToSet.display_name || rOrgToSet.name }))
              restored = true
            }
          }
          if (!restored) {
            setUser(session.user)
            setOrganization(null)
            setOrganizations([])
          }
        }
        setLoading(false)
        return
      }

      setLoading(false)
    }

    loadInitialSession()

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event) => {
      if (!mounted || event !== 'SIGNED_OUT') return
      setUser(null)
      setOrganization(null)
      setOrganizations([])
      clearAuthStorage()
      setLoading(false)
    })

    return () => {
      mounted = false
      subscription.unsubscribe()
    }
  }, [])

  const signIn = async (email: string, password: string) => {
    const { data, error } = await supabase.auth.signInWithPassword({ email, password })
    if (error || !data.user) return { data, error }

    const accessToken = data.session?.access_token

    // One round trip: super-admin check + profile + organizations.
    let verifyData = await verifySession(accessToken ?? '')
    if (verifyData.isAdmin) setIsSuperAdmin(true)
    if (verifyData.isAdmin && !verifyData.organizationId) {
      setUser(data.user)
      setOrganization(null)
      setOrganizations([])
      clearAuthStorage()
      window.location.href = '/admin/dashboard'
      return { data, error: null }
    }

    if (!verifyData.isUser || !verifyData.organizationId) {
      // Phase 1.2: first login after email confirmation — the auth
      // account exists but provisioning never ran (signUp returned
      // no session). Complete it now if this device stored the
      // pending organization name at sign-up time.
      const bootstrapped = data.user.email
        ? await attemptPendingBootstrap(supabase, data.user.email)
        : false
      if (bootstrapped) {
        verifyData = await verifySession(accessToken ?? '')
      }
    }

    if (!verifyData.isUser || !verifyData.organizationId) {
      // No profile and nothing pending on this device: the caller
      // must collect the organization name (first-login
      // onboarding). The session is KEPT — bootstrap_registration
      // requires an authenticated caller — and the login page
      // switches to its onboarding form via needsOnboarding.
      setUser(data.user)
      return { data, error: null, needsOnboarding: true }
    }

    const orgsFromApi = (verifyData.organizations ?? []) as Organization[]
    const orgToSet = pickOrganization(
      orgsFromApi,
      typeof window !== 'undefined' ? localStorage.getItem(AUTH_KEYS.organizationId) : null,
      verifyData.organizationId as string
    )
    const orgId = orgToSet.id
    const orgsToSet = orgsFromApi.length > 0 ? orgsFromApi : [orgToSet]

    setUser(data.user)
    setOrganizations(orgsToSet)
    setOrganization(orgToSet)

    if (typeof window !== 'undefined') {
      localStorage.setItem(AUTH_KEYS.userId, data.user.id)
      localStorage.setItem(AUTH_KEYS.userEmail, data.user.email ?? '')
      localStorage.setItem(AUTH_KEYS.organizationId, orgId)
      localStorage.setItem(AUTH_KEYS.organizations, JSON.stringify(orgsToSet))
      localStorage.setItem(AUTH_KEYS.restaurantInfo, JSON.stringify({ name: orgToSet.display_name || orgToSet.name }))
      if (data.session?.access_token) localStorage.setItem('sb_access_token', data.session.access_token)
      if (data.session?.refresh_token) localStorage.setItem('sb_refresh_token', data.session.refresh_token)
    }

    router.push('/dashboard')
    return { data, error: null }
  }

  const signUp = async (email: string, password: string, orgName: string) => {
    const { data: authData, error: authError } = await supabase.auth.signUp({ email, password })
    if (authError || !authData.user) {
      return { data: null, error: authError }
    }

    if (!authData.session) {
      // Email confirmation is enabled: there is no session yet, so
      // the bootstrap RPC (bound to auth.uid()) cannot run and
      // NOTHING has been provisioned — do not claim otherwise.
      // Remember the chosen name on this device; provisioning
      // completes at first login (see signIn / session restore).
      if (typeof window !== 'undefined') {
        localStorage.setItem(PENDING_ORG_KEY, orgName)
      }
      return { data: authData, error: null, needsConfirmation: true }
    }

    try {
      if (typeof window !== 'undefined') {
        localStorage.removeItem(PENDING_ORG_KEY)
      }
      // Provisioning goes through the bootstrap_registration RPC
      // (migration 015): it creates the organization, the owner's
      // public.users profile AND the membership atomically. The
      // previous flow never created the users profile, so
      // get_my_org_id() stayed NULL and /api/verify-user reported
      // isUser=false for every self-registered owner.
      const { data: orgId, error: orgError } = await supabase.rpc('bootstrap_registration', {
        p_org_name: orgName,
        p_owner_name: email.split('@')[0],
        p_owner_email: email
      })

      if (orgError) throw orgError

      const { data: org, error: orgFetchError } = await supabase
        .from('organizations')
        .select('id, name, display_name')
        .eq('id', orgId as string)
        .single()

      if (orgFetchError) throw orgFetchError

      const orgToSet: Organization = {
        id: org.id,
        name: org.name,
        display_name: org.display_name ?? org.name
      }
      setUser(authData.user)
      setOrganizations([orgToSet])
      setOrganization(orgToSet)
      if (typeof window !== 'undefined') {
        localStorage.setItem(AUTH_KEYS.userId, authData.user.id)
        localStorage.setItem(AUTH_KEYS.userEmail, authData.user.email ?? '')
        localStorage.setItem(AUTH_KEYS.organizationId, org.id)
        localStorage.setItem(AUTH_KEYS.organizations, JSON.stringify([orgToSet]))
        localStorage.setItem(AUTH_KEYS.restaurantInfo, JSON.stringify({ name: orgToSet.display_name || orgToSet.name }))
      }
      router.push('/dashboard')
      return { data: authData, error: null }
    } catch (error) {
      return { data: null, error: error instanceof Error ? error : new Error('Sign up failed') }
    }
  }

  // Phase 1.2: first-login onboarding. Called by the login page when
  // signIn reports needsOnboarding (authenticated account with no
  // profile — e.g. email confirmed on a different device, so no
  // pending name was stored locally). Provisions the caller's own
  // tenant through bootstrap_registration and enters the dashboard.
  const completeOnboarding = async (orgName: string) => {
    try {
      const { data: sessionData } = await supabase.auth.getSession()
      const currentUser = sessionData.session?.user
      if (!currentUser) {
        return { error: new Error('Your session expired. Please sign in again.') }
      }
      const orgId = await provisionOwnTenant(supabase, orgName, currentUser.email ?? '')
      if (typeof window !== 'undefined') {
        localStorage.removeItem(PENDING_ORG_KEY)
      }
      const { data: org, error: orgFetchError } = await supabase
        .from('organizations')
        .select('id, name, display_name')
        .eq('id', orgId)
        .single()
      if (orgFetchError) throw orgFetchError
      const orgToSet: Organization = {
        id: org.id,
        name: org.name,
        display_name: org.display_name ?? org.name
      }
      setUser(currentUser)
      setOrganizations([orgToSet])
      setOrganization(orgToSet)
      if (typeof window !== 'undefined') {
        localStorage.setItem(AUTH_KEYS.userId, currentUser.id)
        localStorage.setItem(AUTH_KEYS.userEmail, currentUser.email ?? '')
        localStorage.setItem(AUTH_KEYS.organizationId, org.id)
        localStorage.setItem(AUTH_KEYS.organizations, JSON.stringify([orgToSet]))
        localStorage.setItem(AUTH_KEYS.restaurantInfo, JSON.stringify({ name: orgToSet.display_name || orgToSet.name }))
      }
      router.push('/dashboard')
      return { error: null }
    } catch (error) {
      return { error: error instanceof Error ? error : new Error('Onboarding failed') }
    }
  }

  const signOut = async () => {
    setUser(null)
    setOrganization(null)
    setOrganizations([])
    setIsSuperAdmin(false)
    clearAuthStorage()
    if (typeof window !== 'undefined') {
      localStorage.removeItem('sb_access_token')
      localStorage.removeItem('sb_refresh_token')
      document.cookie.split(';').forEach(c => {
        const name = c.trim().split('=')[0]
        if (name.startsWith('sb-') || name.includes('supabase') || name.includes('auth')) {
          document.cookie = name + '=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/'
          document.cookie = name + '=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/;domain=' + window.location.hostname
        }
      })
    }
    try {
      await Promise.race([
        supabase.auth.signOut(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000))
      ])
    } catch {
      // ignore
    }
    if (typeof window !== 'undefined' && window.location.pathname !== '/login') window.location.replace('/login')
  }

  const refreshOrganization = async () => {
    if (!user?.id) return
    if (typeof window === 'undefined') return

    const savedOrgId = localStorage.getItem(AUTH_KEYS.organizationId)
    if (!savedOrgId) return

    const { data, error } = await supabase
      .from('organizations')
      .select('id, name')
      .eq('id', savedOrgId)
      .single()

    if (data && !error) {
      setOrganization({
        id: data.id,
        name: data.name,
        display_name: data.name
      })
    }
  }

  const switchOrganization = (orgId: string) => {
    // Persist + reload even when the org is not in the login-time
    // list (e.g. a branch just created); restore re-verifies
    // membership before honoring the stored selection.
    const newOrg = organizations.find(o => o.id === orgId)
    if (newOrg) setOrganization(newOrg)
    if (typeof window !== 'undefined') {
      localStorage.setItem(AUTH_KEYS.organizationId, orgId)
    }
    window.location.reload()
  }

  // Load this user's staff role + profile row for the current org.
  // RLS on `users` allows reading your own row.
  useEffect(() => {
    if (!user?.id || !organization?.id) {
      setRole(null)
      setProfileId(null)
      return
    }
    let cancelled = false
    // Role comes from the membership in THIS organization (an owner
    // in a branch has no users row there, only a membership).
    supabase
      .from('users')
      .select('id, role, organization_id')
      .eq('auth_user_id', user.id)
      .maybeSingle()
      .then(async ({ data }: { data: { id: string; role: string; organization_id: string } | null }) => {
        if (cancelled || !data) return
        setProfileId(data.id)
        if (data.organization_id === organization.id) {
          setRole(data.role ?? null)
          return
        }
        const { data: membership } = await supabase
          .from('user_organizations')
          .select('role')
          .eq('user_id', data.id)
          .eq('organization_id', organization.id)
          .eq('is_active', true)
          .maybeSingle()
        if (!cancelled) setRole(membership?.role ?? null)
      })
    return () => { cancelled = true }
  }, [user?.id, organization?.id, supabase])

  return (
    <AuthContext.Provider
      value={{
        user,
        role,
        profileId,
        organization,
        organizations,
        loading,
        isSuperAdmin,
        signIn,
        signUp,
        completeOnboarding,
        signOut,
        switchOrganization,
        refreshOrganization
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}

export const useAuth = () => {
  const context = useContext(AuthContext)
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider')
  }
  return context
}