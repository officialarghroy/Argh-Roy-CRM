import { useEffect, useState } from 'react'
import { Navigate, useLocation, useSearchParams } from 'react-router-dom'
import type { OAuthAuthorizationDetails } from '@supabase/supabase-js'
import { useAuth } from '@/contexts/AuthContext'
import { supabase } from '@/lib/supabase'
import { Button } from '@/components/ui/Button'
import { GlassPanel } from '@/components/ui/GlassPanel'
import { AppLogo } from '@/components/ui/AppLogo'

/**
 * Consent screen for Supabase Auth's OAuth 2.1 server. Apps like the Gemini
 * connector send the user here (Authentication → OAuth Server → Authorization Path).
 */
export function OAuthConsent() {
  const { user, loading } = useAuth()
  const location = useLocation()
  const [params] = useSearchParams()
  const authorizationId = params.get('authorization_id')
  const [details, setDetails] = useState<OAuthAuthorizationDetails | null>(null)
  const [error, setError] = useState('')
  const [working, setWorking] = useState(false)

  useEffect(() => {
    if (!user || !authorizationId) return
    let cancelled = false
    supabase.auth.oauth.getAuthorizationDetails(authorizationId).then(({ data, error }) => {
      if (cancelled) return
      if (error || !data) {
        setError(error?.message ?? 'This sign-in request was not found or has expired. Start again from the app that sent you here.')
        return
      }
      if ('authorization_id' in data) setDetails(data)
      else window.location.replace(data.redirect_url)
    })
    return () => { cancelled = true }
  }, [user, authorizationId])

  if (loading) {
    return <div className="min-h-screen flex items-center justify-center text-muted">Loading...</div>
  }
  if (!user) {
    const next = `${location.pathname}${location.search}`
    return <Navigate to={`/login?next=${encodeURIComponent(next)}`} replace />
  }

  const decide = async (approve: boolean) => {
    if (!authorizationId) return
    setWorking(true)
    setError('')
    const { data, error } = approve
      ? await supabase.auth.oauth.approveAuthorization(authorizationId, { skipBrowserRedirect: true })
      : await supabase.auth.oauth.denyAuthorization(authorizationId, { skipBrowserRedirect: true })
    if (error || !data?.redirect_url) {
      setWorking(false)
      setError(error?.message ?? 'Something went wrong. Try again.')
      return
    }
    window.location.replace(data.redirect_url)
  }

  const appName = details?.client.name || 'An app'
  const scopes = (details?.scope ?? '').split(' ').filter(Boolean)

  return (
    <div className="relative min-h-screen flex items-center justify-center p-4">
      <div className="app-ambient" aria-hidden />
      <GlassPanel title="Allow access?" className="relative z-10 w-full max-w-md" bodyClassName="p-5 space-y-4">
        <div className="flex items-center gap-3">
          <AppLogo />
        </div>
        {!authorizationId && <p className="text-sm text-danger">This link is missing its authorization request.</p>}
        {error && <p className="text-sm text-danger">{error}</p>}
        {!details && !error && authorizationId && <p className="text-sm text-muted">Loading request…</p>}
        {details && (
          <>
            <p className="text-sm text-foreground">
              <strong>{appName}</strong> wants to use your Builder account
              {details.user?.email ? <> (<span className="text-muted">{details.user.email}</span>)</> : null}.
            </p>
            <ul className="list-disc pl-5 text-sm text-muted space-y-1">
              <li>See, add, change, complete and delete your tasks</li>
              <li>See and tick off your daily checklist</li>
              {scopes.length > 0 && <li>Read your basic profile ({scopes.join(', ')})</li>}
            </ul>
            <p className="text-xs text-muted">
              It will be sent back to <span className="break-all">{details.redirect_uri}</span>. Only allow apps you set up yourself.
            </p>
            <div className="flex gap-3 pt-1">
              <Button variant="secondary" className="flex-1" disabled={working} onClick={() => void decide(false)}>
                Deny
              </Button>
              <Button className="flex-1" disabled={working} onClick={() => void decide(true)}>
                Allow
              </Button>
            </div>
          </>
        )}
      </GlassPanel>
    </div>
  )
}
