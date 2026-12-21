import test from 'node:test'
import assert from 'node:assert/strict'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactElement } from 'react'
import { ConfirmActionDialog } from '../src/components/dashboard/ConfirmActionDialog'
import { PruneDialog } from '../src/components/dashboard/PruneDialog'
import { SettingsActions } from '../src/components/settings/SettingsActions'
import { ErrorBoundary } from '../src/components/ErrorBoundary'
import { clearSession, getSession, hasPermission, setSession } from '../src/components/RequireAuth'

test('ConfirmActionDialog renders destructive warnings, force checkbox, error banner, and pending lock', () => {
  const html = renderToStaticMarkup(
    <ConfirmActionDialog
      open={true}
      title="Delete container postgres"
      description="Permanently delete this container from local Docker."
      details={[
        { label: 'Container', value: 'postgres' },
        { label: 'State', value: 'running' },
      ]}
      warning="This container is currently running. Stop it first or check Force remove below."
      checkboxLabel="Force remove (stop running container immediately)"
      checkboxChecked={false}
      onCheckboxChange={() => {}}
      confirmLabel="Delete container"
      pendingLabel="Deleting..."
      tone="danger"
      isPending={true}
      error="You cannot remove a running container. Stop the container before attempting removal or force removal"
      onConfirm={() => {}}
      onClose={() => {}}
    />,
  )

  assert.match(html, /role="dialog"/)
  assert.match(html, /Delete container postgres/)
  assert.match(html, /currently running/)
  assert.match(html, /Force remove \(stop running container immediately\)/)
  assert.match(html, /You cannot remove a running container/)
  assert.match(html, /Deleting\.\.\./)
  const disabledMatches = html.match(/disabled=""/g) ?? []
  assert.ok(disabledMatches.length >= 4)
})

test('SettingsActions styles non-"Failed" validation error messages in red instead of green', () => {
  const queryClient = new QueryClient()
  const html = renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <SettingsActions
        onSave={() => {}}
        saving={false}
        saveMessage="URL must not target private or loopback addresses: 127.0.0.1"
        saveError={true}
      />
    </QueryClientProvider>,
  )

  assert.match(html, /text-red-400/)
  assert.doesNotMatch(html, /text-green-400/)
})

test('PruneDialog renders retention guard details and red destructive prune CTA', () => {
  const queryClient = new QueryClient()
  queryClient.setQueryData(['prune', 'preview'], {
    ok: true,
    preview: {
      mode: 'unused',
      keep_recent: 3,
      estimated_bytes: 104857600,
      candidates: [
        {
          image_id: 'sha256:abcdef1234567890',
          repo_tags: ['ghcr.io/demo/app:0.9.0'],
          repo: 'ghcr.io/demo/app',
          created: 1700000000,
          size_bytes: 104857600,
          reason: 'older than the newest 3 in ghcr.io/demo/app',
        },
      ],
      retained: [],
    },
  })

  const html = renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <PruneDialog open={true} onClose={() => {}} />
    </QueryClientProvider>,
  )

  assert.match(html, /1 image\(s\) eligible \(unused, keep 3\/repo\)/)
  assert.match(html, /100\.0 MB reclaimable/)
  assert.match(html, /abcdef123456/)
  assert.match(html, /Prune 1 image\(s\)/)
  assert.match(html, /bg-red-600/)
})

test('ErrorBoundary renders fallback UI on error and resets when resetKey changes across routes', () => {
  const instance = new ErrorBoundary({ children: <div>Healthy</div>, resetKey: '/settings' })
  instance.state = ErrorBoundary.getDerivedStateFromError(new Error('Synthetic route crash'))

  const crashedHtml = renderToStaticMarkup(instance.render() as ReactElement)
  assert.match(crashedHtml, /Something went wrong rendering this content\./)
  assert.match(crashedHtml, /Synthetic route crash/)

  // Verify lifecycle resetKey transition clears captured error state
  let nextState: { error: Error | null } | null = null
  instance.setState = ((patch: { error: Error | null }) => {
    nextState = patch
  }) as typeof instance.setState
  ;(instance as { props: { children: ReactElement; resetKey: string } }).props = {
    children: <div>Healthy</div>,
    resetKey: '/',
  }
  instance.componentDidUpdate({ children: <div>Healthy</div>, resetKey: '/settings' })
  assert.deepEqual(nextState, { error: null })
})

test('Session store updates and clears permissions cleanly across logout', () => {
  setSession({
    authenticated: true,
    username: 'admin',
    role: 'admin',
    permissions: ['view_containers', 'delete_containers'],
    onboarding_seen: true,
  })
  assert.equal(getSession()?.username, 'admin')
  assert.equal(hasPermission('delete_containers'), true)
  assert.equal(hasPermission('manage_users'), false)

  clearSession()
  assert.equal(getSession(), null)
  assert.equal(hasPermission('delete_containers'), false)
})
