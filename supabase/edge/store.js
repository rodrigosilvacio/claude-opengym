/* Transactions over the in-memory files (fs.js), kept in Postgres and Storage.
 *
 * Several isolates run the server at once and share one database. Each keeps a copy of the files,
 * and everything that changes them runs in transact():
 *
 *   1. one at a time in this isolate (the server's code is written for one process),
 *   2. first the copy is brought up to date (opengym_pull),
 *   3. then the work runs, in memory only,
 *   4. then every file it changed is sent in one commit, each with the version it was made from.
 *
 * When another isolate changed one of those files in between, nothing is written: the copy goes
 * back, is read again, and the work runs once more. The same happens when it needed a file whose
 * body was not here yet. So work inside a transaction may run more than once; what must happen once
 * (a push, a webhook) is handed to host.after() and runs after the commit, and an outside call
 * (an OAuth code, which works once) is answered from the first run's tape. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { files, base, ROOT, setMissHandler } from './fs.js';

const LAZY = /^(state-[^/]*\.json|watch-[^/]*\.json|uploads\/|shared\/media\/)/;
const BINARY = /^(uploads\/[^/]+|shared\/media)\/[0-9a-f]{64}\.[a-z0-9]+$/;
const LAZY_KEEP = 48 * 1024 * 1024;      // bodies of lazy files an isolate holds on to
const TRIES = 8;

export const als = new AsyncLocalStorage();
const realFetch = globalThis.fetch.bind(globalThis);
const reloads = [];                       // { prefix, cb }
const maps = new Map();                   // file -> { map, loose, json }
const wakes = [];
let since = 0, wake = null, tickUrl = null, cfg = null;
export let tickSecret = null;

export function configure(c) { cfg = c; }
const headers = extra => ({ apikey: cfg.key, ...(cfg.key.startsWith('sb_') ? {} : { Authorization: 'Bearer ' + cfg.key }), ...extra });

async function rpc(name, args) {
  for (let i = 0; ; i++) {
    let r, text;
    try {
      r = await realFetch(`${cfg.url}/rest/v1/rpc/${name}`, { method: 'POST', headers: headers({ 'Content-Type': 'application/json' }), body: JSON.stringify(args) });
      text = await r.text();
    } catch (e) { if (i < 2 && name !== 'opengym_commit') { await sleep(150 * (i + 1)); continue; } throw e; }
    if (r.ok) return JSON.parse(text);
    if (r.status >= 500 && i < 2 && name !== 'opengym_commit') { await sleep(150 * (i + 1)); continue; }
    throw new Error(`${name}: HTTP ${r.status} ${text.slice(0, 200)}`);
  }
}
export const lease = seconds => rpc('opengym_lease', { p_seconds: seconds });
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- Storage ---------- */
const objectUrl = key => `${cfg.url}/storage/v1/object/${cfg.bucket}/${key}`;
async function putObject(path, data) {
  const key = `${path.replace(/\.[a-z0-9]+$/, '')}-${crypto.randomUUID().slice(0, 8)}`;
  const r = await realFetch(objectUrl(key), { method: 'POST', headers: headers({ 'Content-Type': 'application/octet-stream' }), body: data });
  if (!r.ok) throw new Error(`storage upload: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  await r.body?.cancel();
  return key;
}
export async function getObject(key) {
  const r = await realFetch(objectUrl(key), { headers: headers() });
  if (!r.ok) { await r.body?.cancel(); throw new Error('storage read: HTTP ' + r.status); }
  return r;
}
async function removeObjects(keys) {
  if (!keys.length) return;
  try {
    const r = await realFetch(`${cfg.url}/storage/v1/object/${cfg.bucket}`, { method: 'DELETE', headers: headers({ 'Content-Type': 'application/json' }), body: JSON.stringify({ prefixes: keys }) });
    if (!r.ok) console.error('storage delete', r.status, (await r.text()).slice(0, 200)); else await r.body?.cancel();
  } catch (e) { console.error('storage delete', e.message); }
}

/* ---------- keeping the copy ---------- */
function fireReloads(paths) {
  for (const { prefix, cb } of reloads) if (paths.some(p => p === prefix || (/[/-]$/.test(prefix) && p.startsWith(prefix)))) cb();
  for (const p of paths) if (maps.has(p)) fillMap(p);
}
function fillMap(p) {
  const m = maps.get(p), json = files.get(p)?.data || '[]';
  m.json = json; m.map.clear();
  for (const [k, v] of JSON.parse(json)) m.map.set(k, v);
}
export async function pull(need = []) {
  const have = [];
  for (const [p, n] of files) if (n.lazy && n.data != null && !n.obj && n.ver) have.push(p.slice(ROOT.length));
  const rel = need.map(p => p.slice(ROOT.length));
  const r = await rpc('opengym_pull', { p_since: since, p_need: rel, p_have: have });
  tickSecret = r.tick; tickUrl = r.url; wake = r.wake == null ? null : Number(r.wake);
  const changed = [];
  if (since === 0) {                       // everything there is came back: the rest is gone
    const live = new Set(r.files.map(f => ROOT + f.p));
    for (const [p, n] of files) if (n.ver && !live.has(p)) { files.delete(p); changed.push(p); }
  }
  for (const f of r.files) {
    const p = ROOT + f.p, cur = files.get(p);
    if (f.d) { if (cur) { files.delete(p); changed.push(p); } continue; }
    if (cur && cur.ver === f.v) { if (cur.data == null && f.b != null) cur.data = f.b; continue; }
    files.set(p, { data: f.b, size: Number(f.s), mtimeMs: Number(f.m), ver: f.v, obj: f.o, lazy: f.l, used: Date.now() });
    changed.push(p);
  }
  since = r.v;
  for (const p of need) {
    const n = files.get(p);
    if (n?.obj && n.data == null) n.data = Buffer.from(await (await getObject(n.obj)).arrayBuffer());
  }
  if (changed.length) fireReloads(changed);
}
function rollback(missed = []) {
  // What was asked for and not here counts as changed: a cache may have noted it as missing.
  const touched = [ROOT + 'db.json', ...missed];
  for (const [p, n] of base) { if (n) files.set(p, n); else files.delete(p); touched.push(p); }
  base.clear();
  for (const p of maps.keys()) if (!touched.includes(p)) touched.push(p);
  fireReloads(touched);
}
const nextWake = () => { const t = Math.min(Infinity, ...wakes.map(f => f())); return Number.isFinite(t) ? Math.round(t) : null; };

/** Sends what changed. false: somebody else was first, and nothing was written. */
async function commit() {
  for (const [p, m] of maps) {
    const json = JSON.stringify([...m.map]);
    if (json !== m.json) { if (!base.has(p)) base.set(p, files.get(p)); files.set(p, { data: json, size: Buffer.byteLength(json), mtimeMs: Date.now(), ver: 0, obj: null }); m.json = json; }
  }
  const changes = [], sent = [], uploaded = [], stale = [];
  try {
    for (const [p, was] of base) {
      const n = files.get(p), rel = p.slice(ROOT.length);
      if (!p.startsWith(ROOT) || n === was || (!n && !was)) continue;
      const loose = maps.get(p)?.loose;
      if (!n) { changes.push({ p: rel, v: was.ver, d: true }); if (was.obj) stale.push(was.obj); continue; }
      if (was?.data != null && !was.obj && was.size === n.size && String(was.data) === String(n.data)) { files.set(p, was); continue; }
      const c = { p: rel, v: was?.ver || 0, s: n.size, l: LAZY.test(rel) };
      if (loose) c.x = true;
      if (BINARY.test(rel)) { n.obj = c.o = await putObject(rel, Buffer.from(n.data)); uploaded.push(n.obj); if (was?.obj) stale.push(was.obj); }
      else if (n.tail != null && n.base === was) { c.a = true; c.b = n.tail; }
      else c.b = typeof n.data === 'string' ? n.data : n.data.toString('utf8');
      changes.push(c); sent.push([n, c]);
    }
    const w = nextWake();
    if (!changes.length && w === wake && tickUrl === cfg.tickUrl) { base.clear(); return true; }
    const r = await rpc('opengym_commit', { p_since: since, p_changes: changes, p_wake: w, p_url: cfg.tickUrl });
    if (!r.ok) { cfg.background(removeObjects(uploaded)); return false; }
    for (const [n, c] of sent) {
      n.ver = r.v; n.mtimeMs = Number(r.m); n.lazy = c.l; n.base = n.tail = undefined;
      if (n.obj) n.data = null;
    }
    if (r.prev === since) since = r.v;
    wake = w;
    base.clear();
    if (stale.length) cfg.background(removeObjects(stale));
    return true;
  } catch (e) { cfg.background(removeObjects(uploaded)); throw e; }
}
/** Lets go of the bodies nobody read lately, so an isolate does not grow with the instance. */
function trim() {
  if (cfg.busy()) return;                  // work in the background may still read them
  const held = [...files.values()].filter(n => n.lazy && n.data != null && n.ver).sort((a, b) => a.used - b.used);
  let sum = held.reduce((s, n) => s + n.size, 0);
  for (const n of held) { if (sum <= LAZY_KEEP) break; sum -= n.size; n.data = null; }
}

/* ---------- transactions ---------- */
let tail = Promise.resolve();
function lock() {
  let free;
  const mine = new Promise(r => { free = r; }), before = tail;
  tail = before.then(() => mine);
  return before.then(() => free);
}
setMissHandler(p => { const c = als.getStore(); if (c) c.misses.add(p); else console.error('read of a file that is not loaded, outside a transaction:', p); });

export async function transact(fn, { need = [], limitMs = 0 } = {}) {
  const inside = als.getStore();
  if (inside) return fn();                 // part of the transaction it was called from
  const free = await lock();
  let afters = [];
  try {
    const wanted = new Set(need), tape = new Map();
    for (let tries = 0, loads = 0; ;) {
      await pull([...wanted].filter(p => files.get(p)?.data == null));
      const ctx = { misses: new Set(), afters: [], tape, played: new Map() };
      let out, err, late = false, timer;
      try {
        const work = als.run(ctx, async () => fn());
        out = await (limitMs ? Promise.race([work, new Promise((_, no) => { timer = setTimeout(() => { late = true; no(new Error('timed out')); }, limitMs); })]) : work);
      } catch (e) { err = e; } finally { clearTimeout(timer); }
      if (late) { rollback(); throw err; }
      if (ctx.misses.size) {
        rollback([...ctx.misses]);
        for (const p of ctx.misses) wanted.add(p);
        if (++loads > 25) throw new Error('could not load ' + [...ctx.misses].slice(0, 3).join(', '));
        continue;
      }
      let ok;
      try { ok = await commit(); } catch (e) { rollback(); since = 0; throw e; }
      if (!ok) {
        rollback();
        if (++tries >= TRIES) throw Object.assign(new Error('too much is being saved at once'), { code: 'CONFLICT' });
        await sleep(Math.random() * 40 * tries);
        continue;
      }
      afters = ctx.afters;
      trim();
      if (err) throw err;
      return out;
    }
  } finally {
    free();
    for (const f of afters) cfg.background(als.exit(async () => f()).catch(e => console.error('background work', e)));
    cfg.wakeAt(wake);
  }
}

/* An outside call made inside a transaction is made once: a replay gets the first run's answer. */
globalThis.fetch = async (input, init) => {
  const c = als.getStore();
  if (!c) return realFetch(input, init);
  const k = `${init?.method || input?.method || 'GET'} ${input?.url || input}`;
  const i = c.played.get(k) || 0;
  c.played.set(k, i + 1);
  const list = c.tape.get(k) || [];
  c.tape.set(k, list);
  if (!list[i]) {
    const r = await realFetch(input, init);
    list[i] = { status: r.status, statusText: r.statusText, headers: [...r.headers], url: r.url, body: new Uint8Array(await r.arrayBuffer()) };
  }
  const t = list[i];
  const r = new Response([101, 204, 205, 304].includes(t.status) ? null : t.body.slice(), { status: t.status, statusText: t.statusText, headers: t.headers });
  Object.defineProperty(r, 'url', { value: t.url });
  return r;
};

/* ---------- api/host.js ---------- */
export const jobs = [];
export const host = {
  edge: true,
  every(ms, fn) { jobs.push({ ms, fn }); return null; },
  map(name, { loose = false } = {}) {
    const p = `${ROOT}mem/${name.replace(/[^\w-]/g, '_')}.json`;
    const map = new Map();
    maps.set(p, { map, loose, json: '[]' });
    if (files.get(p)?.data) fillMap(p);
    return map;
  },
  after(fn) { const c = als.getStore(); if (c) { c.afters.push(fn); return; } return cfg.background(Promise.resolve().then(fn).catch(e => console.error('background work', e))); },
  tx: fn => transact(fn),
  onReload(prefix, cb) { reloads.push({ prefix, cb }); },
  wakeAt(fn) { wakes.push(fn); },
  timer: null,
};
