import test from 'node:test'
import assert from 'node:assert/strict'
import {
  computeNextReconnectDelay,
  createWsController,
  dispatchWsMessage,
  WS_INITIAL_RECONNECT_MS,
  WS_MAX_RECONNECT_MS,
  WS_POLICY_VIOLATION_CODE,
  type SocketLike,
} from '../src/hooks/useWebSocket'
import { resetDashboardStore, useDashboardStore } from '../src/store/dashboardStore'

class FakeSocket implements SocketLike {
  readyState = 0
  onopen: ((event: unknown) => unknown) | null = null
  onmessage: ((event: { data: string }) => unknown) | null = null
  onclose: ((event: { code?: number }) => unknown) | null = null
  onerror: ((event: unknown) => unknown) | null = null
  closed = false

  open() {
    this.readyState = 1
    this.onopen?.({})
  }

  emitClose(code = 1006) {
    this.readyState = 3
    this.onclose?.({ code })
  }

  close() {
    this.closed = true
    this.readyState = 3
  }
}

test('computeNextReconnectDelay backs off exponentially and caps at 30s', () => {
  const d1 = computeNextReconnectDelay(WS_INITIAL_RECONNECT_MS, 0)
  assert.equal(d1, 3000)
  const d2 = computeNextReconnectDelay(d1, 0)
  assert.equal(d2, 4500)
  assert.equal(computeNextReconnectDelay(25000, 1), WS_MAX_RECONNECT_MS)
})

test('createWsController clears stuck isChecking on drop, backs off, reconciles on reconnect, and ignores stale sockets', async () => {
  resetDashboardStore()
  const sockets: FakeSocket[] = []
  const timers: { delay: number; fn: () => void; cancelled: boolean }[] = []
  let reconcileCount = 0

  const controller = createWsController({
    createSocket: () => {
      const s = new FakeSocket()
      sockets.push(s)
      return s
    },
    onReconcile: async () => {
      reconcileCount++
    },
    scheduleTimer: (fn, delay) => {
      const entry = { delay, fn, cancelled: false }
      timers.push(entry)
      return entry as unknown as ReturnType<typeof setTimeout>
    },
    cancelTimer: (id) => {
      const entry = id as unknown as (typeof timers)[number] | undefined
      if (entry) entry.cancelled = true
    },
    jitter: () => 0,
  })

  controller.connect()
  assert.equal(sockets.length, 1)
  sockets[0].open()
  assert.equal(useDashboardStore.getState().wsConnected, true)
  assert.equal(reconcileCount, 0) // Initial connect does not double-fetch

  // Simulate server broadcast check_started, then abrupt socket disconnect:
  dispatchWsMessage(JSON.stringify({ type: 'check_started', payload: {} }))
  assert.equal(useDashboardStore.getState().isChecking, true)

  sockets[0].emitClose(1006)
  assert.equal(useDashboardStore.getState().wsConnected, false)
  // Stuck server-initiated isChecking is cleared immediately on socket drop
  assert.equal(useDashboardStore.getState().isChecking, false)
  assert.equal(timers.length, 1)
  assert.equal(timers[0].delay, WS_INITIAL_RECONNECT_MS)

  // Fire reconnect timer -> opens socket #2 -> reconciles missed server cache
  timers[0].fn()
  assert.equal(sockets.length, 2)
  sockets[1].open()
  await Promise.resolve()
  assert.equal(useDashboardStore.getState().wsConnected, true)
  assert.equal(reconcileCount, 1)

  // Stale socket #1 late close event must NOT clobber socket #2 or schedule a timer
  sockets[0].emitClose(1006)
  assert.equal(useDashboardStore.getState().wsConnected, true)
  assert.equal(timers.length, 1)

  // Online/visibility immediate recovery cancels pending backoff timer
  sockets[1].emitClose(1006)
  assert.equal(timers.length, 2)
  controller.reconnectNowIfClosed()
  assert.equal(timers[1].cancelled, true)
  assert.equal(sockets.length, 3)

  controller.dispose()
  resetDashboardStore()
})

test('createWsController stops reconnect storm on 1008 policy close and triggers unauthorized when session expired', async () => {
  resetDashboardStore()
  const sockets: FakeSocket[] = []
  const timers: unknown[] = []
  let unauthorizedCalls = 0
  let sessionAuthenticated = false

  const controller = createWsController({
    createSocket: () => {
      const s = new FakeSocket()
      sockets.push(s)
      return s
    },
    checkSession: async () => ({ authenticated: sessionAuthenticated }),
    onUnauthorized: () => {
      unauthorizedCalls++
    },
    scheduleTimer: (fn) => {
      timers.push(fn)
      return 1 as unknown as ReturnType<typeof setTimeout>
    },
  })

  // Case 1: Expired session -> triggers unauthorized, schedules 0 reconnects, blocks online retry
  controller.connect()
  sockets[0].emitClose(WS_POLICY_VIOLATION_CODE)
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(unauthorizedCalls, 1)
  assert.equal(timers.length, 0)
  controller.reconnectNowIfClosed()
  assert.equal(sockets.length, 1)

  // Case 2: Authenticated user lacking view_containers -> no unauthorized redirect, 0 reconnect storm
  sessionAuthenticated = true
  controller.connect()
  assert.equal(sockets.length, 2)
  sockets[1].emitClose(WS_POLICY_VIOLATION_CODE)
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(unauthorizedCalls, 1)
  assert.equal(timers.length, 0)

  controller.dispose()
  resetDashboardStore()
})

test('dispatchWsMessage handles container_deleted, scan lifecycle, scoped check_complete, and errors', () => {
  resetDashboardStore()
  const store = useDashboardStore.getState()

  store.setResults([
    {
      container_info: {
        name: 'portainer-app',
        container_id: 'p1',
        image_ref: 'nginx:1',
        registry: 'dockerhub',
        namespace: 'library',
        image_name: 'nginx',
        current_tag: '1',
        labels: {},
        version_label: null,
        compose_image_digest: null,
        repo_digest: null,
        watch_enabled: true,
        pinned_override: null,
        ignored_override: null,
        notify_enabled: null,
        include_tags_override: null,
        exclude_tags_override: null,
        source: 'portainer',
        environment_id: '1',
        environment_name: 'prod',
        compose_project: null,
        compose_service: null,
        state: 'running',
        health_status: null,
        health_restart_override: null,
      },
      latest_tag: '1',
      latest_version: '1',
      is_outdated: false,
      check_error: null,
      status: null,
      event: null,
      deployed_tag: '1',
      deployed_version: '1',
      deployed_display: '1',
      remote_display: '1',
      deployed_digest: null,
      remote_tag: '1',
      remote_digest: null,
      comparison_basis: 'version',
      comparison_reason: null,
      version_status: null,
      version_diff: null,
    },
  ])

  // Scoped local check_complete preserves existing portainer-app
  useDashboardStore.getState().setPendingCheckScope({ source: 'local', environment: null })
  dispatchWsMessage(
    JSON.stringify({
      type: 'check_complete',
      payload: {
        results: [
          {
            ...useDashboardStore.getState().results[0],
            container_info: {
              ...useDashboardStore.getState().results[0].container_info,
              name: 'local-app',
              source: 'local',
              environment_id: null,
            },
          },
        ],
      },
    }),
  )
  useDashboardStore.getState().setPendingCheckScope(null)

  assert.equal(useDashboardStore.getState().results.length, 2)

  // Scan lifecycle via WS
  dispatchWsMessage(JSON.stringify({ type: 'scan_started', payload: { name: 'local-app' } }))
  assert.equal(useDashboardStore.getState().scanningContainers['local-app'], true)

  dispatchWsMessage(
    JSON.stringify({
      type: 'scan_complete',
      payload: {
        name: 'local-app',
        result: {
          image_ref: 'nginx:1',
          critical_count: 0,
          high_count: 0,
          medium_count: 0,
          low_count: 0,
          unknown_count: 0,
          total_count: 0,
          error: null,
          scanned_at: null,
          image_id: 'sha256:1',
          findings: [],
        },
      },
    }),
  )
  assert.equal(useDashboardStore.getState().scanningContainers['local-app'], false)
  assert.ok(useDashboardStore.getState().scannedContainers['local-app'])
  useDashboardStore.getState().setExpandedScan('local-app')

  // container_deleted removes row and cleans scan state
  dispatchWsMessage(JSON.stringify({ type: 'container_deleted', payload: { name: 'local-app' } }))
  assert.equal(useDashboardStore.getState().results.length, 1)
  assert.equal(useDashboardStore.getState().scannedContainers['local-app'], undefined)
  assert.equal(useDashboardStore.getState().expandedScan, null)

  // error frame clears isChecking and sets checkError
  useDashboardStore.getState().setIsChecking(true)
  dispatchWsMessage(JSON.stringify({ type: 'error', payload: { message: 'Docker socket unavailable' } }))
  assert.equal(useDashboardStore.getState().isChecking, false)
  assert.equal(useDashboardStore.getState().checkError, 'Docker socket unavailable')

  resetDashboardStore()
})
