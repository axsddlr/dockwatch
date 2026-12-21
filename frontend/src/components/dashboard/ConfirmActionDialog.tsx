import { useEffect, type ReactNode } from 'react'
import { AlertTriangle, X } from 'lucide-react'

interface DetailItem {
  label: string
  value: string
}

interface ConfirmActionDialogProps {
  open: boolean
  title: string
  description: ReactNode
  icon?: ReactNode
  details?: DetailItem[]
  warning?: string | null
  checkboxLabel?: string
  checkboxChecked?: boolean
  onCheckboxChange?: (checked: boolean) => void
  confirmLabel: string
  pendingLabel: string
  tone?: 'danger' | 'warning'
  isPending: boolean
  error?: string | null
  onConfirm: () => void
  onClose: () => void
}

export function ConfirmActionDialog({
  open,
  title,
  description,
  icon,
  details,
  warning,
  checkboxLabel,
  checkboxChecked = false,
  onCheckboxChange,
  confirmLabel,
  pendingLabel,
  tone = 'danger',
  isPending,
  error,
  onConfirm,
  onClose,
}: ConfirmActionDialogProps) {
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isPending) {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, isPending, onClose])

  if (!open) return null

  const confirmBtnClass =
    tone === 'danger'
      ? 'bg-red-600 hover:bg-red-500 text-white'
      : 'bg-[var(--color-primary)] hover:opacity-90 text-white'

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={() => {
        if (!isPending) onClose()
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4 backdrop-blur-sm"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-bg-panel)] p-6 shadow-[0_8px_30px_rgba(0,0,0,0.35)]"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            {icon ?? (
              <AlertTriangle
                size={18}
                className={tone === 'danger' ? 'text-red-400' : 'text-[var(--color-primary)]'}
              />
            )}
            <h3 className="text-base font-semibold text-[var(--color-text-primary)]">{title}</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isPending}
            className="rounded-lg p-1 text-[var(--color-text-muted)] hover:bg-[var(--color-border)] hover:text-[var(--color-text-primary)] disabled:opacity-50"
          >
            <X size={16} />
          </button>
        </div>

        <div className="mt-4 space-y-3 text-sm">
          <div className="text-[var(--color-text-muted)]">{description}</div>

          {details && details.length > 0 && (
            <div className="space-y-1 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-input)] p-3 text-xs">
              {details.map((item) => (
                <div key={item.label} className="flex items-center justify-between gap-3">
                  <span className="text-[var(--color-text-muted)]">{item.label}</span>
                  <span className="truncate font-mono text-[var(--color-text-primary)]">
                    {item.value}
                  </span>
                </div>
              ))}
            </div>
          )}

          {warning && (
            <div className="flex items-start gap-2 rounded-lg border border-yellow-500/30 bg-yellow-500/10 px-3 py-2 text-xs text-yellow-300">
              <AlertTriangle size={14} className="mt-0.5 shrink-0 text-yellow-400" />
              <span>{warning}</span>
            </div>
          )}

          {checkboxLabel && onCheckboxChange && (
            <label className="flex cursor-pointer items-center gap-2.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-input)] px-3 py-2 text-xs text-[var(--color-text-primary)]">
              <input
                type="checkbox"
                checked={checkboxChecked}
                disabled={isPending}
                onChange={(e) => onCheckboxChange(e.target.checked)}
                className="h-3.5 w-3.5 rounded accent-[var(--color-primary)]"
              />
              <span>{checkboxLabel}</span>
            </label>
          )}

          {error && (
            <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-400">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              <span className="break-words">{error}</span>
            </div>
          )}
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={isPending}
            className="rounded-lg border border-[var(--color-border)] px-4 py-2 text-sm font-medium text-[var(--color-text-muted)] hover:bg-[var(--color-border)] transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={isPending}
            className={`rounded-lg px-4 py-2 text-sm font-medium transition-colors disabled:opacity-50 ${confirmBtnClass}`}
          >
            {isPending ? pendingLabel : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
