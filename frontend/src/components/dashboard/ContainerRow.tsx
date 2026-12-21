import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  History,
  HeartPulse,
  ImageOff,
  Info,
  Pin,
  PinOff,
  PowerCircle,
  RefreshCw,
  Rocket,
  ScrollText,
  Trash2,
  X,
  Zap,
  ZapOff,
} from 'lucide-react'
import { api, ApiError } from '../../api/client'
import { useSettings } from '../../hooks/useSettings'
import { hasPermission } from '../RequireAuth'
import {
  refreshDashboardResults,
  runDashboardCheck,
  useDashboardStore,
} from '../../store/dashboardStore'
import { deriveStatus, STATUS_CONFIG, BUMP_COLORS, type UpdateResult } from '../../types'
import { UpdateDialog } from './UpdateDialog'
import { ScanButton } from './ScanButton'
import { ScanResultsPanel } from './ScanResultsPanel'
import { HistoryPanel } from './HistoryPanel'
import { LogsPanel } from './LogsPanel'
import { ActionMenu, ActionMenuItem } from './ActionMenu'
import { ConfirmActionDialog } from './ConfirmActionDialog'

interface ContainerRowProps {
  result: UpdateResult
}

type ConfirmActionKind = 'restart' | 'delete_image' | 'delete_container'

export function ContainerRow({ result }: ContainerRowProps) {
  const queryClient = useQueryClient()
  const status = deriveStatus(result)
  const cfg = STATUS_CONFIG[status]
  const [showUpdate, setShowUpdate] = useState(false)
  const [showHistory, setShowHistory] = useState(false)
  const [showLogs, setShowLogs] = useState(false)
  const [notice, setNotice] = useState<{ text: string; tone: 'success' | 'error' } | null>(null)
  const [confirmAction, setConfirmAction] = useState<ConfirmActionKind | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [forceDeleteContainer, setForceDeleteContainer] = useState(false)
  const [forceDeleteImage, setForceDeleteImage] = useState(false)
  const [autoUpdateOverride, setAutoUpdateOverride] = useState<boolean | null>(null)

  const containerName = result.container_info.name
  const source = result.container_info.source
  const isChecking = useDashboardStore((s) => s.isChecking)
  const scanResult = useDashboardStore((s) => s.scannedContainers[containerName])
  const expandedScan = useDashboardStore((s) => s.expandedScan)
  const setExpandedScan = useDashboardStore((s) => s.setExpandedScan)
  const clearScanResult = useDashboardStore((s) => s.clearScanResult)
  const removeContainerResult = useDashboardStore((s) => s.removeContainerResult)
  const isScanOpen = expandedScan === containerName

  const canManageSettings = hasPermission('manage_settings')

  const applyPinState = (pinned: boolean) => {
    const store = useDashboardStore.getState()
    store.setResults(
      store.results.map((r) =>
        r.container_info.name === containerName
          ? {
              ...r,
              status: pinned ? 'PINNED' : null,
              container_info: { ...r.container_info, pinned_override: pinned },
            }
          : r,
      ),
    )
  }

  const pinMutation = useMutation({
    mutationFn: () =>
      status === 'PINNED'
        ? api.containers.unpin(containerName)
        : api.containers.pin(containerName),
    onSuccess: (data) => {
      setNotice(null)
      applyPinState(data.pinned.includes(containerName))
    },
    onError: (e: Error) => {
      if (e instanceof ApiError && e.status === 404 && status === 'PINNED') {
        applyPinState(false)
        return
      }
      setNotice({ text: e.message, tone: 'error' })
    },
  })

  const settingsQuery = useSettings(canManageSettings)
  const isAutoUpdate =
    autoUpdateOverride ?? Boolean(settingsQuery.data?.auto_update.includes(containerName))

  const autoUpdateMutation = useMutation({
    mutationFn: () =>
      isAutoUpdate
        ? api.containers.disableAutoUpdate(containerName)
        : api.containers.enableAutoUpdate(containerName),
    onSuccess: (data) => {
      setNotice(null)
      setAutoUpdateOverride(data.auto_update.includes(containerName))
      if (canManageSettings) {
        queryClient.invalidateQueries({ queryKey: ['settings'] })
      }
    },
    onError: (e: Error) => {
      if (e instanceof ApiError && e.status === 404 && isAutoUpdate) {
        setAutoUpdateOverride(false)
        if (canManageSettings) {
          queryClient.invalidateQueries({ queryKey: ['settings'] })
        }
        return
      }
      setNotice({ text: e.message, tone: 'error' })
    },
  })

  const singleCheckMutation = useMutation({
    mutationFn: () => {
      const checkSource = source === 'agent' ? 'agents' : source
      const checkEnv = source === 'portainer' ? result.container_info.environment_id : null
      return runDashboardCheck({
        source: checkSource,
        environment: checkEnv,
        canScan: true,
      })
    },
    onSuccess: (data) => {
      setNotice({
        text: data.length > 0 ? 'Check completed.' : 'No containers returned.',
        tone: 'success',
      })
    },
    onError: (e: Error) => {
      setNotice({ text: e.message, tone: 'error' })
    },
  })

  const restartMutation = useMutation({
    mutationFn: () => api.containers.restart(containerName),
    onSuccess: (data) => {
      setActionError(null)
      setConfirmAction(null)
      setNotice({ text: data.plan.message, tone: 'success' })
      queryClient.invalidateQueries({ queryKey: ['containerHistory', containerName] })
      queryClient.invalidateQueries({ queryKey: ['containerLogs', containerName] })
      void refreshDashboardResults()
    },
    onError: (e: Error) => setActionError(e.message),
  })

  const deleteContainerMutation = useMutation({
    mutationFn: (force: boolean) => api.containers.deleteContainer(containerName, force),
    onSuccess: () => {
      setActionError(null)
      setConfirmAction(null)
      removeContainerResult(containerName, source, result.container_info.environment_id)
      void refreshDashboardResults()
    },
    onError: (e: Error) => setActionError(e.message),
  })

  const deleteImageMutation = useMutation({
    mutationFn: (force: boolean) => api.containers.deleteImage(containerName, force),
    onSuccess: () => {
      setActionError(null)
      setConfirmAction(null)
      clearScanResult(containerName)
      queryClient.invalidateQueries({ queryKey: ['containerHistory', containerName] })
      setNotice({ text: 'Image deleted.', tone: 'success' })
    },
    onError: (e: Error) => setActionError(e.message),
  })

  const openConfirm = (kind: ConfirmActionKind) => {
    setActionError(null)
    if (kind === 'delete_container') setForceDeleteContainer(false)
    if (kind === 'delete_image') setForceDeleteImage(false)
    setConfirmAction(kind)
  }

  const bump = result.version_diff?.bump_type
  const canUpdate = hasPermission('update_containers')
  const canRestart = hasPermission('restart_containers')
  const canScan = hasPermission('scan_containers')
  const canDelete = hasPermission('delete_containers')
  const canViewHistory = canManageSettings
  const canViewLogs = hasPermission('view_containers') && (source === 'local' || source === 'agent')
  const isComposeManaged = !!result.container_info.compose_project && !!result.container_info.compose_service
  const showRestartBtn = canRestart && (source === 'local' || source === 'portainer' || source === 'agent')
  const showDeleteImageBtn = canDelete && source === 'local'
  const showUpdateBtn =
    status === 'OUTDATED' &&
    canUpdate &&
    (source === 'local' || (source === 'portainer' && isComposeManaged) || (source === 'agent' && !isComposeManaged))
  const tag = result.container_info.current_tag?.toLowerCase()
  const isFloatingTag = !!tag && ['latest', 'edge', 'dev', 'nightly'].includes(tag)
  const hasFloatingHint = isFloatingTag && result.comparison_basis === 'digest'
  const hasUnscopedVersionHint =
    isFloatingTag && !!result.deployed_version && result.deployed_version === result.deployed_tag

  const hostLabel =
    source === 'agent'
      ? `agent (${result.container_info.environment_name ?? result.container_info.environment_id ?? 'remote'})`
      : source === 'portainer'
        ? `Portainer${result.container_info.environment_name ? ` (${result.container_info.environment_name})` : ''}`
        : 'local Docker'

  const healthStatus = result.container_info.health_status
  const healthIndicator =
    healthStatus === 'healthy'
      ? { color: 'text-green-400', label: 'healthy' }
      : healthStatus === 'unhealthy'
        ? { color: 'text-red-400', label: 'unhealthy' }
        : healthStatus === 'starting'
          ? { color: 'text-yellow-400', label: 'starting' }
          : null

  return (
    <div className="grid grid-cols-12 items-center gap-2 border-b border-[var(--color-border)] px-4 py-3 text-sm last:border-b-0 hover:bg-[var(--color-bg-panel-alt)]/50 transition-colors">
      <div className="col-span-3 flex items-center gap-3 min-w-0">
        <span className={`h-2 w-2 flex-shrink-0 rounded-full ${cfg.color.replace('text-', 'bg-')}`} />
        {healthIndicator && (
          <span
            className={`flex-shrink-0 ${healthIndicator.color}`}
            title={`Health: ${healthIndicator.label}`}
          >
            <HeartPulse size={14} />
          </span>
        )}
        <div className="min-w-0">
          <div className="truncate font-medium text-[var(--color-text-primary)]">
            {containerName}
          </div>
          <div className="truncate text-xs text-[var(--color-text-muted)]">
            {result.container_info.image_name}
            {source !== 'local' && (
              <span className="ml-1.5 inline-flex items-center rounded border border-[var(--color-border)] px-1 py-px text-[10px]">
                {source === 'agent'
                  ? result.container_info.environment_name ?? 'agent'
                  : source}
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="col-span-1">
        <span className={`inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ${cfg.bg} ${cfg.color}`}>
          {cfg.label}
        </span>
      </div>

      <div className="col-span-1 flex items-center gap-0.5">
        <span className="truncate text-xs text-[var(--color-text-muted)]">
          {result.comparison_basis ?? '-'}
        </span>
        {hasFloatingHint && (
          <span
            className="text-[var(--color-text-muted)] hover:text-[var(--color-warning)] transition-colors cursor-help"
            title={`Tracking ${result.container_info.current_tag} by digest only. Pin to a versioned tag (e.g. 2.20.0) for full version tracking and automatic tag rewriting on update.`}
          >
            <Info size={11} />
          </span>
        )}
      </div>

      <div
        className="col-span-2 truncate font-mono text-xs text-[var(--color-text-primary)]"
        title={result.deployed_display ?? result.deployed_tag ?? result.deployed_version ?? undefined}
      >
        {result.deployed_display ?? result.deployed_tag ?? result.deployed_version ?? '-'}
      </div>

      <div className="col-span-2 flex items-center gap-1.5 min-w-0">
        <span
          className="truncate font-mono text-xs text-[var(--color-text-primary)] min-w-0"
          title={result.latest_version ?? result.remote_tag ?? undefined}
        >
          {result.latest_version ?? result.remote_tag ?? '-'}
        </span>
        {bump && bump !== 'UNKNOWN' && BUMP_COLORS[bump] && (
          <span className={`flex-shrink-0 inline-flex rounded border px-1.5 py-px text-[10px] font-semibold ${BUMP_COLORS[bump]}`}>
            {bump}
          </span>
        )}
        {bump && bump !== 'UNKNOWN' && hasUnscopedVersionHint && (
          <span
            className="flex-shrink-0 text-[var(--color-text-muted)] hover:text-[var(--color-warning)] transition-colors cursor-help"
            title="No deployed version label is available for this image, so this is just the highest-sorting tag in the registry's full history, not a scoped comparison. It may not reflect what's actually newer."
          >
            <Info size={11} />
          </span>
        )}
      </div>

      <div className="col-span-3 flex flex-wrap items-center justify-end gap-1">
        {canScan && (
          <button
            type="button"
            onClick={() => singleCheckMutation.mutate()}
            disabled={singleCheckMutation.isPending || isChecking}
            className="rounded-lg p-1.5 text-[var(--color-text-muted)] hover:bg-[var(--color-border)] hover:text-[var(--color-text-primary)] transition-colors disabled:opacity-50"
            title="Check this container's source"
          >
            <RefreshCw size={14} className={singleCheckMutation.isPending ? 'animate-spin' : ''} />
          </button>
        )}
        {canUpdate && (
          <button
            type="button"
            onClick={() => pinMutation.mutate()}
            disabled={pinMutation.isPending}
            className={`rounded-lg p-1.5 transition-colors disabled:opacity-50 ${
              status === 'PINNED'
                ? 'text-blue-400 hover:bg-blue-400/10'
                : 'text-[var(--color-text-muted)] hover:bg-[var(--color-border)] hover:text-[var(--color-text-primary)]'
            }`}
            title={status === 'PINNED' ? 'Unpin' : 'Pin'}
          >
            {status === 'PINNED' ? <PinOff size={14} /> : <Pin size={14} />}
          </button>
        )}
        {canUpdate && (
          <button
            type="button"
            onClick={() => autoUpdateMutation.mutate()}
            disabled={autoUpdateMutation.isPending}
            className={`rounded-lg p-1.5 transition-colors disabled:opacity-50 ${
              isAutoUpdate
                ? 'text-[var(--color-success)] hover:bg-[var(--color-success)]/10'
                : 'text-[var(--color-text-muted)] hover:bg-[var(--color-border)] hover:text-[var(--color-text-primary)]'
            }`}
            title={isAutoUpdate ? 'Auto-update: on' : 'Auto-update: off'}
          >
            {isAutoUpdate ? <Zap size={14} /> : <ZapOff size={14} />}
          </button>
        )}
        {showUpdateBtn && (
          <button
            type="button"
            onClick={() => setShowUpdate(true)}
            className="rounded-lg p-1.5 text-[var(--color-primary)] hover:bg-[var(--color-primary)]/10 transition-colors"
            title="Update"
          >
            <Rocket size={14} />
          </button>
        )}
        {canScan && <ScanButton name={containerName} />}
        {(showRestartBtn || showDeleteImageBtn || canDelete || canViewHistory || canViewLogs) && (
          <ActionMenu>
            {canViewLogs && (
              <ActionMenuItem icon={<ScrollText size={14} />} onClick={() => setShowLogs((v) => !v)}>
                {showLogs ? 'Hide logs' : 'Logs'}
              </ActionMenuItem>
            )}
            {canViewHistory && (
              <ActionMenuItem icon={<History size={14} />} onClick={() => setShowHistory((v) => !v)}>
                {showHistory ? 'Hide history' : 'Update history'}
              </ActionMenuItem>
            )}
            {showRestartBtn && (
              <ActionMenuItem
                icon={<PowerCircle size={14} className={restartMutation.isPending ? 'animate-spin' : ''} />}
                onClick={() => openConfirm('restart')}
                disabled={restartMutation.isPending}
              >
                {source === 'agent'
                  ? `Restart via ${result.container_info.environment_name ?? 'agent'}`
                  : source === 'portainer'
                    ? 'Restart via Portainer'
                    : 'Restart'}
              </ActionMenuItem>
            )}
            {showDeleteImageBtn && (
              <ActionMenuItem
                icon={<ImageOff size={14} />}
                disabled={deleteImageMutation.isPending}
                danger
                onClick={() => openConfirm('delete_image')}
              >
                Delete image
              </ActionMenuItem>
            )}
            {canDelete && (
              <ActionMenuItem
                icon={<Trash2 size={14} />}
                disabled={deleteContainerMutation.isPending}
                danger
                onClick={() => openConfirm('delete_container')}
              >
                Delete container
              </ActionMenuItem>
            )}
          </ActionMenu>
        )}
      </div>

      {(notice || result.check_error) && (
        <div className="col-span-12 flex items-center justify-between gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-panel-alt)] px-3 py-1.5 text-xs">
          <span
            className={
              notice
                ? notice.tone === 'error'
                  ? 'text-red-400'
                  : 'text-green-400'
                : 'text-yellow-400'
            }
          >
            {notice ? notice.text : `Check error: ${result.check_error}`}
          </span>
          {notice && (
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="rounded p-0.5 text-[var(--color-text-dim)] hover:text-[var(--color-text-primary)]"
              title="Dismiss"
            >
              <X size={12} />
            </button>
          )}
        </div>
      )}

      {showUpdate && (
        <UpdateDialog result={result} open={showUpdate} onClose={() => setShowUpdate(false)} />
      )}

      <ConfirmActionDialog
        open={confirmAction === 'restart'}
        title={`Restart ${containerName}`}
        description={`Restart this container on ${hostLabel}? Active connections will be interrupted briefly.`}
        icon={<PowerCircle size={18} className="text-[var(--color-primary)]" />}
        details={[
          { label: 'Container', value: containerName },
          { label: 'Image', value: result.container_info.image_ref },
          { label: 'Target', value: hostLabel },
        ]}
        confirmLabel="Restart container"
        pendingLabel="Restarting..."
        tone="warning"
        isPending={restartMutation.isPending}
        error={actionError}
        onConfirm={() => restartMutation.mutate()}
        onClose={() => {
          if (!restartMutation.isPending) setConfirmAction(null)
        }}
      />

      <ConfirmActionDialog
        open={confirmAction === 'delete_image'}
        title={`Delete image for ${containerName}`}
        description="Remove the local Docker image currently associated with this container. This action cannot be undone."
        icon={<ImageOff size={18} className="text-red-400" />}
        details={[
          { label: 'Container', value: containerName },
          { label: 'Image', value: result.container_info.image_ref },
        ]}
        warning={
          result.container_info.state === 'running'
            ? 'This container is currently running; Docker will reject removal unless Force remove is enabled.'
            : null
        }
        checkboxLabel="Force remove image (untag/remove even if referenced)"
        checkboxChecked={forceDeleteImage}
        onCheckboxChange={setForceDeleteImage}
        confirmLabel="Delete image"
        pendingLabel="Deleting..."
        tone="danger"
        isPending={deleteImageMutation.isPending}
        error={actionError}
        onConfirm={() => deleteImageMutation.mutate(forceDeleteImage)}
        onClose={() => {
          if (!deleteImageMutation.isPending) setConfirmAction(null)
        }}
      />

      <ConfirmActionDialog
        open={confirmAction === 'delete_container'}
        title={`Delete container ${containerName}`}
        description={`Permanently delete this container from ${hostLabel}. Non-volume container filesystem data will be lost.`}
        icon={<Trash2 size={18} className="text-red-400" />}
        details={[
          { label: 'Container', value: containerName },
          { label: 'Image', value: result.container_info.image_ref },
          { label: 'Target', value: hostLabel },
          { label: 'State', value: result.container_info.state ?? 'unknown' },
        ]}
        warning={
          result.container_info.state === 'running'
            ? 'This container is currently running. Stop it first or check Force remove below.'
            : 'This action cannot be undone.'
        }
        checkboxLabel="Force remove (stop running container immediately)"
        checkboxChecked={forceDeleteContainer}
        onCheckboxChange={setForceDeleteContainer}
        confirmLabel="Delete container"
        pendingLabel="Deleting..."
        tone="danger"
        isPending={deleteContainerMutation.isPending}
        error={actionError}
        onConfirm={() => deleteContainerMutation.mutate(forceDeleteContainer)}
        onClose={() => {
          if (!deleteContainerMutation.isPending) setConfirmAction(null)
        }}
      />

      {isScanOpen && scanResult && (
        <div className="col-span-12">
          <ScanResultsPanel
            result={scanResult}
            name={containerName}
            onClose={() => setExpandedScan(null)}
          />
        </div>
      )}
      {showHistory && (
        <div className="col-span-12">
          <HistoryPanel name={containerName} onClose={() => setShowHistory(false)} />
        </div>
      )}
      {showLogs && (
        <div className="col-span-12">
          <LogsPanel name={containerName} onClose={() => setShowLogs(false)} />
        </div>
      )}
    </div>
  )
}
