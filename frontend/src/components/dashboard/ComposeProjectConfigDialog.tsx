import { useEffect, useRef, useState } from 'react'
import { X, AlertTriangle, Settings2 } from 'lucide-react'
import { refreshDashboardResults } from '../../store/dashboardStore'
import { useDetectCompose, useValidateComposeConfig } from '../../hooks/useComposeDetect'
import { useSettings, useSaveSettings } from '../../hooks/useSettings'
import { hasPermission } from '../RequireAuth'

interface ComposeProjectConfigDialogProps {
  containerName: string
  composeProject: string
  open: boolean
  onClose: () => void
}

function parseComposeFiles(filesText: string): string[] {
  return filesText.split('\n').map((f) => f.trim()).filter(Boolean)
}

export function ComposeProjectConfigDialog({
  containerName,
  composeProject,
  open,
  onClose,
}: ComposeProjectConfigDialogProps) {
  const canManageSettings = hasPermission('manage_settings')
  const {
    data: settings,
    isLoading: settingsLoading,
    isError: settingsError,
    error: settingsLoadError,
  } = useSettings(open && canManageSettings)
  const detectMutation = useDetectCompose()
  const validateMutation = useValidateComposeConfig()
  const saveMutation = useSaveSettings()

  const [workdir, setWorkdir] = useState('')
  const [filesText, setFilesText] = useState('')
  const [projectName, setProjectName] = useState(composeProject)
  const [warnings, setWarnings] = useState<string[]>([])
  const [initialized, setInitialized] = useState(false)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const requestSeqRef = useRef(0)

  const resetSave = saveMutation.reset
  const resetDetect = detectMutation.reset
  const resetValidate = validateMutation.reset

  useEffect(() => {
    if (!open) {
      setInitialized(false)
      if (debounceRef.current) clearTimeout(debounceRef.current)
      return
    }

    const seq = ++requestSeqRef.current
    resetSave()
    resetDetect()
    resetValidate()
    setWorkdir('')
    setFilesText('')
    setProjectName(composeProject)
    setWarnings([])
    setInitialized(false)

    const existingCfg = settings?.compose_projects?.[composeProject]
    if (existingCfg && existingCfg.workdir) {
      setWorkdir(existingCfg.workdir)
      setFilesText(existingCfg.files.join('\n'))
      setProjectName(existingCfg.project_name || composeProject)
      setInitialized(true)
      return
    }

    detectMutation.mutate(containerName, {
      onSuccess: (data) => {
        if (requestSeqRef.current !== seq) return
        setWorkdir(data.detected.workdir)
        setFilesText(data.detected.files.join('\n'))
        setProjectName(data.detected.project_name || composeProject)
        setWarnings(data.warnings)
        setInitialized(true)
      },
      onError: () => {
        if (requestSeqRef.current !== seq) return
        setInitialized(true)
      },
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, containerName, composeProject])

  useEffect(() => {
    if (!open || !initialized) return
    if (debounceRef.current) clearTimeout(debounceRef.current)
    const seq = requestSeqRef.current
    debounceRef.current = setTimeout(() => {
      const files = parseComposeFiles(filesText)
      validateMutation.mutate(
        { name: containerName, cfg: { workdir, files, project_name: projectName } },
        {
          onSuccess: (data) => {
            if (requestSeqRef.current === seq) setWarnings(data.warnings)
          },
        },
      )
    }, 400)
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialized, containerName, workdir, filesText, projectName])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saveMutation.isPending) {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, saveMutation.isPending, onClose])

  if (!open) return null

  const canSave =
    canManageSettings &&
    Boolean(settings) &&
    !settingsLoading &&
    !settingsError &&
    Boolean(workdir.trim()) &&
    !saveMutation.isPending

  const handleSave = () => {
    if (!settings) return
    const files = parseComposeFiles(filesText)
    const composeProjects = { ...(settings.compose_projects ?? {}) }
    composeProjects[composeProject] = {
      workdir: workdir.trim(),
      files,
      project_name: projectName.trim() || composeProject,
    }
    saveMutation.mutate(
      { compose_projects: composeProjects },
      {
        onSuccess: () => {
          void refreshDashboardResults()
          onClose()
        },
      },
    )
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Configure compose project ${composeProject}`}
      onClick={(e) => {
        e.stopPropagation()
        if (!saveMutation.isPending) onClose()
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4 backdrop-blur-sm"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-bg-panel)] p-6 shadow-[0_8px_30px_rgba(0,0,0,0.35)]"
      >
        <div className="flex items-start justify-between">
          <div className="flex items-center gap-2">
            <Settings2 size={18} className="text-[var(--color-primary)]" />
            <h3 className="text-base font-semibold text-[var(--color-text-primary)]">
              Configure compose project &quot;{composeProject}&quot;
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saveMutation.isPending}
            className="rounded-lg p-1 text-[var(--color-text-muted)] hover:bg-[var(--color-border)] hover:text-[var(--color-text-primary)] disabled:opacity-50"
          >
            <X size={16} />
          </button>
        </div>

        <div className="mt-4 space-y-3">
          {!canManageSettings && (
            <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
              Saving compose project settings requires the manage_settings permission.
            </div>
          )}

          {settingsError && (
            <div className="flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
              <AlertTriangle size={14} className="shrink-0" />
              <span>
                {settingsLoadError instanceof Error
                  ? settingsLoadError.message
                  : 'Failed to load current settings; saving is disabled to prevent overwriting existing compose projects.'}
              </span>
            </div>
          )}

          {detectMutation.isPending && (
            <div className="text-sm text-[var(--color-text-muted)]">Detecting from container labels...</div>
          )}

          {detectMutation.isError && (
            <div className="flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
              <AlertTriangle size={14} className="shrink-0" />
              <span>
                {detectMutation.error instanceof Error
                  ? detectMutation.error.message
                  : 'Could not auto-detect compose labels. Enter configuration manually.'}
              </span>
            </div>
          )}

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-[var(--color-text-muted)]">Workdir</label>
            <input
              type="text"
              value={workdir}
              onChange={(e) => setWorkdir(e.target.value)}
              placeholder="/path/to/compose/project"
              className="w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-input)] px-3 py-2 text-sm text-[var(--color-text-primary)] placeholder-[var(--color-text-dim)] focus:border-[var(--color-primary)] focus:outline-none"
            />
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-[var(--color-text-muted)]">Compose files (one per line)</label>
            <textarea
              value={filesText}
              onChange={(e) => setFilesText(e.target.value)}
              placeholder="compose.yaml"
              rows={3}
              className="w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-input)] px-3 py-2 text-sm font-mono text-[var(--color-text-primary)] placeholder-[var(--color-text-dim)] focus:border-[var(--color-primary)] focus:outline-none"
            />
          </div>

          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-[var(--color-text-muted)]">Project name</label>
            <input
              type="text"
              value={projectName}
              onChange={(e) => setProjectName(e.target.value)}
              className="w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-input)] px-3 py-2 text-sm text-[var(--color-text-primary)] focus:border-[var(--color-primary)] focus:outline-none"
            />
          </div>

          {warnings.length > 0 && (
            <div className="space-y-1 rounded-lg border border-yellow-500/30 bg-yellow-500/10 px-3 py-2 text-sm text-yellow-400">
              {warnings.map((w, i) => (
                <div key={i} className="flex items-start gap-2">
                  <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          {validateMutation.isError && (
            <div className="flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
              <AlertTriangle size={14} className="shrink-0" />
              <span>
                {validateMutation.error instanceof Error
                  ? validateMutation.error.message
                  : 'Validation failed'}
              </span>
            </div>
          )}

          {saveMutation.isError && (
            <div className="flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-400">
              <AlertTriangle size={14} className="shrink-0" />
              <span>{saveMutation.error instanceof Error ? saveMutation.error.message : 'Save failed'}</span>
            </div>
          )}
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={saveMutation.isPending}
            className="rounded-lg border border-[var(--color-border)] px-4 py-2 text-sm font-medium text-[var(--color-text-muted)] hover:bg-[var(--color-border)] transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={!canSave}
            className="rounded-lg bg-[var(--color-primary)] px-4 py-2 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {saveMutation.isPending
              ? 'Saving...'
              : settingsLoading
                ? 'Loading...'
                : warnings.length > 0
                  ? 'Save anyway'
                  : 'Save'}
          </button>
        </div>
      </div>
    </div>
  )
}
