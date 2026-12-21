import test from 'node:test'
import assert from 'node:assert/strict'
import { api, ApiError, formatApiErrorDetail } from '../src/api/client'

test('formatApiErrorDetail formats FastAPI strings, 422 arrays, and HTTP/2 empty statusText', () => {
  assert.equal(formatApiErrorDetail({ detail: 'Container not found' }, '', 404), 'Container not found')

  assert.equal(
    formatApiErrorDetail(
      {
        detail: [
          { loc: ['body', 'keep_recent'], msg: 'Input should be greater than or equal to 0' },
          { loc: ['query', 'tail'], msg: 'Input should be less than or equal to 2000' },
        ],
      },
      'Unprocessable Entity',
      422,
    ),
    'keep_recent: Input should be greater than or equal to 0; query.tail: Input should be less than or equal to 2000',
  )

  // HTTP/2 reverse proxy 502 with empty statusText and HTML body (parsed body = null)
  assert.equal(formatApiErrorDetail(null, '', 502), 'Request failed (HTTP 502)')
})

test('api client handles 204 empty responses, merges headers, passes force flags, and rejects non-JSON 200s', async () => {
  const originalFetch = globalThis.fetch
  const calls: { url: string; init?: RequestInit }[] = []

  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, init })

      if (url.includes('/delete-204')) {
        return new Response(null, { status: 204 })
      }
      if (url.startsWith('/api/containers/nginx?force=true')) {
        return new Response(JSON.stringify({ ok: true, name: 'nginx' }), { status: 200 })
      }
      if (url.startsWith('/api/containers/nginx/image?force=true')) {
        return new Response(JSON.stringify({ ok: true, name: 'nginx', image_id: 'sha256:abc' }), {
          status: 200,
        })
      }
      if (url === '/api/settings' && init?.method === 'PUT') {
        return new Response('<html>Bad Gateway</html>', { status: 502, statusText: '' })
      }
      if (url === '/api/version') {
        return new Response('<!doctype html><html>proxy login</html>', { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    const delContainer = await api.containers.deleteContainer('nginx', true)
    assert.equal(delContainer.ok, true)
    assert.equal(calls[0].url, '/api/containers/nginx?force=true')

    const delImg = await api.containers.deleteImage('nginx', true)
    assert.equal(delImg.image_id, 'sha256:abc')
    assert.equal(calls[1].url, '/api/containers/nginx/image?force=true')

    await assert.rejects(
      () => api.settings.update({ webhook_url: 'https://example.com/hook' }),
      (err: unknown) => {
        assert.ok(err instanceof ApiError)
        assert.equal(err.status, 502)
        assert.equal(err.message, 'Request failed (HTTP 502)')
        return true
      },
    )
    // PUT with body sets Content-Type: application/json
    const putHeaders = calls[2].init?.headers as Record<string, string>
    assert.equal(putHeaders['Content-Type'], 'application/json')

    await assert.rejects(
      () => api.version(),
      (err: unknown) => {
        assert.ok(err instanceof ApiError)
        assert.match(err.message, /Invalid JSON response/)
        return true
      },
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})
