import { useState } from 'react'
import { Send, Save } from 'lucide-react'
import { useTestNotification } from '../../hooks/useSettings'

interface SettingsActionsProps {
  onSave: () => void
  saving: boolean
  saveMessage: string | null
  saveError?: boolean
}

export function SettingsActions({
  onSave,
  saving,
  saveMessage,
  saveError = false,
}: SettingsActionsProps) {
  const testMutation = useTestNotification()
  const [testStatus, setTestStatus] = useState<{ text: string; isError: boolean } | null>(null)

  return (
    <div className="flex flex-wrap items-center gap-3">
      <button
        type="button"
        onClick={onSave}
        disabled={saving}
        className="inline-flex items-center gap-2 rounded-lg bg-[var(--color-primary)] px-4 py-2 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
      >
        <Save size={16} />
        {saving ? 'Saving...' : 'Save Settings'}
      </button>

      <button
        type="button"
        onClick={async () => {
          setTestStatus(null)
          try {
            await testMutation.mutateAsync()
            setTestStatus({ text: 'Test notification sent.', isError: false })
          } catch (e) {
            setTestStatus({
              text: e instanceof Error ? e.message : 'Test notification failed.',
              isError: true,
            })
          }
        }}
        disabled={testMutation.isPending}
        className="inline-flex items-center gap-2 rounded-lg border border-[var(--color-border)] px-4 py-2 text-sm font-medium text-[var(--color-text-muted)] hover:bg-[var(--color-border)] transition-colors disabled:opacity-50"
      >
        <Send size={16} />
        {testMutation.isPending ? 'Sending...' : 'Test Notification'}
      </button>

      {saveMessage && (
        <span className={`text-xs ${saveError ? 'text-red-400' : 'text-green-400'}`}>
          {saveMessage}
        </span>
      )}
      {testStatus && (
        <span className={`text-xs ${testStatus.isError ? 'text-red-400' : 'text-green-400'}`}>
          {testStatus.text}
        </span>
      )}
    </div>
  )
}
