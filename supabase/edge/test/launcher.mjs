/* Stands in for api/server.js in upstream.mjs: starts the edge bundle over DATA_DIR and says which
 * port it got, the way the server does. The database is the directory itself (every file a row, its
 * mtime its version), because the server's tests read and write those files directly. */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import settings from '%CONFIG%';

const DATA = path.resolve(process.env.DATA_DIR);
fs.mkdirSync(DATA, { recursive: true });
const LAZY = /^(state-[^/]*\.json|watch-[^/]*\.json|uploads\/|shared\/media\/)/;
const BINARY = /^(uploads\/[^/]+|shared\/media)\/[0-9a-f]{64}\.[a-z0-9]+$/;
const rows = new Map(), objects = new Map();
let version = 0, wake = null;
const list = (d = '') => fs.readdirSync(path.join(DATA, d), { withFileTypes: true }).flatMap(e => (e.isDirectory() ? list(d + e.name + '/') : e.isFile() ? [d + e.name] : []));
function scan() {
  const seen = new Set();
  for (const p of list()) {
    if (/\.tmp$|^mem\//.test(p) && !rows.has(p)) continue;
    let st; try { st = fs.statSync(path.join(DATA, p)); } catch { continue; }
    seen.add(p);
    const sig = `${st.mtimeMs}:${st.size}:${st.ino}`, r = rows.get(p);
    if (!r || r.sig !== sig || r.d) rows.set(p, { sig, v: ++version, s: st.size, m: Math.round(st.mtimeMs) });
  }
  for (const [p, r] of rows) if (!r.d && !seen.has(p)) rows.set(p, { d: true, v: ++version });
}
const rpc = {
  opengym_pull({ p_since, p_need, p_have }) {
    scan();
    const files = [];
    for (const [p, r] of rows) {
      if (!((r.v > p_since && !(p_since === 0 && r.d)) || (p_need.includes(p) && !r.d))) continue;
      const lazy = LAZY.test(p), bin = BINARY.test(p);
      files.push({ p, v: r.v, s: r.s, l: lazy, o: bin && !r.d ? 'disk/' + p : null, d: !!r.d, m: r.m,
        b: r.d || bin || (lazy && !p_need.includes(p) && !p_have.includes(p)) ? null : fs.readFileSync(path.join(DATA, p), 'utf8') });
    }
    return { v: version, tick: 'tick', url: null, wake, files };
  },
  opengym_commit({ p_since, p_changes, p_wake }) {
    scan();
    const bad = p_changes.filter(c => { const r = rows.get(c.p); return !c.x && (r && !r.d ? r.v : 0) !== c.v; });
    if (bad.length) return { ok: false, conflict: bad.map(c => c.p) };
    const prev = version;
    if (p_changes.length) version++;
    for (const c of p_changes) {
      const f = path.join(DATA, c.p);
      if (c.d) { fs.rmSync(f, { force: true }); rows.set(c.p, { d: true, v: version }); continue; }
      fs.mkdirSync(path.dirname(f), { recursive: true });
      if (c.a) fs.appendFileSync(f, c.b); else { fs.writeFileSync(f + '.tmp', c.o ? objects.get(c.o) : c.b, { mode: 0o600 }); fs.renameSync(f + '.tmp', f); }
      const st = fs.statSync(f);
      rows.set(c.p, { sig: `${st.mtimeMs}:${st.size}:${st.ino}`, v: version, s: st.size, m: Math.round(st.mtimeMs) });
    }
    wake = p_wake;
    return { ok: true, v: version, prev, m: Date.now() };
  },
  opengym_lease: () => true,
};
const fake = http.createServer(async (req, res) => {
  const parts = []; for await (const c of req) parts.push(c);
  const body = Buffer.concat(parts), p = new URL(req.url, 'http://x').pathname;
  const send = (s, v) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)); };
  try {
    if (p.startsWith('/rest/v1/rpc/')) return send(200, rpc[p.slice(13)](JSON.parse(body)));
    const key = p.replace('/storage/v1/object/opengym/', '');
    if (req.method === 'POST') { objects.set(key, body); return send(200, {}); }
    if (req.method === 'GET') { res.writeHead(200); return res.end(key.startsWith('disk/') ? fs.readFileSync(path.join(DATA, key.slice(5))) : objects.get(key) || fs.readFileSync(path.join(DATA, key.replace(/-\w+$/, '')))); }
    return send(200, []);
  } catch (e) { send(e.code === 'ENOENT' ? 404 : 400, { message: e.message }); }
});
fake.listen(0, '127.0.0.1', () => {
  const blank = Object.fromEntries(Object.keys(settings).map(k => [k, '']));
  // pdeathsig: a test that kills this process outright takes the function with it.
  const kid = spawn('setpriv', ['--pdeathsig', 'KILL', process.env.DENO, 'run', '-A', '--no-prompt', '%BUNDLE%'], {
    stdio: ['ignore', 'inherit', 'pipe'],
    env: { ...blank, OPENGYM_PLAIN_ENV: '1', API_PUBLIC_URL: '', TRUST_PROXY: '', ORIGIN: 'http://localhost:8080', RP_ID: 'localhost', ...process.env, NO_COLOR: '1', DENO_NO_UPDATE_CHECK: '1', HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '',
      OPENGYM_URL: `http://127.0.0.1:${fake.address().port}`, SUPABASE_SERVICE_ROLE_KEY: 'service', OPENGYM_PORT: '0' },
  });
  let port = 0, out = '';
  kid.stderr.on('data', async d => {      // where Deno says that it listens
    if (port) return process.stderr.write(d);
    out += d;
    const m = /Listening on http:\/\/[^:]+:(\d+)\//.exec(out);
    if (!m) return;
    port = +m[1];
    const r = await fetch(`http://127.0.0.1:${port}/api/health`); await r.text();
    if (!r.ok && r.status !== 503) { console.error('boot', r.status); process.exit(1); }
    console.log(`gym-api on :${port}`);
    const tick = async () => { try { await (await fetch(`http://127.0.0.1:${port}/__tick`, { method: 'POST', headers: { 'X-OpenGym-Tick': 'tick' } })).text(); } catch { /* stopping */ } setTimeout(tick, 100); };
    tick();
  });
  kid.on('exit', c => process.exit(c ?? 1));
  const end = () => { kid.kill(); process.exit(0); };
  process.on('SIGTERM', end); process.on('SIGINT', end);
});
