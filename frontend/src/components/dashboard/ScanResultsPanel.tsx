import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { AlertTriangle, RefreshCw, ShieldAlert, ShieldCheck, ExternalLink, X, Skull } from 'lucide-react'
import { api, ApiError } from '../../api/client'
import { useDashboardStore } from '../../store/dashboardStore'
import type { TrivyScanResult, TrivyFinding } from '../../types'

const SEVERITY_ICON: Record<string, typeof Skull> = {
  CRITICAL: Skull,
  HIGH: AlertTriangle,
  MEDIUM: ShieldAlert,
  LOW: ShieldCheck,
}

const SEVERITY_COLOR: Record<string, string> = {
  CRITICAL: 'text-red-400 bg-red-400/10 border-red-400/30',
  HIGH: 'text-orange-400 bg-orange-400/10 border-orange-400/30',
  MEDIUM: 'text-yellow-400 bg-yellow-400/10 border-yellow-400/30',
  LOW: 'text-blue-400 bg-blue-400/10 border-blue-400/30',
}

function FindingRow({ f }: { f: TrivyFinding }) {
  const Icon = SEVERITY_ICON[f.severity] || ShieldCheck

  return (
    <div className="flex items-start gap-3 border-b border-[var(--color-border)] px-4 py-2.5 text-xs last:border-b-0">
      <span className={`inline-flex items-center gap-1 rounded border px-1.5 py-px text-[10px] font-semibold flex-shrink-0 ${SEVERITY_COLOR[f.severity] || 'text-zinc-400 bg-zinc-400/10 border-zinc-400/30'}`}>
        <Icon size={10} />
        {f.severity}
      </span>
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="font-medium text-[var(--color-text-primary)]">{f.title || f.vulnerability_id}</div>
        <div className="text-[var(--color-text-muted)]">
          {f.pkg_name} {f.installed_version}
          {f.fixed_version && (
            <span className="text-green-400"> &rarr; {f.fixed_version}</span>
          )}
        </div>
        <div className="flex items-center gap-2 text-[var(--color-text-dim)]">
          {f.vulnerability_id && <span className="font-mono">{f.vulnerability_id}</span>}
          {f.primary_url && (
            <a
              href={f.primary_url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-0.5 text-[var(--color-primary)] hover:underline"
            >
              <ExternalLink size={10} />
              Details
            </a>
          )}
        </div>
      </div>
    </div>
  )
}

export function ScanResultsPanel({
  result,
  name,
  onClose,
}: {
  result: TrivyScanResult
  name: string
  onClose: () => void
}) {
  const [activeSeverity, setActiveSeverity] = useState<string | null>(null)
  const [rescanError, setRescanError] = useState<string | null>(null)
  const setScanResult = useDashboardStore((s) => s.setScanResult)
  const setScanning = useDashboardStore((s) => s.setScanning)

  const rescanMutation = useMutation({
    mutationFn: async () => {
      await api.containers.invalidateScan(name).catch((e) => {
        if (e instanceof ApiError && e.status === 404) return
        throw e
      })
      return api.containers.scan(name)
    },
    onMutate: () => {
      setRescanError(null)
      setScanning(name, true)
    },
    onSuccess: (data) => {
      setScanning(name, false)
      setScanResult(name, data.result)
    },
    onError: (e: Error) => {
      setScanning(name, false)
      setRescanError(e.message)
    },
  })

  if (result.error) {
    return (
      <div className="border-t border-[var(--color-border)] bg-[var(--color-bg-panel-alt)] px-4 py-3">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-2 text-xs font-medium text-[var(--color-text-muted)]">
            <ShieldAlert size={14} className="text-red-400" />
            Scan: {name}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => rescanMutation.mutate()}
              disabled={rescanMutation.isPending}
              className="inline-flex items-center gap-1 rounded border border-[var(--color-border)] px-2 py-0.5 text-[11px] font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-border)] transition-colors disabled:opacity-50"
            >
              <RefreshCw size={11} className={rescanMutation.isPending ? 'animate-spin' : ''} />
              Rescan
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded p-0.5 text-[var(--color-text-dim)] hover:text-[var(--color-text-primary)]"
            >
              <X size={14} />
            </button>
          </div>
        </div>
        <p className="text-xs text-red-400">{rescanError ?? result.error}</p>
      </div>
    )
  }

  const bars = [
    { label: 'CRITICAL', count: result.critical_count, color: 'bg-red-500' },
    { label: 'HIGH', count: result.high_count, color: 'bg-orange-500' },
    { label: 'MEDIUM', count: result.medium_count, color: 'bg-yellow-500' },
    { label: 'LOW', count: result.low_count, color: 'bg-blue-500' },
    { label: 'UNKNOWN', count: result.unknown_count, color: 'bg-gray-500' },
  ]
  const maxCount = Math.max(...bars.map((b) => b.count), 1)
  const filtered = activeSeverity
    ? result.findings.filter((f) => f.severity === activeSeverity)
    : result.findings

  return (
    <div className="border-t border-[var(--color-border)] bg-[var(--color-bg-panel-alt)]">
      <div className="flex items-center justify-between px-4 py-2.5">
        <div className="flex items-center gap-2 text-xs font-medium text-[var(--color-text-muted)]">
          <ShieldAlert size={14} className="text-purple-400" />
          Trivy scan: {name}
          <span className="text-[var(--color-text-dim)]">
            ({result.total_count} vulns)
          </span>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => rescanMutation.mutate()}
            disabled={rescanMutation.isPending}
            className="inline-flex items-center gap-1 rounded border border-[var(--color-border)] px-2 py-0.5 text-[11px] font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-border)] transition-colors disabled:opacity-50"
          >
            <RefreshCw size={11} className={rescanMutation.isPending ? 'animate-spin' : ''} />
            Rescan
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-0.5 text-[var(--color-text-dim)] hover:text-[var(--color-text-primary)]"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {rescanError && <p className="px-4 pb-2 text-xs text-red-400">{rescanError}</p>}

      <div className="flex gap-1 px-4 pb-2.5">
        {bars.map((b) => {
          const isActive = activeSeverity === b.label
          return (
            <button
              key={b.label}
              type="button"
              title={`${b.label}: ${b.count}`}
              onClick={() => setActiveSeverity(isActive ? null : b.label)}
              disabled={b.count === 0}
              className={`flex-1 rounded px-0.5 py-0.5 transition-colors ${
                isActive ? 'bg-[var(--color-border)]' : 'hover:bg-[var(--color-border)]/50'
              } disabled:cursor-not-allowed disabled:opacity-50`}
            >
              <div className="text-center text-[10px] font-semibold text-[var(--color-text-dim)] mb-0.5">
                {b.count}
              </div>
              <div className="h-1 rounded-full bg-[var(--color-border)] overflow-hidden">
                <div
                  className={`h-full rounded-full ${b.color} transition-all`}
                  style={{ width: `${(b.count / maxCount) * 100}%` }}
                />
              </div>
            </button>
          )
        })}
      </div>

      <div className="max-h-64 overflow-y-auto border-t border-[var(--color-border)]">
        {result.findings.length === 0 ? (
          <p className="px-4 py-4 text-xs text-green-400">
            <ShieldCheck size={14} className="inline mr-1" />
            No vulnerabilities found.
          </p>
        ) : filtered.length === 0 ? (
          <p className="px-4 py-4 text-xs text-[var(--color-text-dim)]">
            No {activeSeverity?.toLowerCase()} severity findings.
          </p>
        ) : (
          filtered.map((f, i) => <FindingRow key={`${f.vulnerability_id}-${i}`} f={f} />)
        )}
      </div>
    </div>
  )
}
