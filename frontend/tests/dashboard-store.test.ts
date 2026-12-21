import test from 'node:test'
import assert from 'node:assert/strict'
import { ApiError } from '../src/api/client'
import {
  getContainerRowKey,
  getDashboardSessionEpoch,
  mergeCheckResults,
  patchHealthStates,
  reconcileCachedResults,
  reconcileScannedContainers,
  refreshDashboardResults,
  resetDashboardStore,
  runDashboardCheck,
  selectVisibleResults,
  useDashboardStore,
} from '../src/store/dashboardStore'
import type { HealthStateRecord, TrivyScanResult, UpdateResult } from '../src/types'

function makeResult(
  name: string,
  overrides: {
    source?: string
    environment_id?: string | null
    environment_name?: string | null
    current_tag?: string
    deployed_digest?: string | null
    is_outdated?: boolean | null
    state?: string | null
    health_status?: string | null
  } = {},
): UpdateResult {
  const tag = overrides.current_tag ?? '1.0.0'
  return {
    container_info: {
      name,
      container_id: `id-${name}`,
      image_ref: `ghcr.io/demo/${name}:${tag}`,
      registry: 'ghcr',
      namespace: 'demo',
      image_name: name,
      current_tag: tag,
      labels: {},
      version_label: null,
      compose_image_digest: null,
      repo_digest: overrides.deployed_digest ?? 'sha256:old',
      watch_enabled: true,
      pinned_override: null,
      ignored_override: null,
      notify_enabled: null,
      include_tags_override: null,
      exclude_tags_override: null,
      source: overrides.source ?? 'local',
      environment_id: overrides.environment_id ?? null,
      environment_name: overrides.environment_name ?? null,
      compose_project: null,
      compose_service: null,
      state: overrides.state ?? 'running',
      health_status: overrides.health_status ?? null,
      health_restart_override: null,
    },
    latest_tag: '1.1.0',
    latest_version: '1.1.0',
    is_outdated: overrides.is_outdated ?? false,
    check_error: null,
    status: null,
    event: null,
    deployed_tag: tag,
    deployed_version: tag,
    deployed_display: tag,
    remote_display: '1.1.0',
    deployed_digest: overrides.deployed_digest ?? 'sha256:old',
    remote_tag: '1.1.0',
    remote_digest: 'sha256:new',
    comparison_basis: 'version',
    comparison_reason: null,
    version_status: null,
    version_diff: null,
  }
}

function makeScan(imageRef: string): TrivyScanResult {
  return {
    image_ref: imageRef,
    critical_count: 1,
    high_count: 0,
    medium_count: 0,
    low_count: 0,
    unknown_count: 0,
    total_count: 1,
    error: null,
    scanned_at: '2026-12-21T00:00:00Z',
    image_id: 'sha256:img1',
    findings: [],
  }
}

test('mergeCheckResults preserves unchecked sources/environments while dropping stopped containers in scope', () => {
  const localActive = makeResult('redis', { source: 'local' })
  const localStopped = makeResult('old-worker', { source: 'local' })
  const portainerEnv1 = makeResult('traefik', {
    source: 'portainer',
    environment_id: '1',
    environment_name: 'prod',
  })
  const portainerEnv2 = makeResult('grafana', {
    source: 'portainer',
    environment_id: '2',
    environment_name: 'edge',
  })
  const agentHostA = makeResult('web', {
    source: 'agent',
    environment_id: 'host-a',
    environment_name: 'host-a',
  })
  const agentHostB = makeResult('web', {
    source: 'agent',
    environment_id: 'host-b',
    environment_name: 'host-b',
  })

  const initial = [localActive, localStopped, portainerEnv1, portainerEnv2, agentHostA, agentHostB]

  // 1) Local check: drops localStopped, preserves Portainer + both Agent hosts,
  // and preserves Portainer identity if local Docker also reports 'traefik'.
  const afterLocal = mergeCheckResults(
    initial,
    [
      makeResult('redis', { source: 'local', is_outdated: true }),
      makeResult('traefik', { source: 'local', is_outdated: true }),
    ],
    { source: 'local' },
  )

  assert.equal(afterLocal.some((r) => r.container_info.name === 'old-worker'), false)
  assert.equal(afterLocal.filter((r) => r.container_info.source === 'agent').length, 2)
  const traefikAfterLocal = afterLocal.find((r) => r.container_info.name === 'traefik')
  assert.equal(traefikAfterLocal?.container_info.source, 'portainer')
  assert.equal(traefikAfterLocal?.container_info.environment_id, '1')
  assert.equal(traefikAfterLocal?.is_outdated, true)

  // 2) Scoped Portainer env=2 check: updates env=2 without wiping env=1, local, or agents.
  const afterPortainerEnv2 = mergeCheckResults(
    afterLocal,
    [makeResult('loki', { source: 'portainer', environment_id: '2', environment_name: 'edge' })],
    { source: 'portainer', environment: '2' },
  )
  assert.equal(afterPortainerEnv2.some((r) => r.container_info.name === 'grafana'), false)
  assert.equal(afterPortainerEnv2.some((r) => r.container_info.name === 'loki'), true)
  assert.equal(afterPortainerEnv2.some((r) => r.container_info.name === 'traefik'), true)
  assert.equal(afterPortainerEnv2.some((r) => r.container_info.name === 'redis'), true)
  assert.equal(afterPortainerEnv2.filter((r) => r.container_info.source === 'agent').length, 2)
})

test('selectVisibleResults filters consistently by source tab, environment, and malformed rows', () => {
  const rows = [
    makeResult('redis', { source: 'local' }),
    makeResult('traefik', { source: 'portainer', environment_id: '1' }),
    makeResult('grafana', { source: 'portainer', environment_id: '2' }),
    makeResult('web', { source: 'agent', environment_id: 'host-a' }),
    null as unknown as UpdateResult,
    {} as unknown as UpdateResult,
  ]

  assert.equal(selectVisibleResults(rows, 'local', '1').length, 1)
  assert.equal(selectVisibleResults(rows, 'agents', null).length, 1)
  assert.equal(selectVisibleResults(rows, 'portainer', '2').length, 1)
  assert.equal(selectVisibleResults(rows, 'portainer', '2')[0].container_info.name, 'grafana')
  assert.equal(selectVisibleResults(rows, 'all', '2').length, 3) // local + agent + portainer env 2
})

test('patchHealthStates and getContainerRowKey isolate same-name containers across agent hosts', () => {
  const hostA = makeResult('web', {
    source: 'agent',
    environment_id: 'host-a',
    health_status: 'healthy',
  })
  const hostB = makeResult('web', {
    source: 'agent',
    environment_id: 'host-b',
    health_status: 'healthy',
  })

  assert.notEqual(getContainerRowKey(hostA.container_info), getContainerRowKey(hostB.container_info))

  const states: HealthStateRecord[] = [
    {
      container_key: 'agent|host-b|web',
      container_name: 'web',
      source: 'agent',
      environment_id: 'host-b',
      state: 'running',
      health_status: 'unhealthy',
      consecutive_unhealthy: 2,
      last_changed_at: null,
      last_restart_at: null,
      restarts_in_window: 0,
      window_started_at: null,
      last_notified_key: null,
    },
  ]

  const patched = patchHealthStates([hostA, hostB], states)
  assert.equal(patched[0].container_info.health_status, 'healthy')
  assert.equal(patched[1].container_info.health_status, 'unhealthy')
})

test('reconcileScannedContainers evicts stale Trivy scan cache when image tag or digest changes', () => {
  const v1 = makeResult('api', { current_tag: '1.0.0', deployed_digest: 'sha256:aaa' })
  const v1Same = makeResult('api', { current_tag: '1.0.0', deployed_digest: 'sha256:aaa' })
  const v2 = makeResult('api', { current_tag: '1.1.0', deployed_digest: 'sha256:bbb' })
  const scanned = { api: makeScan('ghcr.io/demo/api:1.0.0') }

  // Unchanged digest/tag retains scan and open panel
  const unchanged = reconcileScannedContainers([v1], [v1Same], scanned, 'api')
  assert.ok(unchanged.scannedContainers.api)
  assert.equal(unchanged.expandedScan, 'api')

  // Updated tag/digest evicts stale scan and closes stale open panel
  const upgraded = reconcileScannedContainers([v1], [v2], scanned, 'api')
  assert.equal(upgraded.scannedContainers.api, undefined)
  assert.equal(upgraded.expandedScan, null)
})

test('runDashboardCheck falls back to cached list on 409 Conflict or viewer mode and coalesces concurrent calls', async () => {
  const originalFetch = globalThis.fetch
  resetDashboardStore()
  let checkCalls = 0
  let listCalls = 0

  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('/api/containers/check') && init?.method === 'POST') {
        checkCalls++
        await new Promise((r) => setTimeout(r, 20))
        if (checkCalls === 1) {
          return new Response(JSON.stringify([makeResult('app-a')]), { status: 200 })
        }
        return new Response(JSON.stringify({ detail: 'A check is already in progress.' }), {
          status: 409,
        })
      }
      if (url === '/api/containers') {
        listCalls++
        return new Response(JSON.stringify([makeResult('cached-app')]), { status: 200 })
      }
      throw new ApiError('Unexpected URL', 500)
    }) as typeof fetch

    // Two concurrent calls coalesce into 1 network POST
    const [r1, r2] = await Promise.all([runDashboardCheck(), runDashboardCheck()])
    assert.equal(checkCalls, 1)
    assert.equal(r1.length, 1)
    assert.equal(r2.length, 1)
    assert.equal(useDashboardStore.getState().isChecking, false)

    // 409 Conflict falls back to GET /api/containers and surfaces message without throwing
    const onConflict = await runDashboardCheck()
    assert.equal(checkCalls, 2)
    assert.equal(listCalls, 1)
    assert.equal(onConflict[0].container_info.name, 'cached-app')
    assert.equal(useDashboardStore.getState().checkError, 'A check is already in progress.')

    // Read-only viewer (canScan: false) hits GET /api/containers directly, not POST /check
    await runDashboardCheck({ canScan: false })
    assert.equal(checkCalls, 2)
    assert.equal(listCalls, 2)
  } finally {
    globalThis.fetch = originalFetch
    resetDashboardStore()
  }
})

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('pre-logout check and queued refresh completing after logout cannot overwrite new session results or clear active check state', async () => {
  const originalFetch = globalThis.fetch
  resetDashboardStore()
  const epochBefore = getDashboardSessionEpoch()

  const preLogoutCheck = createDeferred<Response>()
  const postLoginCheck = createDeferred<Response>()
  const checkUrls: string[] = []

  try {
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = String(input)
      checkUrls.push(url)
      if (checkUrls.length === 1) return preLogoutCheck.promise
      if (checkUrls.length === 2) return postLoginCheck.promise
      throw new Error(`Unexpected extra fetch: ${url}`)
    }) as typeof fetch

    // 1) Session 1 starts a check and queues a refresh while it is in flight
    const session1CheckPromise = runDashboardCheck({ source: 'local' })
    const session1QueuedRefresh = refreshDashboardResults()
    assert.equal(useDashboardStore.getState().isChecking, true)
    assert.deepEqual(useDashboardStore.getState().pendingCheckScope, {
      source: 'local',
      environment: null,
    })

    // 2) Logout resets store and advances session epoch
    resetDashboardStore()
    assert.equal(getDashboardSessionEpoch(), epochBefore + 1)
    assert.equal(useDashboardStore.getState().isChecking, false)
    assert.equal(useDashboardStore.getState().pendingCheckScope, null)
    // Queued refresh from Session 1 unblocks cleanly without firing a request
    await session1QueuedRefresh
    assert.equal(checkUrls.length, 1)

    // 3) Session 2 starts its own check on Portainer env 2
    const session2CheckPromise = runDashboardCheck({ source: 'portainer', environment: '2' })
    const session2Coalesced = runDashboardCheck({ source: 'portainer', environment: '2' })
    assert.equal(checkUrls.length, 2)
    assert.equal(useDashboardStore.getState().isChecking, true)
    assert.deepEqual(useDashboardStore.getState().pendingCheckScope, {
      source: 'portainer',
      environment: '2',
    })

    // 4) Pre-logout Session 1 check resolves late — must NOT leak data or clear Session 2 check state
    preLogoutCheck.resolve(
      new Response(JSON.stringify([makeResult('session1-secret')]), { status: 200 }),
    )
    const staleReturn = await session1CheckPromise
    assert.deepEqual(staleReturn, [])
    assert.deepEqual(useDashboardStore.getState().results, [])
    assert.equal(useDashboardStore.getState().hasHydratedResults, false)
    assert.equal(useDashboardStore.getState().lastChecked, null)
    assert.equal(useDashboardStore.getState().isChecking, true)
    assert.deepEqual(useDashboardStore.getState().pendingCheckScope, {
      source: 'portainer',
      environment: '2',
    })
    assert.equal(checkUrls.length, 2) // No trailing queued refresh fired from Session 1

    // 5) Session 2 check resolves and populates only Session 2 results
    postLoginCheck.resolve(
      new Response(
        JSON.stringify([makeResult('session2-app', { source: 'portainer', environment_id: '2' })]),
        { status: 200 },
      ),
    )
    const [session2Data, coalescedData] = await Promise.all([
      session2CheckPromise,
      session2Coalesced,
    ])
    assert.equal(session2Data.length, 1)
    assert.equal(coalescedData.length, 1)
    assert.deepEqual(
      useDashboardStore.getState().results.map((r) => r.container_info.name),
      ['session2-app'],
    )
    assert.equal(useDashboardStore.getState().isChecking, false)
    assert.equal(useDashboardStore.getState().pendingCheckScope, null)
  } finally {
    globalThis.fetch = originalFetch
    resetDashboardStore()
  }
})

test('pre-logout cached reads, viewer errors, and 409 fallbacks completing after logout do not pollute new session', async () => {
  const originalFetch = globalThis.fetch
  resetDashboardStore()

  const preLogoutCacheRead = createDeferred<Response>()
  const preLogoutViewerRead = createDeferred<Response>()
  const preLogout409Check = createDeferred<Response>()
  let listCalls = 0

  try {
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('/api/containers/check') && init?.method === 'POST') {
        return preLogout409Check.promise
      }
      if (url === '/api/containers') {
        listCalls++
        if (listCalls === 1) return preLogoutCacheRead.promise
        if (listCalls === 2) return preLogoutViewerRead.promise
        throw new Error('Unexpected post-logout fallback GET /api/containers')
      }
      throw new Error(`Unexpected URL: ${url}`)
    }) as typeof fetch

    const cachePromise = reconcileCachedResults()
    const viewerPromise = runDashboardCheck({ canScan: false })
    const conflictCheckPromise = runDashboardCheck({ source: 'local' })
    assert.equal(listCalls, 2)

    // Logout and seed clean Session 2 state
    resetDashboardStore()
    useDashboardStore.getState().setResults([makeResult('session2-existing')])
    assert.equal(useDashboardStore.getState().checkError, null)

    // Late resolution of Session 1 cached read must not overwrite Session 2
    preLogoutCacheRead.resolve(
      new Response(JSON.stringify([makeResult('session1-cached')]), { status: 200 }),
    )
    const staleCacheResult = await cachePromise
    assert.deepEqual(staleCacheResult, [])

    // Late failure of Session 1 viewer read must not set checkError on Session 2
    preLogoutViewerRead.resolve(
      new Response(JSON.stringify({ detail: 'Old session gateway failure' }), { status: 502 }),
    )
    await assert.rejects(viewerPromise)

    // Late 409 Conflict of Session 1 check must not fire fallback GET or set checkError on Session 2
    preLogout409Check.resolve(
      new Response(JSON.stringify({ detail: 'A check is already in progress.' }), { status: 409 }),
    )
    const staleConflictResult = await conflictCheckPromise
    assert.deepEqual(staleConflictResult, [])
    assert.equal(listCalls, 2)
    assert.equal(useDashboardStore.getState().checkError, null)
    assert.deepEqual(
      useDashboardStore.getState().results.map((r) => r.container_info.name),
      ['session2-existing'],
    )
  } finally {
    globalThis.fetch = originalFetch
    resetDashboardStore()
  }
})

test('request identity guards drop out-of-order cached reads and superseded differently-scoped checks within a session', async () => {
  const originalFetch = globalThis.fetch
  resetDashboardStore()

  const slowCache = createDeferred<Response>()
  const fastCache = createDeferred<Response>()
  const slowLocalCheck = createDeferred<Response>()
  const fastPortainerCheck = createDeferred<Response>()
  let listCall = 0

  try {
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/containers') {
        listCall++
        return listCall === 1 ? slowCache.promise : fastCache.promise
      }
      if (url.includes('source=local') && init?.method === 'POST') {
        return slowLocalCheck.promise
      }
      if (url.includes('source=portainer') && init?.method === 'POST') {
        return fastPortainerCheck.promise
      }
      throw new Error(`Unexpected URL: ${url}`)
    }) as typeof fetch

    // 1) Out-of-order cached reads: fast #2 finishes first, slow #1 resolves later and is ignored
    const pSlowCache = reconcileCachedResults()
    const pFastCache = reconcileCachedResults()

    fastCache.resolve(new Response(JSON.stringify([makeResult('fresh-cache')]), { status: 200 }))
    await pFastCache
    assert.deepEqual(
      useDashboardStore.getState().results.map((r) => r.container_info.name),
      ['fresh-cache'],
    )

    slowCache.resolve(new Response(JSON.stringify([makeResult('stale-cache')]), { status: 200 }))
    await pSlowCache
    assert.deepEqual(
      useDashboardStore.getState().results.map((r) => r.container_info.name),
      ['fresh-cache'],
    )

    // 2) Superseded check scope: slow local check is superseded by portainer check;
    // when slow local check settles first, it must not clear isChecking or pendingCheckScope.
    const pLocal = runDashboardCheck({ source: 'local' })
    const pPortainer = runDashboardCheck({ source: 'portainer' })
    assert.deepEqual(useDashboardStore.getState().pendingCheckScope, {
      source: 'portainer',
      environment: null,
    })

    slowLocalCheck.resolve(
      new Response(JSON.stringify([makeResult('superseded-local')]), { status: 200 }),
    )
    await pLocal
    assert.equal(useDashboardStore.getState().isChecking, true)
    assert.deepEqual(useDashboardStore.getState().pendingCheckScope, {
      source: 'portainer',
      environment: null,
    })
    assert.equal(
      useDashboardStore.getState().results.some((r) => r.container_info.name === 'superseded-local'),
      false,
    )

    fastPortainerCheck.resolve(
      new Response(
        JSON.stringify([makeResult('active-portainer', { source: 'portainer', environment_id: '1' })]),
        { status: 200 },
      ),
    )
    await pPortainer
    assert.equal(useDashboardStore.getState().isChecking, false)
    assert.equal(useDashboardStore.getState().pendingCheckScope, null)
    assert.equal(
      useDashboardStore.getState().results.some((r) => r.container_info.name === 'active-portainer'),
      true,
    )
  } finally {
    globalThis.fetch = originalFetch
    resetDashboardStore()
  }
})

test('logout during in-flight 409 fallback cache read or 500 check error does not leak results or errors into new session', async () => {
  const originalFetch = globalThis.fetch
  resetDashboardStore()

  const fallbackCacheRead = createDeferred<Response>()
  const failingCheck = createDeferred<Response>()
  const newSessionCheck = createDeferred<Response>()
  let checkCall = 0

  try {
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('/api/containers/check') && init?.method === 'POST') {
        checkCall++
        if (checkCall === 1) {
          return Promise.resolve(
            new Response(JSON.stringify({ detail: 'A check is already in progress.' }), {
              status: 409,
            }),
          )
        }
        if (checkCall === 2) return failingCheck.promise
        return newSessionCheck.promise
      }
      if (url === '/api/containers') {
        return fallbackCacheRead.promise
      }
      throw new Error(`Unexpected URL: ${url}`)
    }) as typeof fetch

    // Part A: Check receives 409 in Session 1, enters fallback GET /api/containers,
    // then logout occurs before fallback GET finishes.
    const conflictPromise = runDashboardCheck({ source: 'local' })
    await new Promise((r) => setTimeout(r, 5))

    resetDashboardStore()
    fallbackCacheRead.resolve(
      new Response(JSON.stringify([makeResult('session1-fallback-leak')]), { status: 200 }),
    )
    const fallbackOut = await conflictPromise
    assert.deepEqual(fallbackOut, [])
    assert.deepEqual(useDashboardStore.getState().results, [])
    assert.equal(useDashboardStore.getState().hasHydratedResults, false)
    assert.equal(useDashboardStore.getState().checkError, null)

    // Part B: Check fails with 500 after logout while next session has an active check.
    const session2FailingPromise = runDashboardCheck({ source: 'local' })
    resetDashboardStore()
    const session3ActivePromise = runDashboardCheck({ source: 'agents' })

    failingCheck.resolve(
      new Response(JSON.stringify({ detail: 'Docker daemon crashed' }), { status: 502 }),
    )
    await assert.rejects(session2FailingPromise)
    assert.equal(useDashboardStore.getState().checkError, null)
    assert.equal(useDashboardStore.getState().isChecking, true)
    assert.deepEqual(useDashboardStore.getState().pendingCheckScope, {
      source: 'agents',
      environment: null,
    })

    newSessionCheck.resolve(
      new Response(
        JSON.stringify([makeResult('session3-agent', { source: 'agent', environment_id: 'node1' })]),
        { status: 200 },
      ),
    )
    await session3ActivePromise
    assert.equal(useDashboardStore.getState().isChecking, false)
    assert.deepEqual(
      useDashboardStore.getState().results.map((r) => r.container_info.name),
      ['session3-agent'],
    )
  } finally {
    globalThis.fetch = originalFetch
    resetDashboardStore()
  }
})
