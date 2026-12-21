import { useEffect } from 'react'
import { AlertTriangle, X } from 'lucide-react'
import { runDashboardCheck, useDashboardStore } from '../store/dashboardStore'
import { useWebSocket } from '../hooks/useWebSocket'
import { hasPermission } from '../components/RequireAuth'
import { StatCards } from '../components/dashboard/StatCards'
import { Toolbar } from '../components/dashboard/Toolbar'
import { FilterBar } from '../components/dashboard/FilterBar'
import { ContainerTable } from '../components/dashboard/ContainerTable'
import { ConnectionStatus } from '../components/dashboard/ConnectionStatus'

export function DashboardPage() {
  useWebSocket()
  const autoRefresh = useDashboardStore((s) => s.autoRefresh)
  const autoRefreshInterval = useDashboardStore((s) => s.autoRefreshInterval)
  const source = useDashboardStore((s) => s.selectedSource)
  const environment = useDashboardStore((s) => s.selectedEnvironment)
  const checkError = useDashboardStore((s) => s.checkError)
  const setCheckError = useDashboardStore((s) => s.setCheckError)

  useEffect(() => {
    if (!autoRefresh) return
    const timer = setInterval(() => {
      if (useDashboardStore.getState().isChecking) return
      void runDashboardCheck({
        source,
        environment,
        canScan: hasPermission('scan_containers'),
        silentConflict: true,
      }).catch(() => {})
    }, autoRefreshInterval * 1000)
    return () => clearInterval(timer)
  }, [autoRefresh, autoRefreshInterval, source, environment])

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-semibold text-[var(--color-text-primary)]">Dashboard</h1>
        <ConnectionStatus />
      </div>

      {checkError && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs text-red-400">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle size={14} className="shrink-0" />
            <span className="break-words">{checkError}</span>
          </div>
          <button
            type="button"
            onClick={() => setCheckError(null)}
            className="rounded p-1 text-red-300 hover:bg-red-500/20"
            title="Dismiss error"
          >
            <X size={14} />
          </button>
        </div>
      )}

      <StatCards />

      <div className="flex flex-col gap-3">
        <Toolbar />
        <FilterBar />
      </div>

      <ContainerTable />
    </div>
  )
}
