import { useEffect } from 'react'
import { api } from '../api/client'
import type { HealthStateRecord, TrivyScanResult, UpdateResult, WsMessage } from '../types'
import {
  patchHealthStates,
  reconcileCachedResults,
  refreshDashboardResults,
  useDashboardStore,
} from '../store/dashboardStore'

export const WS_INITIAL_RECONNECT_MS = 2000
export const WS_MAX_RECONNECT_MS = 30000
export const WS_POLICY_VIOLATION_CODE = 1008

export function computeNextReconnectDelay(currentDelay: number, jitterRatio = 0): number {
  const base = Math.min(Math.max(currentDelay, WS_INITIAL_RECONNECT_MS) * 1.5, WS_MAX_RECONNECT_MS)
  const jitter = Math.max(0, Math.min(jitterRatio, 1)) * 250
  return Math.min(Math.round(base + jitter), WS_MAX_RECONNECT_MS)
}

export function dispatchWsMessage(
  rawData: string,
  deps: {
    onRefresh?: () => void
  } = {},
): void {
  const triggerRefresh = deps.onRefresh ?? (() => void refreshDashboardResults())
  let msg: WsMessage
  try {
    msg = JSON.parse(rawData) as WsMessage
  } catch {
    return
  }
  if (!msg || typeof msg.type !== 'string') return
  const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : {}
  const store = useDashboardStore.getState()

  switch (msg.type) {
    case 'check_started':
      store.setIsChecking(true)
      break
    case 'check_complete': {
      const results = Array.isArray(payload.results) ? (payload.results as UpdateResult[]) : []
      store.applyCheckResults(results, store.pendingCheckScope)
      store.setIsChecking(false)
      store.setLastChecked(new Date().toISOString())
      store.setCheckError(null)
      break
    }
    case 'container_updated':
      store.setIsChecking(false)
      triggerRefresh()
      break
    case 'container_deleted': {
      if (typeof payload.name === 'string' && payload.name) {
        store.removeContainerResult(payload.name)
      }
      break
    }
    case 'health_updated': {
      const states = Array.isArray(payload.states) ? (payload.states as HealthStateRecord[]) : []
      if (states.length > 0) {
        store.setResults(patchHealthStates(store.results, states))
      }
      break
    }
    case 'health_restarted':
      triggerRefresh()
      break
    case 'scan_started': {
      if (typeof payload.name === 'string' && payload.name) {
        store.setScanning(payload.name, true)
      }
      break
    }
    case 'scan_complete': {
      if (typeof payload.name === 'string' && payload.name) {
        store.setScanning(payload.name, false)
        if (payload.result && typeof payload.result === 'object') {
          store.setScanResult(payload.name, payload.result as TrivyScanResult)
        }
      }
      break
    }
    case 'prune_started':
    case 'prune_complete':
      break
    case 'error': {
      store.setIsChecking(false)
      const errText =
        typeof payload.message === 'string'
          ? payload.message
          : typeof payload.detail === 'string'
            ? payload.detail
            : null
      if (errText) store.setCheckError(errText)
      break
    }
  }
}

export interface SocketLike {
  readonly readyState: number
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onopen: ((event: any) => any) | null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onmessage: ((event: any) => any) | null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onclose: ((event: any) => any) | null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onerror: ((event: any) => any) | null
  close: () => void
}

export interface WsControllerDeps {
  createSocket: () => SocketLike
  onReconcile?: () => Promise<unknown>
  onRefresh?: () => void
  checkSession?: () => Promise<{ authenticated: boolean }>
  onUnauthorized?: () => void
  scheduleTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  cancelTimer?: (id: ReturnType<typeof setTimeout> | undefined) => void
  jitter?: () => number
}

export function createWsController(deps: WsControllerDeps) {
  const scheduleTimer = deps.scheduleTimer ?? setTimeout
  const cancelTimer = deps.cancelTimer ?? clearTimeout
  const onReconcile = deps.onReconcile ?? (() => reconcileCachedResults())
  const checkSession = deps.checkSession ?? (() => api.auth.session())
  const onUnauthorized =
    deps.onUnauthorized ??
    (() => {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('dockwatch:unauthorized'))
      }
    })
  const jitter = deps.jitter ?? Math.random

  let currentSocket: SocketLike | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let reconnectDelay = WS_INITIAL_RECONNECT_MS
  let disposed = false
  let hadDisconnect = false
  let policyBlocked = false

  const clearPendingTimer = () => {
    if (reconnectTimer !== undefined) {
      cancelTimer(reconnectTimer)
      reconnectTimer = undefined
    }
  }

  const teardownCurrentSocket = () => {
    const prev = currentSocket
    currentSocket = null
    if (prev) {
      prev.onopen = null
      prev.onmessage = null
      prev.onclose = null
      prev.onerror = null
      try {
        prev.close()
      } catch {
        /* ignore close errors */
      }
    }
  }

  const connect = () => {
    if (disposed) return
    clearPendingTimer()
    teardownCurrentSocket()
    policyBlocked = false

    const ws = deps.createSocket()
    currentSocket = ws

    ws.onopen = () => {
      if (disposed || currentSocket !== ws) return
      useDashboardStore.getState().setWsConnected(true)
      reconnectDelay = WS_INITIAL_RECONNECT_MS
      if (hadDisconnect) {
        hadDisconnect = false
        void onReconcile().catch(() => {})
      }
    }

    ws.onmessage = (event) => {
      if (disposed || currentSocket !== ws) return
      dispatchWsMessage(event.data, { onRefresh: deps.onRefresh })
    }

    ws.onclose = (event) => {
      if (disposed || currentSocket !== ws) return
      currentSocket = null
      const store = useDashboardStore.getState()
      store.setWsConnected(false)
      // If a server-broadcast check_started left isChecking=true before the
      // socket dropped (and no local HTTP check is awaiting response), clear
      // it so the dashboard does not stay permanently locked in "Checking...".
      if (store.isChecking && !store.pendingCheckScope) {
        store.setIsChecking(false)
      }
      hadDisconnect = true

      if (event?.code === WS_POLICY_VIOLATION_CODE) {
        policyBlocked = true
        void checkSession()
          .then((res) => {
            if (disposed) return
            if (!res.authenticated) onUnauthorized()
          })
          .catch(() => {
            if (!disposed) onUnauthorized()
          })
        return
      }

      const delay = reconnectDelay
      reconnectDelay = computeNextReconnectDelay(reconnectDelay, jitter())
      reconnectTimer = scheduleTimer(() => {
        reconnectTimer = undefined
        connect()
      }, delay)
    }

    ws.onerror = () => {
      if (disposed || currentSocket !== ws) return
      try {
        ws.close()
      } catch {
        /* ignore */
      }
    }
  }

  const reconnectNowIfClosed = () => {
    if (disposed || policyBlocked) return
    // WebSocket.OPEN === 1, WebSocket.CONNECTING === 0
    if (currentSocket && (currentSocket.readyState === 0 || currentSocket.readyState === 1)) {
      return
    }
    reconnectDelay = WS_INITIAL_RECONNECT_MS
    connect()
  }

  const dispose = () => {
    disposed = true
    clearPendingTimer()
    teardownCurrentSocket()
    useDashboardStore.getState().setWsConnected(false)
  }

  return {
    connect,
    reconnectNowIfClosed,
    dispose,
  }
}

export function useWebSocket() {
  useEffect(() => {
    const controller = createWsController({
      createSocket: () => {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
        return new WebSocket(`${protocol}//${window.location.host}/ws`)
      },
    })

    controller.connect()

    const onOnline = () => controller.reconnectNowIfClosed()
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        controller.reconnectNowIfClosed()
      }
    }

    window.addEventListener('online', onOnline)
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      window.removeEventListener('online', onOnline)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      controller.dispose()
    }
  }, [])
}
