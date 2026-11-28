import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react'
import type { User, Session } from '@supabase/supabase-js'
import { supabase, isSupabaseConfigured } from '@/lib/supabase'
import type { Profile } from '@/types/database'
import { DEFAULT_SIDEBAR_PREFS } from '@/types/database'
import {
  isAdmin,
  isCollaborator,
  hasFullAccess,
  canAccessCalendar,
  canUseGoogleSync,
} from '@/lib/roles'

interface AuthContextValue {
  user: User | null
  session: Session | null
  profile: Profile | null
  loading: boolean
  isAdmin: boolean
  isCollaborator: boolean
  hasFullAccess: boolean
  canAccessCalendar: boolean
  googleSyncEnabled: boolean
  signIn: (email: string, password: string) => Promise<{ error: string | null }>
  signUp: (email: string, password: string, displayName?: string) => Promise<{
    error: string | null
    needsEmailConfirmation?: boolean
  }>
  signOut: () => Promise<void>
  refreshProfile: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [session, setSession] = useState<Session | null>(null)
  const [profile, setProfile] = useState<Profile | null>(null)
  const [loading, setLoading] = useState(true)

  const fetchProfile = async (userId: string) => {
    if (!isSupabaseConfigured) return
    const { data } = await supabase
      .from('profiles')
      .select('*')
      .eq('id', userId)
      .single()

    if (data) {
      setProfile({
        ...data,
        role: data.role === 'collaborator' ? 'collaborator' : 'admin',
        calendar_access: data.calendar_access !== false,
        google_sync_enabled: data.google_sync_enabled !== false,
        full_access: data.full_access === true,
        sidebar_prefs: { ...DEFAULT_SIDEBAR_PREFS, ...data.sidebar_prefs },
      })
    }
  }

  const refreshProfile = async () => {
    if (user) await fetchProfile(user.id)
  }

  useEffect(() => {
    if (!isSupabaseConfigured) {
      setLoading(false)
      return
    }

    let cancelled = false
    let lastProfileUserId: string | null = null

    const loadProfile = (userId: string) => {
      lastProfileUserId = userId
      fetchProfile(userId)
        .catch((error) => console.warn('[Auth] Failed to load profile:', error))
        .finally(() => {
          if (!cancelled) setLoading(false)
        })
    }

    // Safety net: never leave the app stuck on "Loading..." if the network
    // or a token refresh hangs on a cold PWA start.
    const fallback = window.setTimeout(() => {
      if (!cancelled) setLoading(false)
    }, 8000)

    // IMPORTANT: this callback must stay synchronous and must not await other
    // Supabase calls. Supabase holds an auth lock while it runs, so awaiting a
    // query here deadlocks when a stale token is refreshed on app launch
    // (the "stuck on Loading until reopened" bug). Defer the work instead.
    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      (event, s) => {
        if (cancelled) return
        setSession(s)
        setUser(s?.user ?? null)
        if (s?.user) {
          // Token refreshes don't change the profile; skip refetching it.
          if (event === 'TOKEN_REFRESHED' && lastProfileUserId === s.user.id) return
          const userId = s.user.id
          window.setTimeout(() => loadProfile(userId), 0)
        } else {
          lastProfileUserId = null
          setProfile(null)
          setLoading(false)
        }
      }
    )

    return () => {
      cancelled = true
      window.clearTimeout(fallback)
      subscription.unsubscribe()
    }
  }, [])

  const signIn = async (email: string, password: string) => {
    const { error } = await supabase.auth.signInWithPassword({ email, password })
    return { error: error?.message ?? null }
  }

  const signUp = async (email: string, password: string, displayName?: string) => {
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: { data: { display_name: displayName } },
    })
    if (error) return { error: error.message }

    const needsEmailConfirmation = !data.session && !!data.user
    return { error: null, needsEmailConfirmation }
  }

  const signOut = async () => {
    await supabase.auth.signOut()
    setProfile(null)
  }

  return (
    <AuthContext.Provider
      value={{
        user,
        session,
        profile,
        loading,
        isAdmin: isAdmin(profile),
        isCollaborator: isCollaborator(profile),
        hasFullAccess: hasFullAccess(profile),
        canAccessCalendar: canAccessCalendar(profile),
        googleSyncEnabled: canUseGoogleSync(profile),
        signIn,
        signUp,
        signOut,
        refreshProfile,
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
