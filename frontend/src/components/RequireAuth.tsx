import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { api, ApiError } from '../api/client'
import { resetDashboardStore } from '../store/dashboardStore'
import type { SessionUser } from '../types'

let _session: SessionUser | null = null
const _listeners = new Set<() => void>()

function notifySessionListeners() {
  for (const listener of _listeners) listener()
}

export function setSession(session: SessionUser | null): void {
  _session = session
  notifySessionListeners()
}

export function clearSession(): void {
  setSession(null)
}

export function getSession(): SessionUser | null {
  return _session
}

export function useSession(): SessionUser | null {
  return useSyncExternalStore(
    (listener) => {
      _listeners.add(listener)
      return () => _listeners.delete(listener)
    },
    () => _session,
    () => null,
  )
}

export function hasPermission(permission: string): boolean {
  return _session?.permissions?.includes(permission) ?? false
}

export function NoAccess({ permission }: { permission: string }) {
  return (
    <div className="flex items-center justify-center py-16 text-sm text-[var(--color-text-muted)]">
      You don&apos;t have access to this page (requires {permission.replace('_', ' ')}).
    </div>
  )
}

export function RequireAuth({ children }: { children: ReactNode }) {
  const navigate = useNavigate()
  const location = useLocation()
  const queryClient = useQueryClient()
  const [checked, setChecked] = useState(false)
  const [sessionError, setSessionError] = useState<string | null>(null)
  const locationRef = useRef(location)

  useEffect(() => {
    locationRef.current = location
  }, [location])

  const redirectToLogin = useCallback(() => {
    clearSession()
    resetDashboardStore()
    queryClient.clear()
    setChecked(false)
    const current = locationRef.current
    const next = encodeURIComponent(current.pathname + current.search)
    navigate(`/login?next=${next}`, { replace: true })
  }, [navigate, queryClient])

  const verifySession = useCallback(
    (isCancelled: () => boolean) => {
      setSessionError(null)
      api.auth
        .session()
        .then((res) => {
          if (isCancelled()) return
          if (!res.authenticated) {
            redirectToLogin()
          } else {
            setSession(res)
            setChecked(true)
          }
        })
        .catch((err: unknown) => {
          if (isCancelled()) return
          if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
            redirectToLogin()
            return
          }
          setSessionError(
            err instanceof Error ? err.message : 'Could not connect to Dockwatch server.',
          )
        })
    },
    [redirectToLogin],
  )

  useEffect(() => {
    let cancelled = false
    verifySession(() => cancelled)

    window.addEventListener('dockwatch:unauthorized', redirectToLogin)
    return () => {
      cancelled = true
      window.removeEventListener('dockwatch:unauthorized', redirectToLogin)
    }
  }, [redirectToLogin, verifySession])

  if (sessionError) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[var(--color-bg-page)] px-4">
        <div className="w-full max-w-md rounded-xl border border-red-500/30 bg-[var(--color-bg-panel)] p-6 text-sm">
          <p className="font-semibold text-[var(--color-text-primary)]">
            Unable to verify your session
          </p>
          <p className="mt-1 text-xs text-red-400">{sessionError}</p>
          <button
            onClick={() => verifySession(() => false)}
            className="mt-4 rounded-lg bg-[var(--color-primary)] px-4 py-2 text-xs font-medium text-white hover:opacity-90"
          >
            Retry connection
          </button>
        </div>
      </div>
    )
  }

  if (!checked) return null
  return <>{children}</>
}
