/* The edge function: the openGym server (api/) and its MCP server (mcp/) behind one address.
 *
 *   https://<project>.supabase.co/functions/v1/opengym/api/...   the API, as a Docker instance serves it
 *   .../opengym/mcp                                              the MCP endpoint
 *   .../opengym/__tick                                           called by the database's clock
 *
 * The app is on another site (GitHub Pages), so a session cookie of this one would be a third-party
 * cookie, which browsers drop. The app therefore holds the session itself and sends it as
 * X-OpenGym-Session; here it becomes the cookie the server knows, and the cookie the server sets
 * goes back the same way. Only for the app's own origin, which no other page can claim. */
import { process as proc, FUNCTION } from './process.js';
import { configure, transact, lease, getObject, host, jobs, tickSecret } from './store.js';
import { files, ROOT } from './fs.js';
import fs from './fs.js';
import { handler, makeReq, Res } from './http.js';
import webpush from 'web-push';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import catalogueHashes from '../../api/library/catalogue-hashes.json' with { type: 'text' };
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';

const env = proc.env;
const ORIGIN = String(env.ORIGIN || '').replace(/\/+$/, '');
const APP = ORIGIN + String(env.BASE_PATH || '').replace(/\/+$/, '');
const API = String(env.API_PUBLIC_URL || '').replace(/\/+$/, '');
const SESSION = 'x-opengym-session';
const COOKIE = /^https:/i.test(ORIGIN) ? '__Host-gymsid' : 'gymsid';
const JSON_MAX = 5 * 1024 * 1024 + 1;     // server.js MAX_BODY
const PRECISE_MS = 100000;       // how far ahead this isolate waits for a rest timer by itself

/* ---------- work that outlives its request ---------- */
let running = 0;
function background(p) {
  running++;
  const q = Promise.resolve(p).finally(() => { running--; });
  globalThis.EdgeRuntime?.waitUntil?.(q);
  return q;
}
// The database's clock looks every five seconds; an isolate that is up anyway is there on the second.
let alarm = null, alarmAt = 0;
function wakeAt(at) {
  if (at == null || at - Date.now() > PRECISE_MS || (alarm && alarmAt <= at)) return;
  clearTimeout(alarm);
  alarmAt = at;
  const p = new Promise(r => { alarm = setTimeout(() => { alarm = null; r(tick()); }, Math.max(0, at - Date.now()) + 50); });
  globalThis.EdgeRuntime?.waitUntil?.(p.catch(e => console.error('tick', e)));
}
const secretKeys = () => { try { return Object.values(JSON.parse(env.SUPABASE_SECRET_KEYS))[0]; } catch { return ''; } };
configure({
  url: String(env.OPENGYM_URL || env.SUPABASE_URL || '').replace(/\/+$/, ''),
  key: env.SUPABASE_SERVICE_ROLE_KEY || secretKeys() || '',
  bucket: 'opengym', tickUrl: API + '/__tick', background, wakeAt, busy: () => running > 0,
});
globalThis.__OPENGYM_HOST__ = host;
// The one file the server reads from beside its own code: which pictures are the catalogue's.
files.set(path.join(path.dirname(fileURLToPath(import.meta.url)), 'catalogue-hashes.json'), { data: catalogueHashes, size: catalogueHashes.length, mtimeMs: 0, ver: 0, used: 0 });

/* ---------- start ---------- */
let booted = null, mcp = null, media = null;
async function start() {
  // Made before the server reads them, so two isolates starting at once agree on one of each.
  await transact(() => {
    fs.mkdirSync(ROOT + 'mem', { recursive: true });
    if (!fs.existsSync(ROOT + 'secret')) fs.writeFileSync(ROOT + 'secret', Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex'));
    if (!fs.existsSync(ROOT + 'vapid.json')) fs.writeFileSync(ROOT + 'vapid.json', JSON.stringify(webpush.generateVAPIDKeys()));
  });
  let server;
  await transact(() => (server ??= import('../../api/server.js')));
  media = await import('../../api/media.js');
  if (/^(1|true|yes|on)$/i.test(env.MCP || '')) {
    const { createMcpHandler } = await import('../../mcp/src/http.js');
    mcp = createMcpHandler({
      apiUrl: API, allowedOrigins: [ORIGIN], publicOrigin: API, basePath: '',
      fetchImpl: (u, init) => api(new Request(u, init), new URL(u).pathname.slice(new URL(API).pathname.length)),
      respond: async (mcpServer, req, res, body) => {
        const t = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        await mcpServer.connect(t);
        const r = await t.handleRequest(new Request(API + '/mcp', { method: 'POST', headers: req.headers, body: JSON.stringify(body) }), { parsedBody: body });
        res.writeHead(r.status, Object.fromEntries(r.headers));
        res.end(Buffer.from(await r.arrayBuffer()));
      },
    });
  }
}
const boot = () => (booted ??= start().catch(e => { booted = null; throw e; }));

/* ---------- requests ---------- */
const plain = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', ...headers } });

function nodeHeaders(request) {
  const h = Object.fromEntries(request.headers);
  // The address a sign-in is throttled by. Cloudflare, in front of Supabase, sets the first one and
  // overwrites what a caller sent; of a forwarded list only the first entry names the caller.
  const ip = h['cf-connecting-ip'] || String(h['x-forwarded-for'] || '').split(',')[0].trim();
  h['x-forwarded-for'] = h['x-real-ip'] = ip;
  // The header is the app saying that it keeps the session itself; it is there, empty, when signed out.
  const fromApp = h.origin === ORIGIN && h[SESSION] != null;
  if (fromApp) h['sec-fetch-site'] = 'same-origin';
  if (h[SESSION]) h.cookie = `${COOKIE}=${h[SESSION]}`;
  delete h[SESSION];
  return { h, ip, fromApp };
}
/** The state document of whoever is asking: nearly every request reads it, so it is fetched along. */
function wanted(h, path) {
  const token = /gymsid=([^;]+)/.exec(h.cookie || '')?.[1] || /^Bearer ([^o].*)$/.exec(h.authorization || '')?.[1] || '';
  const uid = token.split(':')[0];
  return /^[A-Za-z0-9_-]{1,64}$/.test(uid) && token.includes(':') && /^\/api\/(data|coach|sharing|integrations|media)/.test(path) ? [`${ROOT}state-${uid}.json`] : [];
}
async function toResponse(out, fromApp) {
  const headers = new Headers();
  for (const [k, v] of out.headers) {
    if (k === 'content-length' || k === 'connection') continue;
    for (const one of Array.isArray(v) ? v : [v]) {
      if (k === 'set-cookie' && fromApp) {
        const m = /^(?:__Host-)?gymsid=([^;]*)/.exec(one);
        if (m) { if (one.startsWith(COOKIE + '=')) headers.set('X-OpenGym-Session', m[1]); continue; }
      }
      headers.append(k, String(one));
    }
  }
  if (!headers.has('access-control-allow-origin')) headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Expose-Headers', 'X-OpenGym-Session, Content-Length, Retry-After, ETag, WWW-Authenticate, Mcp-Session-Id');
  if (out.object) {
    const n = out.node;
    if (n.data != null) return new Response(n.data, { status: out.status, headers });
    const r = await getObject(n.obj);
    headers.set('Content-Length', String(n.size));
    return new Response(r.body, { status: out.status, headers });
  }
  return new Response([101, 204, 205, 304].includes(out.status) ? null : out.body, { status: out.status, headers });
}
/** The body, or null when the client went away while sending it. Past `cap` the rest is not read, and
 *  what there is goes to the server, which refuses it as too large. */
async function bodyOf(request, cap = JSON_MAX) {
  if (!request.body) return Buffer.alloc(0);
  const parts = []; let size = 0;
  try {
    for await (const c of request.body) { parts.push(c); size += c.length; if (size > cap) break; }
  } catch (e) { console.warn(request.method, new URL(request.url).pathname, 'client went away mid-body:', e.message); return null; }
  return Buffer.concat(parts);
}
/** A question from another origin than the app's (a paired phone): the server answers it itself. */
async function preflight(request, path) {
  const res = new Res();
  await handler(makeReq({ method: 'OPTIONS', url: path, headers: Object.fromEntries(request.headers), body: null }), res);
  return toResponse(await res.done, false);
}
async function api(request, path) {
  const { h, ip, fromApp } = nodeHeaders(request);
  // An upload that says it is over the limit is refused by the server from its headers: not read here.
  const type = path.startsWith('/api/media/') && media.MEDIA_TYPES[String(h['content-type']).split(';')[0].trim().toLowerCase()];
  const cap = type ? media.mediaLimits(env)[{ video: 'videoMB', gif: 'gifMB', audio: 'audioMB' }[type.kind] || 'imageMB'] * 1048576 : JSON_MAX;
  const body = type && Number(h['content-length']) > cap ? Buffer.alloc(0) : await bodyOf(request, cap);
  if (!body) return plain(400, { error: 'client went away' });
  const url = path + new URL(request.url).search;
  const out = await transact(async () => {
    const req = makeReq({ method: request.method, url, headers: { ...h }, body, ip });
    const res = new Res();
    await handler(req, res);
    const r = await res.done;
    if (r.object) r.node = files.get(r.object);
    return r;
  }, { need: wanted(h, path), limitMs: 130000 });
  return toResponse(out, fromApp);
}
async function mcpRequest(request, path) {
  if (!mcp) return plain(404, { error: 'not found' });
  const { h, ip } = nodeHeaders(request);
  const body = await bodyOf(request);
  if (!body) return plain(400, { error: 'client went away' });
  const res = new Res();
  mcp(makeReq({ method: request.method, url: path, headers: h, body, ip }), res).catch(e => { console.error('mcp', e); if (!res.headersSent) res.writeHead(500); res.end(); });
  return toResponse(await res.done, false);
}

/* ---------- the clock ---------- */
async function tick() {
  if (!(await lease(60))) return false;
  try {
    await transact(async () => {
      const file = ROOT + 'mem/clock.json';
      let last = {};
      try { last = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* the first tick */ }
      const now = Date.now();
      for (const [i, j] of jobs.entries()) {
        // Half a second of slack: the clock that calls is not this isolate's.
        if (now - (last[i] || 0) < j.ms - 500) continue;
        if (j.ms >= 60000) last[i] = now;      // what runs on every tick needs no note of when
        try { await j.fn(); } catch (e) { console.error('scheduled job', i, e); }
      }
      fs.writeFileSync(file, JSON.stringify(last));
    }, { limitMs: 100000 });
  } finally { await lease(0); }
  return true;
}

export async function handle(request) {
  try {
    const url = new URL(request.url);
    // Supabase hands the function its own name as the first segment, the local runner the full path.
    const path = url.pathname.replace(new RegExp(`^(/functions/v1)?/${FUNCTION}(?=/|$)`), '') || '/';
    if (request.method === 'OPTIONS' && request.headers.get('origin') !== ORIGIN) { await boot(); return await preflight(request, path); }
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: {
        'Access-Control-Allow-Origin': ORIGIN, Vary: 'Origin', 'Access-Control-Max-Age': '86400',
        'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-OpenGym-Session, X-OpenGym-Account, If-Match, Content-Encoding, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
      } });
    }
    if (path === '/') return new Response(null, { status: 302, headers: { Location: APP + '/' } });
    await boot();
    if (path === '/__tick') {
      if (request.method !== 'POST' || !tickSecret || request.headers.get('x-opengym-tick') !== tickSecret) return plain(404, { error: 'not found' });
      return plain(200, { ok: await tick() });
    }
    if (path === '/mcp' || path.startsWith('/mcp/')) return await mcpRequest(request, path);
    return await api(request, path);
  } catch (e) {
    if (e?.code === 'CONFLICT') return plain(503, { error: 'the server is busy, try again in a moment', code: 'busy' }, { 'Retry-After': '2' });
    console.error(request.method, new URL(request.url).pathname, e);
    return plain(500, { error: 'server error' });
  }
}
Deno.serve({ port: Number(env.OPENGYM_PORT ?? 8000) }, handle);
