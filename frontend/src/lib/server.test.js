// @vitest-environment happy-dom
// The app with its server on another site (lib/server.ts, docs/SUPABASE.md).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const BASE = 'https://x.supabase.co/functions/v1/opengym'
const answer = (body, headers = {}, status = 200) => new Response(JSON.stringify(body), { status, headers })
async function load(url = BASE + '/') {
  vi.resetModules()
  vi.stubEnv('VITE_API_URL', url)
  return { ...(await import('./server.ts')), ...(await import('./api.js')), ...(await import('./oidc.js')) }
}
beforeEach(() => { localStorage.clear(); sessionStorage.clear(); history.replaceState(null, '', '/') })
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); document.querySelectorAll('form').forEach(f => f.remove()) })

describe('a server on another site', () => {
  it('sends the session it was given, and an empty one when signed out', async () => {
    const seen = []
    vi.stubGlobal('fetch', vi.fn(async (url, init) => { seen.push([url, init.headers['X-OpenGym-Session']]); return answer({ ok: true }, seen.length === 1 ? { 'X-OpenGym-Session': 'u:1:sig' } : seen.length === 3 ? { 'X-OpenGym-Session': '' } : {}) }))
    const m = await load()
    await m.api('/api/login/password', { method: 'POST', body: '{}' })
    await m.api('/api/me')
    await m.api('/api/logout', { method: 'POST', body: '{}' })
    await m.api('/api/config')
    expect(seen).toEqual([[BASE + '/api/login/password', ''], [BASE + '/api/me', 'u:1:sig'], [BASE + '/api/logout', 'u:1:sig'], [BASE + '/api/config', '']])
    expect(localStorage.getItem('gym_session')).toBe(null)
  })
  it('keeps the session when an answer says nothing about it', async () => {
    const m = await load()
    m.setSession('u:1:sig')
    vi.stubGlobal('fetch', vi.fn(async () => answer({ error: 'not found' }, {}, 404)))
    await expect(m.api('/api/x')).rejects.toMatchObject({ status: 404 })
    expect(m.session()).toBe('u:1:sig')
  })
  it('never gives it to a paired phone\'s server', async () => {
    const m = await load()
    m.setSession('u:1:sig')
    m.setRemoteAuth('https://gym.example', 'tok')
    const f = vi.fn(async () => answer({ ok: true }, { 'X-OpenGym-Session': 'evil' }))
    vi.stubGlobal('fetch', f)
    await m.api('/api/me')
    expect(f.mock.calls[0][0]).toBe('https://gym.example/api/me')
    expect(f.mock.calls[0][1].headers['X-OpenGym-Session']).toBe(undefined)
    expect(m.session()).toBe('u:1:sig')
  })
  it('leaves for the provider by posting itself to the server, and comes back with a code for this tab', async () => {
    const m = await load()
    m.setSession('u:1:sig')
    let form
    await m.leaveFor('/api/oidc/start', f => { form = f })
    expect(form.action).toBe(BASE + '/__go')
    expect(Object.fromEntries([...form.elements].map(i => [i.name, i.value]))).toMatchObject({ to: '/api/oidc/start', session: 'u:1:sig' })
    history.replaceState(null, '', '/?oidc=signed-in&hop=CODE#/')
    const f = vi.fn(async () => answer({ ok: true }, { 'X-OpenGym-Session': 'u:2:sig' }))
    await m.finishReturn(location, history, f)
    expect(f.mock.calls[0][0]).toBe(BASE + '/__redeem')
    expect(JSON.parse(f.mock.calls[0][1].body)).toEqual({ code: 'CODE', verifier: expect.stringMatching(/^[\w-]{43}$/) })
    expect(m.session()).toBe('u:2:sig')
    expect(location.search).toBe('?oidc=signed-in')
    expect(sessionStorage.length).toBe(0)
  })
  it('ignores a code this tab never asked for', async () => {
    const m = await load()
    history.replaceState(null, '', '/?hop=CODE')
    const f = vi.fn()
    await m.finishReturn(location, history, f)
    expect(f).not.toHaveBeenCalled()
    expect(location.search).toBe('')
  })
})

it('without VITE_API_URL nothing changes: its own origin, no header, no stored session', async () => {
  const f = vi.fn(async () => answer({ ok: true }, { 'X-OpenGym-Session': 'x' }))
  vi.stubGlobal('fetch', f)
  const m = await load('')
  await m.api('/api/me')
  expect(f.mock.calls[0][0]).toBe('/api/me')
  expect(f.mock.calls[0][1].headers).not.toHaveProperty('X-OpenGym-Session')
  expect(localStorage.getItem('gym_session')).toBe(null)
})
