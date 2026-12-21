import { useState } from 'react'
import { useTestDockhand } from '../../hooks/useSettings'

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <label className="block text-xs font-medium text-[var(--color-text-muted)]">{label}</label>
      {children}
    </div>
  )
}

export function DockhandIntegration({
  enabled,
  url,
  apiToken,
  environmentId,
  deployTimeout,
  onChange,
  onToggle,
}: {
  enabled: boolean
  url: string
  apiToken: string
  environmentId: number | null
  deployTimeout: number
  onChange: (field: string, value: string) => void
  onToggle: (field: string) => void
}) {
  const [testResult, setTestResult] = useState<string | null>(null)
  const [testedEnvironments, setTestedEnvironments] = useState<{ id: number; name: string }[]>([])
  const testMutation = useTestDockhand()

  return (
    <section className="space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-[var(--color-text-primary)]">Dockhand</h3>
        <p className="mt-1 text-xs text-[var(--color-text-muted)]">
          Update Dockhand-managed compose stacks through Dockhand&apos;s API, keeping its stack files,
          env vars and secrets in sync.
        </p>
      </div>

      <label className="flex items-center gap-3">
        <button
          onClick={() => onToggle('dockhand_enabled')}
          className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${
            enabled ? 'bg-[var(--color-primary)]' : 'bg-[var(--color-border-strong)]'
          }`}
        >
          <span
            className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
              enabled ? 'translate-x-[18px]' : 'translate-x-[3px]'
            }`}
          />
        </button>
        <span className="text-sm text-[var(--color-text-primary)]">Enabled</span>
      </label>

      <Field label="URL">
        <input
          type="text"
          value={url}
          onChange={(e) => onChange('dockhand_url', e.target.value)}
          placeholder="http://dockhand:3000"
          className="w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-input)] px-3 py-2 text-sm text-[var(--color-text-primary)] placeholder-[var(--color-text-dim)] focus:border-[var(--color-primary)] focus:outline-none"
        />
      </Field>
      <Field label="API Token">
        <input
          type="password"
          value={apiToken}
          onChange={(e) => onChange('dockhand_api_token', e.target.value)}
          placeholder="dh_..."
          className="w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-input)] px-3 py-2 text-sm text-[var(--color-text-primary)] placeholder-[var(--color-text-dim)] focus:border-[var(--color-primary)] focus:outline-none"
        />
      </Field>
      <Field label="Environment ID">
        <input
          type="number"
          value={environmentId ?? ''}
          onChange={(e) => onChange('dockhand_environment_id', e.target.value)}
          min={1}
          placeholder="1"
          className="w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-input)] px-3 py-2 text-sm text-[var(--color-text-primary)] placeholder-[var(--color-text-dim)] focus:border-[var(--color-primary)] focus:outline-none"
        />
      </Field>
      {testedEnvironments.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {testedEnvironments.map((env) => (
            <button
              key={env.id}
              type="button"
              onClick={() => onChange('dockhand_environment_id', String(env.id))}
              className={`rounded-full border px-2.5 py-1 text-xs ${
                environmentId === env.id
                  ? 'border-[var(--color-primary)] text-[var(--color-primary)]'
                  : 'border-[var(--color-border)] text-[var(--color-text-muted)] hover:bg-[var(--color-border)]'
              }`}
            >
              {env.name} (#{env.id})
            </button>
          ))}
        </div>
      )}
      <Field label="Deploy timeout (seconds)">
        <input
          type="number"
          value={deployTimeout}
          onChange={(e) => onChange('dockhand_deploy_timeout', e.target.value)}
          min={15}
          className="w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-input)] px-3 py-2 text-sm text-[var(--color-text-primary)] focus:border-[var(--color-primary)] focus:outline-none"
        />
      </Field>

      <div className="flex items-center gap-3">
        <button
          onClick={async () => {
            setTestResult(null)
            try {
              const res = await testMutation.mutateAsync({ url, api_token: apiToken })
              setTestedEnvironments(res.environments)
              setTestResult(`Connected. ${res.environments.length} environment(s) found.`)
              if (!environmentId && res.environments.length === 1) {
                onChange('dockhand_environment_id', String(res.environments[0].id))
              }
            } catch (e) {
              setTestResult(e instanceof Error ? e.message : 'Connection failed')
            }
          }}
          disabled={testMutation.isPending || !url || !apiToken}
          className="rounded-lg border border-[var(--color-border)] px-3 py-1.5 text-xs font-medium text-[var(--color-text-muted)] hover:bg-[var(--color-border)] transition-colors disabled:opacity-50"
        >
          {testMutation.isPending ? 'Testing...' : 'Test Connection'}
        </button>
        {testResult && (
          <span className={`text-xs ${testResult.startsWith('Connected') ? 'text-green-400' : 'text-red-400'}`}>
            {testResult}
          </span>
        )}
      </div>
    </section>
  )
}
