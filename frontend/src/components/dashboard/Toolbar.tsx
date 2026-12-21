import { useEffect, useState } from 'react'
import { AlertTriangle, RefreshCw, Monitor, Server, Layers, Network, Trash2 } from 'lucide-react'
import {
  reconcileCachedResults,
  runDashboardCheck,
  selectVisibleResults,
  useDashboardStore,
} from '../../store/dashboardStore'
import { useEnvironments } from '../../hooks/useEnvironments'
import { useSettings } from '../../hooks/useSettings'
import { hasPermission, useSession } from '../RequireAuth'
import { PruneDialog } from './PruneDialog'

export function Toolbar() {
  useSession()
  const source = useDashboardStore((s) => s.selectedSource)
  const environment = useDashboardStore((s) => s.selectedEnvironment)
  const isChecking = useDashboardStore((s) => s.isChecking)
  const autoRefresh = useDashboardStore((s) => s.autoRefresh)
  const autoRefreshInterval = useDashboardStore((s) => s.autoRefreshInterval)
  const setSource = useDashboardStore((s) => s.setSelectedSource)
  const setEnvironment = useDashboardStore((s) => s.setSelectedEnvironment)
  const setAutoRefresh = useDashboardStore((s) => s.setAutoRefresh)
  const setAutoRefreshInterval = useDashboardStore((s) => s.setAutoRefreshInterval)

  const canManageSettings = hasPermission('manage_settings')
  const canScan = hasPermission('scan_containers')

  const { data: settings, isSuccess: settingsLoaded } = useSettings(canManageSettings)
  const portainerEnabled = settings?.portainer?.enabled ?? false
  const agentsConfigured = (settings?.agents?.length ?? 0) > 0
  const pruneEnabled = settings?.prune?.enabled ?? false

  useEffect(() => {
    if (!settingsLoaded) return
    if (source === 'portainer' && !portainerEnabled) {
      setSource('local')
    } else if (source === 'agents' && !agentsConfigured) {
      setSource('local')
    } else if (source === 'all' && !portainerEnabled && !agentsConfigured) {
      setSource('local')
    }
  }, [settingsLoaded, source, portainerEnabled, agentsConfigured, setSource])

  const [showPrune, setShowPrune] = useState(false)

  useEffect(() => {
    let cancelled = false
    if (useDashboardStore.getState().hasHydratedResults) return
    void (async () => {
      try {
        const cached = await reconcileCachedResults()
        if (cancelled) return
        if (cached.length === 0 && canScan) {
          await runDashboardCheck({ canScan: true }).catch(() => {})
        }
      } catch {
        if (cancelled) return
        if (canScan) {
          await runDashboardCheck({ canScan: true }).catch(() => {})
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [canScan])

  const showPortainerEnvs = source === 'portainer' || source === 'all'
  const { data: envData } = useEnvironments(canManageSettings && showPortainerEnvs && portainerEnabled)
  const environments = envData?.environments ?? []

  const handleSelectSource = (nextSource: 'local' | 'portainer' | 'agents' | 'all') => {
    setSource(nextSource)
    if (!canScan) return
    const current = useDashboardStore.getState()
    const visible = selectVisibleResults(current.results, nextSource, current.selectedEnvironment)
    if (visible.length === 0) {
      void runDashboardCheck({ source: nextSource, canScan: true }).catch(() => {})
    }
  }

  const handleSelectEnvironment = (nextEnv: string | null) => {
    setEnvironment(nextEnv)
    if (!canScan) return
    const current = useDashboardStore.getState()
    const visible = selectVisibleResults(current.results, current.selectedSource, nextEnv)
    if (visible.length === 0) {
      void runDashboardCheck({ environment: nextEnv, canScan: true }).catch(() => {})
    }
  }

  const sources: ('local' | 'portainer' | 'agents' | 'all')[] = [
    'local',
    ...(portainerEnabled ? (['portainer'] as const) : []),
    ...(agentsConfigured ? (['agents'] as const) : []),
    ...(portainerEnabled || agentsConfigured ? (['all'] as const) : []),
  ]

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        <button
          data-tour="scan-button"
          onClick={() => {
            void runDashboardCheck({ canScan }).catch(() => {})
          }}
          disabled={isChecking}
          className="inline-flex items-center gap-2 rounded-lg bg-[var(--color-primary)] px-4 py-2 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          <RefreshCw size={16} className={isChecking ? 'animate-spin' : ''} />
          {isChecking ? 'Checking...' : 'Refresh'}
        </button>

        <div data-tour="auto-refresh" className="flex items-center gap-2 text-xs text-[var(--color-text-muted)]">
          <span>Auto:</span>
          <button
            type="button"
            onClick={() => setAutoRefresh(!autoRefresh)}
            className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${
              autoRefresh ? 'bg-[var(--color-primary)]' : 'bg-[var(--color-border-strong)]'
            }`}
          >
            <span
              className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                autoRefresh ? 'translate-x-[18px]' : 'translate-x-[3px]'
              }`}
            />
          </button>
          {autoRefresh && (
            <select
              value={autoRefreshInterval}
              onChange={(e) => setAutoRefreshInterval(Number(e.target.value))}
              className="rounded border border-[var(--color-border)] bg-[var(--color-bg-input)] px-1 py-0.5 text-xs text-[var(--color-text-primary)]"
            >
              <option value={60}>1m</option>
              <option value={120}>2m</option>
              <option value={300}>5m</option>
              <option value={600}>10m</option>
            </select>
          )}
        </div>

        <div data-tour="source-selector" className="flex items-center rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-input)]">
          {sources.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => handleSelectSource(s)}
              className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium transition-colors first:rounded-l-lg last:rounded-r-lg ${
                source === s
                  ? 'bg-[var(--color-primary)]/10 text-[var(--color-primary)]'
                  : 'text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)]'
              }`}
            >
              {s === 'local' && <Monitor size={14} />}
              {s === 'portainer' && <Server size={14} />}
              {s === 'agents' && <Network size={14} />}
              {s === 'all' && <Layers size={14} />}
              {s.charAt(0).toUpperCase() + s.slice(1)}
            </button>
          ))}
        </div>

        {showPortainerEnvs && environments.length > 0 && (
          <select
            value={environment ?? ''}
            onChange={(e) => handleSelectEnvironment(e.target.value || null)}
            className="rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-input)] px-3 py-1.5 text-xs text-[var(--color-text-primary)]"
          >
            <option value="">All environments</option>
            {environments.map((env) => (
              <option key={env.id} value={String(env.id)}>
                {env.name}
              </option>
            ))}
          </select>
        )}

        {hasPermission('prune_images') && pruneEnabled && (
          <button
            type="button"
            onClick={() => setShowPrune(true)}
            className="inline-flex items-center gap-2 rounded-lg border border-[var(--color-border)] px-3 py-1.5 text-xs font-medium text-[var(--color-text-muted)] hover:bg-[var(--color-border)] hover:text-[var(--color-text-primary)] transition-colors"
            title="Prune dangling or unused images"
          >
            <Trash2 size={14} />
            Prune images
          </button>
        )}

        <PruneDialog open={showPrune} onClose={() => setShowPrune(false)} />
      </div>

      {showPortainerEnvs && envData?.error && (
        <div className="flex items-center gap-2 rounded-lg border border-yellow-500/30 bg-yellow-500/10 px-3 py-2 text-xs text-yellow-300">
          <AlertTriangle size={14} className="shrink-0 text-yellow-400" />
          <span>Portainer environments unavailable: {envData.error}</span>
        </div>
      )}
    </div>
  )
}
