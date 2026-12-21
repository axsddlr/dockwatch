import { type ReactNode, useEffect, useState } from 'react'
import { NavLink, useNavigate } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import {
  LayoutGrid,
  Settings,
  Users,
  Menu,
  X,
  LogOut,
  HelpCircle,
  Sun,
  Moon,
} from 'lucide-react'
import { api } from '../../api/client'
import { clearSession, hasPermission, useSession } from '../RequireAuth'
import { OnboardingTour } from '../onboarding/OnboardingTour'
import { getTheme, setTheme } from '../../lib/theme'
import { resetDashboardStore } from '../../store/dashboardStore'

export function AppShell({ children }: { children: ReactNode }) {
  useSession()
  const queryClient = useQueryClient()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [version, setVersion] = useState('')
  const [theme, setThemeState] = useState(getTheme)
  const navigate = useNavigate()

  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark'
    setTheme(next)
    setThemeState(next)
  }

  useEffect(() => {
    let cancelled = false
    api
      .version()
      .then((d) => {
        if (!cancelled) setVersion(d?.version ?? '')
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  const handleLogout = async () => {
    try {
      await api.auth.logout()
    } catch {
      /* proceed with local cleanup even if server logout fails */
    } finally {
      clearSession()
      resetDashboardStore()
      queryClient.clear()
      navigate('/login', { replace: true })
    }
  }

  const navItems: { label: string; path: string; icon: typeof LayoutGrid; tour?: string }[] = [
    { label: 'Dashboard', path: '/', icon: LayoutGrid },
  ]

  if (hasPermission('manage_settings')) {
    navItems.push({ label: 'Settings', path: '/settings', icon: Settings, tour: 'nav-settings' })
  }
  if (hasPermission('manage_users')) {
    navItems.push({ label: 'Users', path: '/users', icon: Users, tour: 'nav-users' })
  }

  return (
    <div className="min-h-screen flex flex-col">
      <OnboardingTour />
      <header className="sticky top-0 z-40 border-b border-[var(--color-border)] bg-[var(--color-bg-panel)]/95 backdrop-blur supports-[backdrop-filter]:bg-[var(--color-bg-panel)]/80">
        <div className="mx-auto flex h-12 max-w-[1260px] items-center justify-between px-4">
          <div className="flex items-center gap-3">
            <button
              onClick={() => setDrawerOpen(!drawerOpen)}
              className="rounded-lg p-1.5 text-[var(--color-primary)] hover:bg-[var(--color-border)] transition-colors lg:hidden"
            >
              {drawerOpen ? <X size={20} /> : <Menu size={20} />}
            </button>
            <button
              onClick={() => navigate('/')}
              className="flex items-center gap-2 text-lg font-semibold tracking-tight text-[var(--color-primary)]"
            >
              <img src="/favicon.svg" alt="" width={20} height={20} />
              dockwatch
            </button>
          </div>
          <div className="flex items-center gap-3">
            {version && <span className="text-xs text-[var(--color-text-muted)]">v{version}</span>}
            <button
              onClick={toggleTheme}
              title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              className="rounded-lg p-1.5 text-[var(--color-text-muted)] hover:bg-[var(--color-border)] hover:text-[var(--color-text-primary)] transition-colors"
            >
              {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            </button>
            <button
              onClick={() => window.dispatchEvent(new CustomEvent('dockwatch:restart-tour'))}
              title="Replay guided tour"
              className="rounded-lg p-1.5 text-[var(--color-text-muted)] hover:bg-[var(--color-border)] hover:text-[var(--color-text-primary)] transition-colors"
            >
              <HelpCircle size={16} />
            </button>
            <button
              onClick={handleLogout}
              title="Log out"
              className="rounded-lg p-1.5 text-[var(--color-text-muted)] hover:bg-[var(--color-border)] hover:text-[var(--color-text-primary)] transition-colors"
            >
              <LogOut size={16} />
            </button>
          </div>
        </div>
      </header>

      <div className="mx-auto flex w-full max-w-[1260px] flex-1">
        <aside
          className={`fixed inset-y-0 left-0 z-30 w-56 transform border-r border-[var(--color-border)] bg-[var(--color-bg-panel)] pt-12 transition-transform duration-200 ease-in-out lg:sticky lg:block lg:translate-x-0 ${
            drawerOpen ? 'translate-x-0' : '-translate-x-full'
          }`}
        >
          <nav className="flex flex-col gap-1 p-4 pt-6">
            {navItems.map((item) => (
              <NavLink
                key={item.path}
                to={item.path}
                end={item.path === '/'}
                data-tour={item.tour}
                onClick={() => setDrawerOpen(false)}
                className={({ isActive }) =>
                  `flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                    isActive
                      ? 'bg-[var(--color-primary)]/10 text-[var(--color-primary)]'
                      : 'text-[var(--color-text-muted)] hover:bg-[var(--color-border)] hover:text-[var(--color-text-primary)]'
                  }`
                }
              >
                <item.icon size={18} />
                {item.label}
              </NavLink>
            ))}
          </nav>
        </aside>

        {drawerOpen && (
          <div
            className="fixed inset-0 z-20 bg-black/50 lg:hidden"
            onClick={() => setDrawerOpen(false)}
          />
        )}

        <main className="flex-1 min-w-0 px-4 py-6 lg:px-8">
          {children}
        </main>
      </div>
    </div>
  )
}
