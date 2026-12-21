import type { UpdateResult, DockwatchSettings, PortainerEnvironment, TrivyScanResult, ComposeDetectResult, ComposeProjectConfig, UserRecord, RoleRecord, SessionUser, UpdateHistoryEntry, HealthStateRecord, PrunePreview } from '../types'

class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

export function formatApiErrorDetail(body: unknown, statusText: string, status: number): string {
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>
    const detail = record.detail
    if (typeof detail === 'string' && detail.trim()) return detail
    if (Array.isArray(detail) && detail.length > 0) {
      const parts = detail
        .map((item) => {
          if (typeof item === 'string' && item.trim()) return item
          if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).msg === 'string') {
            const rawLoc = (item as Record<string, unknown>).loc
            const loc = Array.isArray(rawLoc)
              ? rawLoc.filter((part) => part !== 'body').join('.')
              : ''
            const msg = ((item as Record<string, unknown>).msg as string).trim()
            return loc ? `${loc}: ${msg}` : msg
          }
          return null
        })
        .filter((part): part is string => Boolean(part))
      if (parts.length > 0) return parts.join('; ')
    }
    if (typeof record.message === 'string' && record.message.trim()) return record.message
    if (typeof record.error === 'string' && record.error.trim()) return record.error
  }
  if (statusText && statusText.trim()) return statusText
  return `Request failed (HTTP ${status})`
}

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const { headers: optionHeaders, ...restOptions } = options ?? {}
  const headers: HeadersInit = {
    ...(restOptions.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...optionHeaders,
  }
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...restOptions,
    headers,
  })
  if (!res.ok) {
    if (res.status === 401 && url !== '/api/auth/login' && url !== '/api/auth/session') {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('dockwatch:unauthorized'))
      }
    }
    const text = await res.text().catch(() => '')
    let body: unknown = null
    if (text) {
      try {
        body = JSON.parse(text)
      } catch {
        body = null
      }
    }
    throw new ApiError(formatApiErrorDetail(body, res.statusText, res.status), res.status)
  }
  if (res.status === 204) return undefined as T
  const text = await res.text()
  if (!text) return undefined as T
  try {
    return JSON.parse(text) as T
  } catch {
    throw new ApiError(`Invalid JSON response from server (HTTP ${res.status})`, res.status)
  }
}

export const api = {
  version: () => request<{ version: string }>('/api/version'),
  containers: {
    list: () => request<UpdateResult[]>('/api/containers'),
    check: (source = 'local', environment?: string) => {
      const params = new URLSearchParams({ source })
      if (environment) params.set('environment', environment)
      return request<UpdateResult[]>(`/api/containers/check?${params}`, { method: 'POST' })
    },
    update: (name: string) =>
      request<{
        ok: boolean
        plan: { name: string; success: boolean; message: string; details: string[]; rollback_message: string | null }
      }>(`/api/containers/${encodeURIComponent(name)}/update`, { method: 'POST' }),
    pin: (name: string) =>
      request<{ ok: boolean; pinned: string[] }>(`/api/containers/${encodeURIComponent(name)}/pin`, { method: 'POST' }),
    unpin: (name: string) =>
      request<{ ok: boolean; pinned: string[] }>(`/api/containers/${encodeURIComponent(name)}/pin`, { method: 'DELETE' }),
    enableAutoUpdate: (name: string) =>
      request<{ ok: boolean; auto_update: string[] }>(`/api/containers/${encodeURIComponent(name)}/auto-update`, { method: 'POST' }),
    disableAutoUpdate: (name: string) =>
      request<{ ok: boolean; auto_update: string[] }>(`/api/containers/${encodeURIComponent(name)}/auto-update`, { method: 'DELETE' }),
    enableHealthRestart: (name: string) =>
      request<{ ok: boolean; health_restart: string[] }>(`/api/containers/${encodeURIComponent(name)}/health-restart`, { method: 'POST' }),
    disableHealthRestart: (name: string) =>
      request<{ ok: boolean; health_restart: string[] }>(`/api/containers/${encodeURIComponent(name)}/health-restart`, { method: 'DELETE' }),
    scan: (name: string) =>
      request<{ ok: boolean; cached?: boolean; result: TrivyScanResult }>(`/api/containers/${encodeURIComponent(name)}/scan`, { method: 'POST' }),
    getScan: (name: string) =>
      request<{ ok: boolean; result?: TrivyScanResult; message?: string }>(`/api/containers/${encodeURIComponent(name)}/scan`),
    invalidateScan: (name: string) =>
      request<{ ok: boolean; message: string }>(`/api/containers/${encodeURIComponent(name)}/scan`, { method: 'DELETE' }),
    detectCompose: (name: string) =>
      request<ComposeDetectResult>(`/api/containers/${encodeURIComponent(name)}/compose-detect`),
    validateComposeConfig: (name: string, cfg: ComposeProjectConfig) =>
      request<{ warnings: string[] }>(`/api/containers/${encodeURIComponent(name)}/compose-detect/validate`, {
        method: 'POST',
        body: JSON.stringify(cfg),
      }),
    getHistory: (name: string) =>
      request<UpdateHistoryEntry[]>(`/api/containers/${encodeURIComponent(name)}/history`),
    getLogs: (name: string, tail = 200) =>
      request<{ logs: string }>(`/api/containers/${encodeURIComponent(name)}/logs?tail=${tail}`),
    rollback: (name: string) =>
      request<{
        ok: boolean
        plan: { name: string; success: boolean; message: string; details: string[]; rollback_message: string | null }
      }>(`/api/containers/${encodeURIComponent(name)}/rollback`, { method: 'POST' }),
    restart: (name: string) =>
      request<{ ok: boolean; plan: { name: string; success: boolean; message: string } }>(
        `/api/containers/${encodeURIComponent(name)}/restart`,
        { method: 'POST' },
      ),
    deleteContainer: (name: string, force = false) =>
      request<{ ok: boolean; name: string }>(
        `/api/containers/${encodeURIComponent(name)}?force=${force}`,
        { method: 'DELETE' },
      ),
    deleteImage: (name: string, force = false) =>
      request<{ ok: boolean; name: string; image_id: string }>(
        `/api/containers/${encodeURIComponent(name)}/image?force=${force}`,
        { method: 'DELETE' },
      ),
  },
  settings: {
    get: () => request<DockwatchSettings>('/api/settings'),
    update: (data: Partial<DockwatchSettings>) =>
      request<DockwatchSettings>('/api/settings', { method: 'PUT', body: JSON.stringify(data) }),
    testNotification: () =>
      request<{ ok: boolean; message: string }>('/api/settings/test-notification', { method: 'POST' }),
    testPortainer: (url: string, api_key: string) =>
      request<{ ok: boolean; environments: { id: number; name: string }[] }>(
        '/api/settings/test-portainer',
        { method: 'POST', body: JSON.stringify({ url, api_key }) },
      ),
    testDockhand: (url: string, api_token: string) =>
      request<{ ok: boolean; environments: { id: number; name: string }[] }>(
        '/api/settings/test-dockhand',
        { method: 'POST', body: JSON.stringify({ url, api_token }) },
      ),
    testAgent: (name: string) =>
      request<{ ok: boolean; name: string; version?: string; docker?: string; containers: number }>(
        '/api/settings/test-agent',
        { method: 'POST', body: JSON.stringify({ name }) },
      ),
    generateAgentToken: () =>
      request<{ token: string }>('/api/settings/generate-agent-token', { method: 'POST' }),
  },
  environments: {
    list: () =>
      request<{ environments: PortainerEnvironment[]; error?: string }>('/api/environments'),
  },
  health: {
    list: () => request<HealthStateRecord[]>('/api/health/containers'),
    check: () => request<{ ok: boolean; states: HealthStateRecord[] }>('/api/health/check', { method: 'POST' }),
  },
  prune: {
    preview: () => request<{ ok: boolean; preview: PrunePreview }>('/api/prune/preview'),
    run: (body?: { mode?: string; keep_recent?: number }) =>
      request<{ ok: boolean; removed: string[]; failed: [string, string][]; reclaimed_bytes: number }>(
        '/api/prune/images',
        { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) },
      ),
  },
  auth: {
    login: (username: string, password: string) =>
      request<{ ok: boolean; username: string; role: string; permissions: string[]; onboarding_seen: boolean }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      }),
    logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
    session: () => request<SessionUser>('/api/auth/session'),
    register: (username: string, password: string) =>
      request<{ ok: boolean; username: string; role: string; permissions: string[]; onboarding_seen: boolean }>('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      }),
    registrationEnabled: () => request<{ enabled: boolean }>('/api/auth/registration-enabled'),
    recover: (token: string, new_password: string) =>
      request<{ ok: boolean }>('/api/auth/recover', {
        method: 'POST',
        body: JSON.stringify({ token, new_password }),
      }),
  },
  users: {
    list: () => request<UserRecord[]>('/api/users'),
    create: (username: string, password: string, role_name: string) =>
      request<{ ok: boolean; id: number; username: string; role_name: string }>('/api/users', {
        method: 'POST',
        body: JSON.stringify({ username, password, role_name }),
      }),
    updateRole: (id: number, role_name: string) =>
      request<{ ok: boolean; id: number; role_name: string }>(`/api/users/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ role_name }),
      }),
    delete: (id: number) =>
      request<{ ok: boolean; id: number }>(`/api/users/${id}`, { method: 'DELETE' }),
    completeOnboarding: () =>
      request<{ ok: boolean }>('/api/users/me/onboarding-complete', { method: 'POST' }),
  },
  roles: {
    list: () => request<RoleRecord[]>('/api/roles'),
    create: (name: string, permissions: string[]) =>
      request<{ ok: boolean; name: string; permissions: string[]; is_builtin: boolean }>('/api/roles', {
        method: 'POST',
        body: JSON.stringify({ name, permissions }),
      }),
    update: (name: string, permissions: string[]) =>
      request<{ ok: boolean; name: string; permissions: string[]; is_builtin: boolean }>(`/api/roles/${encodeURIComponent(name)}`, {
        method: 'PATCH',
        body: JSON.stringify({ permissions }),
      }),
    delete: (name: string) =>
      request<{ ok: boolean; name: string }>(`/api/roles/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  },
}

export { ApiError }
