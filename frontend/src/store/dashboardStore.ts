import { create } from 'zustand'
import { api, ApiError } from '../api/client'
import type {
  ContainerInfo,
  ContainerStatus,
  HealthStateRecord,
  TrivyScanResult,
  UpdateResult,
} from '../types'

export interface CheckScope {
  source: string
  environment?: string | null
}

const VALID_SOURCES = new Set(['local', 'portainer', 'agents', 'all'])
const VALID_STATUSES = new Set<ContainerStatus>([
  'UP_TO_DATE',
  'OUTDATED',
  'PINNED',
  'LOCAL',
  'UNKNOWN',
  'ERROR',
])

export function isValidResult(r: unknown): r is UpdateResult {
  return Boolean(
    r &&
      typeof r === 'object' &&
      (r as UpdateResult).container_info &&
      typeof (r as UpdateResult).container_info.name === 'string',
  )
}

export function getContainerRowKey(info: ContainerInfo): string {
  return `${info.source}:${info.environment_id ?? ''}:${info.name}`
}

export function getContainerHealthKey(
  source: string,
  environmentId: string | null | undefined,
  name: string,
): string {
  return `${source}|${environmentId ?? ''}|${name}`
}

export function selectVisibleResults(
  results: UpdateResult[],
  selectedSource: string,
  selectedEnvironment: string | null,
): UpdateResult[] {
  const actualSource = selectedSource === 'agents' ? 'agent' : selectedSource
  const filterByEnv =
    (selectedSource === 'portainer' || selectedSource === 'all') && Boolean(selectedEnvironment)

  return (Array.isArray(results) ? results : [])
    .filter(isValidResult)
    .filter((r) => selectedSource === 'all' || r.container_info.source === actualSource)
    .filter(
      (r) =>
        !filterByEnv ||
        r.container_info.source !== 'portainer' ||
        r.container_info.environment_id === selectedEnvironment,
    )
}

function dedupeIncomingResults(incoming: UpdateResult[]): UpdateResult[] {
  const nonAgentByName = new Map<string, UpdateResult>()
  for (const r of incoming) {
    if (r.container_info.source === 'agent') continue
    const name = r.container_info.name
    const existing = nonAgentByName.get(name)
    if (
      !existing ||
      (r.container_info.source === 'portainer' &&
        (existing.container_info.source !== 'portainer' ||
          (!existing.container_info.environment_id && r.container_info.environment_id)))
    ) {
      nonAgentByName.set(name, r)
    }
  }

  const agentByHost = new Map<string, UpdateResult>()
  for (const r of incoming) {
    if (r.container_info.source !== 'agent') continue
    if (nonAgentByName.has(r.container_info.name)) continue
    agentByHost.set(`${r.container_info.environment_id ?? ''}:${r.container_info.name}`, r)
  }

  return [...nonAgentByName.values(), ...agentByHost.values()]
}

export function mergeCheckResults(
  existing: UpdateResult[],
  incoming: UpdateResult[],
  scope?: CheckScope | null,
): UpdateResult[] {
  const validExisting = (Array.isArray(existing) ? existing : []).filter(isValidResult)
  const dedupedIncoming = dedupeIncomingResults(
    (Array.isArray(incoming) ? incoming : []).filter(isValidResult),
  )

  const scopeSource = scope?.source ?? 'all'
  const scopeEnv =
    scopeSource === 'portainer' || scopeSource === 'all' ? (scope?.environment ?? null) : null

  if (scopeSource === 'all' && !scopeEnv) {
    return dedupedIncoming
  }

  const incomingNames = new Set(dedupedIncoming.map((r) => r.container_info.name))

  if (scopeSource === 'all' && scopeEnv) {
    const preservedOtherPortainer = validExisting.filter(
      (r) =>
        r.container_info.source === 'portainer' &&
        r.container_info.environment_id !== scopeEnv &&
        !incomingNames.has(r.container_info.name),
    )
    return [...preservedOtherPortainer, ...dedupedIncoming]
  }

  if (scopeSource === 'local') {
    const priorPortainer = new Map<string, ContainerInfo>()
    for (const r of validExisting) {
      if (r.container_info.source === 'portainer') {
        priorPortainer.set(r.container_info.name, r.container_info)
      }
    }
    const upgradedIncoming = dedupedIncoming.map((r) => {
      const prior = priorPortainer.get(r.container_info.name)
      if (!prior) return r
      return {
        ...r,
        container_info: {
          ...r.container_info,
          source: prior.source,
          environment_id: prior.environment_id,
          environment_name: prior.environment_name,
        },
      }
    })
    const preserved = validExisting.filter((r) => {
      if (r.container_info.source === 'local') return false
      if (r.container_info.source === 'portainer') return !incomingNames.has(r.container_info.name)
      return !incomingNames.has(r.container_info.name)
    })
    return [...preserved, ...upgradedIncoming]
  }

  if (scopeSource === 'portainer') {
    const preserved = validExisting.filter((r) => {
      if (incomingNames.has(r.container_info.name)) return false
      if (r.container_info.source !== 'portainer') return true
      return Boolean(scopeEnv && r.container_info.environment_id !== scopeEnv)
    })
    return [...preserved, ...dedupedIncoming]
  }

  if (scopeSource === 'agents') {
    const preservedNonAgent = validExisting.filter((r) => r.container_info.source !== 'agent')
    const nonAgentNames = new Set(preservedNonAgent.map((r) => r.container_info.name))
    const filteredAgents = dedupedIncoming.filter(
      (r) => r.container_info.source === 'agent' && !nonAgentNames.has(r.container_info.name),
    )
    return [...preservedNonAgent, ...filteredAgents]
  }

  return dedupedIncoming
}

function imageSignature(r: UpdateResult): string {
  return `${r.deployed_digest ?? ''}|${r.container_info.repo_digest ?? ''}|${r.container_info.current_tag ?? ''}|${r.container_info.image_ref ?? ''}`
}

export function reconcileScannedContainers(
  prevResults: UpdateResult[],
  nextResults: UpdateResult[],
  scanned: Record<string, TrivyScanResult>,
  expandedScan: string | null,
): { scannedContainers: Record<string, TrivyScanResult>; expandedScan: string | null } {
  const prevSigs = new Map<string, string>()
  for (const r of prevResults) {
    if (isValidResult(r)) prevSigs.set(r.container_info.name, imageSignature(r))
  }
  const nextSigs = new Map<string, string>()
  for (const r of nextResults) {
    if (isValidResult(r)) nextSigs.set(r.container_info.name, imageSignature(r))
  }

  const nextScanned: Record<string, TrivyScanResult> = {}
  for (const [name, scan] of Object.entries(scanned)) {
    const nextSig = nextSigs.get(name)
    if (nextSig === undefined) continue
    const prevSig = prevSigs.get(name)
    if (prevSig !== undefined && prevSig !== nextSig) continue
    nextScanned[name] = scan
  }

  const nextExpanded =
    expandedScan && nextSigs.has(expandedScan) && (nextScanned[expandedScan] || !scanned[expandedScan])
      ? expandedScan
      : null

  return { scannedContainers: nextScanned, expandedScan: nextExpanded }
}

export function patchHealthStates(
  results: UpdateResult[],
  states: HealthStateRecord[],
): UpdateResult[] {
  if (!Array.isArray(states) || states.length === 0) return results
  const byKey = new Map<string, HealthStateRecord>()
  const localByName = new Map<string, HealthStateRecord>()

  for (const s of states) {
    if (!s || typeof s.container_name !== 'string') continue
    const key = s.container_key || getContainerHealthKey(s.source, s.environment_id, s.container_name)
    byKey.set(key, s)
    if (s.source === 'local') {
      localByName.set(s.container_name, s)
    }
  }

  return results.map((r) => {
    if (!isValidResult(r)) return r
    const exactKey = getContainerHealthKey(
      r.container_info.source,
      r.container_info.environment_id,
      r.container_info.name,
    )
    // Exact (source|environment_id|name) match first; only fall back to a
    // local Docker sample when a local container's display source was upgraded
    // to Portainer. Never cross-match agent hosts by container name.
    const hs =
      byKey.get(exactKey) ??
      (r.container_info.source === 'portainer' ? localByName.get(r.container_info.name) : undefined)
    if (!hs) return r
    return {
      ...r,
      container_info: {
        ...r.container_info,
        state: hs.state,
        health_status: hs.health_status,
      },
    }
  })
}

function readStorage(key: string): unknown {
  try {
    if (typeof localStorage === 'undefined') return undefined
    const stored = localStorage.getItem(key)
    if (stored) return JSON.parse(stored)
  } catch {
    /* ignore storage errors */
  }
  return undefined
}

function writeStorage(key: string, value: unknown): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, JSON.stringify(value))
    }
  } catch {
    /* ignore storage errors */
  }
}

function removeStorage(key: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(key)
    }
  } catch {
    /* ignore storage errors */
  }
}

function loadStatuses(): Set<ContainerStatus> {
  const raw = readStorage('dockwatch-statuses')
  if (!Array.isArray(raw)) return new Set()
  return new Set(raw.filter((s): s is ContainerStatus => typeof s === 'string' && VALID_STATUSES.has(s as ContainerStatus)))
}

function loadSource(): string {
  const raw = readStorage('dockwatch-source')
  return typeof raw === 'string' && VALID_SOURCES.has(raw) ? raw : 'local'
}

function loadEnvironment(): string | null {
  const raw = readStorage('dockwatch-env')
  return typeof raw === 'string' && raw.trim() ? raw : null
}

interface DashboardState {
  results: UpdateResult[]
  selectedStatuses: Set<ContainerStatus>
  selectedSource: string
  selectedEnvironment: string | null
  wsConnected: boolean
  isChecking: boolean
  lastChecked: string | null
  checkError: string | null
  pendingCheckScope: CheckScope | null
  hasHydratedResults: boolean
  autoRefresh: boolean
  autoRefreshInterval: number
  scannedContainers: Record<string, TrivyScanResult>
  scanningContainers: Record<string, boolean>
  expandedScan: string | null

  setResults: (results: UpdateResult[]) => void
  applyCheckResults: (incoming: UpdateResult[], scope?: CheckScope | null) => void
  removeContainerResult: (name: string, source?: string, environmentId?: string | null) => void
  toggleStatusFilter: (status: ContainerStatus) => void
  setSelectedSource: (source: string) => void
  setSelectedEnvironment: (env: string | null) => void
  setWsConnected: (connected: boolean) => void
  setIsChecking: (checking: boolean) => void
  setLastChecked: (time: string | null) => void
  setCheckError: (error: string | null) => void
  setPendingCheckScope: (scope: CheckScope | null) => void
  setHasHydratedResults: (hydrated: boolean) => void
  setAutoRefresh: (on: boolean) => void
  setAutoRefreshInterval: (interval: number) => void
  setScanResult: (name: string, result: TrivyScanResult) => void
  clearScanResult: (name: string) => void
  setScanning: (name: string, scanning: boolean) => void
  setExpandedScan: (name: string | null) => void
  resetTransientState: () => void
}

let sessionEpoch = 0
let nextRequestId = 0
let latestAppliedWriteId = 0
let latestCacheRequestId = 0

let activeCheckId = 0
let inflightCheck: Promise<UpdateResult[]> | null = null
let inflightCheckEpoch = -1
let inflightCheckScope: CheckScope | null = null

interface QueuedRefreshState {
  epoch: number
  requestId: number
  promise: Promise<void>
  resolve: () => void
}

let queuedRefresh: QueuedRefreshState | null = null

function invalidateInflightRequests(): void {
  sessionEpoch += 1
  latestAppliedWriteId = ++nextRequestId
  latestCacheRequestId = latestAppliedWriteId
  activeCheckId = 0
  inflightCheck = null
  inflightCheckEpoch = -1
  inflightCheckScope = null
  const staleQueued = queuedRefresh
  queuedRefresh = null
  staleQueued?.resolve()
}

export function getDashboardSessionEpoch(): number {
  return sessionEpoch
}

export const useDashboardStore = create<DashboardState>((set) => ({
  results: [],
  selectedStatuses: loadStatuses(),
  selectedSource: loadSource(),
  selectedEnvironment: loadEnvironment(),
  wsConnected: false,
  isChecking: false,
  lastChecked: null,
  checkError: null,
  pendingCheckScope: null,
  hasHydratedResults: false,
  autoRefresh: false,
  autoRefreshInterval: 300,
  scannedContainers: {},
  scanningContainers: {},
  expandedScan: null,

  setResults: (results) =>
    set((state) => {
      latestAppliedWriteId = ++nextRequestId
      const valid = (Array.isArray(results) ? results : []).filter(isValidResult)
      const reconciled = reconcileScannedContainers(
        state.results,
        valid,
        state.scannedContainers,
        state.expandedScan,
      )
      return {
        results: valid,
        hasHydratedResults: true,
        ...reconciled,
      }
    }),
  applyCheckResults: (incoming, scope) =>
    set((state) => {
      latestAppliedWriteId = ++nextRequestId
      const merged = mergeCheckResults(state.results, incoming, scope)
      const reconciled = reconcileScannedContainers(
        state.results,
        merged,
        state.scannedContainers,
        state.expandedScan,
      )
      return {
        results: merged,
        hasHydratedResults: true,
        ...reconciled,
      }
    }),
  removeContainerResult: (name, source, environmentId) =>
    set((state) => {
      latestAppliedWriteId = ++nextRequestId
      const nextResults = state.results.filter((r) => {
        if (r.container_info.name !== name) return true
        if (source && r.container_info.source !== source) return true
        if (environmentId !== undefined && r.container_info.environment_id !== environmentId) return true
        return false
      })
      const stillHasName = nextResults.some((r) => r.container_info.name === name)
      if (stillHasName) {
        return { results: nextResults }
      }
      const nextScanned = { ...state.scannedContainers }
      delete nextScanned[name]
      const nextScanning = { ...state.scanningContainers }
      delete nextScanning[name]
      return {
        results: nextResults,
        scannedContainers: nextScanned,
        scanningContainers: nextScanning,
        expandedScan: state.expandedScan === name ? null : state.expandedScan,
      }
    }),
  toggleStatusFilter: (status) =>
    set((state) => {
      const next = new Set(state.selectedStatuses)
      if (next.has(status)) next.delete(status)
      else next.add(status)
      writeStorage('dockwatch-statuses', [...next])
      return { selectedStatuses: next }
    }),
  setSelectedSource: (source) => {
    const safeSource = VALID_SOURCES.has(source) ? source : 'local'
    writeStorage('dockwatch-source', safeSource)
    set({ selectedSource: safeSource })
  },
  setSelectedEnvironment: (env) => {
    if (env === null) removeStorage('dockwatch-env')
    else writeStorage('dockwatch-env', env)
    set({ selectedEnvironment: env })
  },
  setWsConnected: (connected) => set({ wsConnected: connected }),
  setIsChecking: (checking) => set({ isChecking: checking }),
  setLastChecked: (time) => set({ lastChecked: time }),
  setCheckError: (error) => set({ checkError: error }),
  setPendingCheckScope: (scope) => set({ pendingCheckScope: scope }),
  setHasHydratedResults: (hydrated) => set({ hasHydratedResults: hydrated }),
  setAutoRefresh: (on) => set({ autoRefresh: on }),
  setAutoRefreshInterval: (interval) => set({ autoRefreshInterval: interval }),
  setScanResult: (name, result) =>
    set((state) => ({ scannedContainers: { ...state.scannedContainers, [name]: result } })),
  clearScanResult: (name) =>
    set((state) => {
      const next = { ...state.scannedContainers }
      delete next[name]
      return {
        scannedContainers: next,
        expandedScan: state.expandedScan === name ? null : state.expandedScan,
      }
    }),
  setScanning: (name, scanning) =>
    set((state) => ({
      scanningContainers: { ...state.scanningContainers, [name]: scanning },
    })),
  setExpandedScan: (name) => set({ expandedScan: name }),
  resetTransientState: () => {
    invalidateInflightRequests()
    set({
      results: [],
      wsConnected: false,
      isChecking: false,
      lastChecked: null,
      checkError: null,
      pendingCheckScope: null,
      hasHydratedResults: false,
      scannedContainers: {},
      scanningContainers: {},
      expandedScan: null,
    })
  },
}))

export function resetDashboardStore(): void {
  useDashboardStore.getState().resetTransientState()
}

async function fetchAndApplyCachedResults(
  capturedEpoch: number,
  requestId: number,
  allowDuringCheckId?: number,
): Promise<UpdateResult[]> {
  if (capturedEpoch !== sessionEpoch) {
    return []
  }
  latestCacheRequestId = requestId
  const cached = await api.containers.list()

  if (capturedEpoch !== sessionEpoch) {
    return []
  }
  const supersededByActiveCheck =
    activeCheckId !== 0 &&
    activeCheckId !== allowDuringCheckId &&
    requestId < activeCheckId
  if (
    requestId !== latestCacheRequestId ||
    requestId < latestAppliedWriteId ||
    supersededByActiveCheck
  ) {
    return useDashboardStore.getState().results
  }

  useDashboardStore.getState().setResults(cached)
  return cached
}

export async function reconcileCachedResults(): Promise<UpdateResult[]> {
  const capturedEpoch = sessionEpoch
  const requestId = ++nextRequestId
  return fetchAndApplyCachedResults(capturedEpoch, requestId)
}

function isSameCheckScope(a: CheckScope | null, b: CheckScope): boolean {
  if (!a) return false
  return a.source === b.source && (a.environment ?? null) === (b.environment ?? null)
}

export async function runDashboardCheck(options?: {
  source?: string
  environment?: string | null
  canScan?: boolean
  silentConflict?: boolean
}): Promise<UpdateResult[]> {
  const store = useDashboardStore.getState()
  const source = options?.source ?? store.selectedSource
  const rawEnv = options?.environment !== undefined ? options.environment : store.selectedEnvironment
  const environment = source === 'portainer' || source === 'all' ? rawEnv : null
  const scope: CheckScope = { source, environment }

  if (options?.canScan === false) {
    const capturedEpoch = sessionEpoch
    const requestId = ++nextRequestId
    try {
      return await fetchAndApplyCachedResults(capturedEpoch, requestId)
    } catch (e) {
      if (
        capturedEpoch === sessionEpoch &&
        requestId === latestCacheRequestId &&
        requestId >= latestAppliedWriteId &&
        activeCheckId === 0
      ) {
        useDashboardStore.getState().setCheckError(
          e instanceof Error ? e.message : 'Failed to load containers.',
        )
      }
      throw e
    }
  }

  if (
    inflightCheck &&
    inflightCheckEpoch === sessionEpoch &&
    isSameCheckScope(inflightCheckScope, scope)
  ) {
    return inflightCheck
  }

  const taskEpoch = sessionEpoch
  const taskId = ++nextRequestId
  activeCheckId = taskId
  inflightCheckEpoch = taskEpoch
  inflightCheckScope = scope

  store.setCheckError(null)
  store.setPendingCheckScope(scope)
  store.setIsChecking(true)

  const isCurrentCheck = () => taskEpoch === sessionEpoch && activeCheckId === taskId

  const task = (async () => {
    try {
      const data = await api.containers.check(source, environment ?? undefined)
      if (!isCurrentCheck()) {
        return taskEpoch === sessionEpoch ? useDashboardStore.getState().results : []
      }
      const current = useDashboardStore.getState()
      current.applyCheckResults(data, scope)
      current.setLastChecked(new Date().toISOString())
      current.setCheckError(null)
      return data
    } catch (e) {
      if (!isCurrentCheck()) {
        if (e instanceof ApiError && (e.status === 409 || e.status === 403)) {
          return taskEpoch === sessionEpoch ? useDashboardStore.getState().results : []
        }
        throw e
      }
      if (e instanceof ApiError && (e.status === 409 || e.status === 403)) {
        const fallbackReqId = ++nextRequestId
        const cached = await fetchAndApplyCachedResults(taskEpoch, fallbackReqId, taskId).catch(
          () => (taskEpoch === sessionEpoch ? useDashboardStore.getState().results : []),
        )
        if (!isCurrentCheck()) {
          return taskEpoch === sessionEpoch ? useDashboardStore.getState().results : []
        }
        if (e.status === 409 && !options?.silentConflict) {
          useDashboardStore.getState().setCheckError(e.message)
        }
        return cached
      }
      useDashboardStore.getState().setCheckError(
        e instanceof Error ? e.message : 'Container check failed.',
      )
      throw e
    } finally {
      if (isCurrentCheck()) {
        const current = useDashboardStore.getState()
        current.setPendingCheckScope(null)
        current.setIsChecking(false)
        inflightCheck = null
        inflightCheckEpoch = -1
        inflightCheckScope = null
        activeCheckId = 0

        const pendingQueued = queuedRefresh
        queuedRefresh = null
        if (pendingQueued && pendingQueued.epoch === sessionEpoch) {
          void runDashboardCheck({ silentConflict: true })
            .catch(() => {})
            .finally(() => pendingQueued.resolve())
        } else if (pendingQueued) {
          pendingQueued.resolve()
        }
      }
    }
  })()

  inflightCheck = task
  return task
}

/** Re-run a check for the current source and push fresh results into the store.
 * Coalesces concurrent calls and falls back to cached GET /api/containers on
 * 409 Conflict (check already running) or 403 Forbidden (no scan_containers). */
export async function refreshDashboardResults(): Promise<void> {
  const callerEpoch = sessionEpoch
  if (inflightCheck && inflightCheckEpoch === callerEpoch) {
    if (!queuedRefresh || queuedRefresh.epoch !== callerEpoch) {
      let resolveQueued!: () => void
      const promise = new Promise<void>((resolve) => {
        resolveQueued = resolve
      })
      queuedRefresh = {
        epoch: callerEpoch,
        requestId: ++nextRequestId,
        promise,
        resolve: resolveQueued,
      }
    }
    await queuedRefresh.promise
    return
  }
  await runDashboardCheck({ silentConflict: true }).catch(() => {})
}
