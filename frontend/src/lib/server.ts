/* The server when it is not beside the app: the app on GitHub Pages, the API on Supabase
 * (docs/SUPABASE.md). VITE_API_URL names it at build time; without it everything here is inert and
 * the app talks to its own origin with a session cookie, as every other install does.
 *
 * A cookie of another site is one browsers drop, so the app keeps the session itself: it sends it
 * as X-OpenGym-Session, and an answer that would have set the cookie carries the new one back in
 * the same header (empty: signed out). It sits in localStorage, where a cookie would have been out
 * of a script's reach; docs/SUPABASE.md says what that means for a github.io address. */
type Env = Record<string, string | undefined>
const ENV: Env = (import.meta as unknown as { env?: Env }).env || {}
export const SERVER = ENV.VITE_MOBILE === '1' ? '' : String(ENV.VITE_API_URL || '').trim().replace(/\/+$/, '')

const KEY = 'gym_session'
const HEADER = 'X-OpenGym-Session'
// The service worker has no localStorage: what it needs to reach the server waits in this cache
// (public/sw.js, pushsubscriptionchange).
const DEVICE_CACHE = 'opengym-device'
export const SERVER_URL = '/opengym-server'

let memory = ''   // private windows that refuse localStorage: the session lasts as long as the page
export function session(): string {
  try { return localStorage.getItem(KEY) || memory } catch { return memory }
}
export function setSession(token: string) {
  memory = token
  try { if (token) localStorage.setItem(KEY, token); else localStorage.removeItem(KEY) } catch { /* kept in memory */ }
  shareWithWorker()
}
function shareWithWorker() {
  try {
    if (typeof caches === 'undefined') return
    void caches.open(DEVICE_CACHE).then(c => c.put(SERVER_URL, new Response(JSON.stringify({ base: SERVER, session: session() })))).catch(() => {})
  } catch { /* no Cache API: the next start sends the subscription again */ }
}

/** What a request to the server carries. Sent empty when signed out: it says that this app keeps
 *  the session, so the answer has to come back in the header and not as a cookie. */
export const sessionHeaders = (): Record<string, string> => (SERVER ? { [HEADER]: session() } : {})

/** Takes the session an answer brought, if it brought one. */
export function takeSession(read: (name: string) => string | null | undefined) {
  if (!SERVER) return
  let token: string | null | undefined
  try { token = read(HEADER) } catch { return }
  if (typeof token === 'string' && token !== session()) setSession(token)
}

/* A sign-in that leaves for another site (the identity provider, Strava) has to start and end at
 * the server's own address, where no header can be sent. So the page posts itself there with the
 * session, and comes back with a one-time code that only this tab can trade for the new one. */
const HOP = 'gym_hop'
const b64u = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

export async function leaveFor(to: string, submit = (f: HTMLFormElement) => f.submit()) {
  const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)))
  const challenge = b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
  sessionStorage.setItem(HOP, verifier)
  const form = document.createElement('form')
  form.method = 'POST'
  form.action = SERVER + '/__go'
  form.hidden = true
  for (const [name, value] of Object.entries({ to, challenge, session: session() })) {
    const i = document.createElement('input')
    i.type = 'hidden'; i.name = name; i.value = value
    form.append(i)
  }
  document.body.append(form)
  submit(form)
}

/** Back from such a trip: trades the code in the address for the session. Run before anything asks
 *  the server who is signed in. */
export async function finishReturn(loc: Location = location, hist: History = history, fetchImpl: typeof fetch = fetch) {
  if (!SERVER) return
  shareWithWorker()
  const q = new URLSearchParams(loc.search)
  const code = q.get('hop')
  if (!code) return
  q.delete('hop')
  const rest = q.toString()
  try { hist.replaceState(hist.state, '', loc.pathname + (rest ? '?' + rest : '') + loc.hash) } catch { /* the code is used up either way */ }
  const verifier = sessionStorage.getItem(HOP)
  sessionStorage.removeItem(HOP)
  if (!verifier) return
  try {
    const r = await fetchImpl(SERVER + '/__redeem', { method: 'POST', headers: { 'Content-Type': 'application/json', ...sessionHeaders() }, body: JSON.stringify({ code, verifier }) })
    takeSession(n => r.headers.get(n))
  } catch { /* offline just now: signed out, and the button is there again */ }
}
