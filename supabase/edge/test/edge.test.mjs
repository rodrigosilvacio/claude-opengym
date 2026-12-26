/* The function on the real SQL, two isolates at a time.  PG_URL=postgres://… DENO=/path/to/deno npm test
 * What the server does with a request is covered by its own tests (upstream.mjs); here is what only
 * this port has: shared state, conflicts, the session header, the clock, Storage, background work. */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { project } from './fake.mjs';
import { startMockOidc } from '../../../api/test/mock-oidc.mjs';

const ORIGIN = 'https://rodrigosilvacio.github.io';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let P, A, B, rx, llm, push, idp;
const got = [], asked = [];

before(async () => {
  const take = async (q, s) => { const c = []; for await (const d of q) c.push(d); got.push({ url: q.url, headers: q.headers, body: Buffer.concat(c), at: Date.now() }); s.writeHead(q.url.includes('gone') ? 410 : 201); s.end(); };
  rx = http.createServer(take);
  // A push service speaks https: a certificate of its own, which the function is told to trust.
  const dir = fs.mkdtempSync(os.tmpdir() + '/opengym-cert-');
const ssl = (...a) => execFileSync('openssl', a, { stdio: 'ignore', cwd: dir }), ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
  fs.writeFileSync(dir + '/ext', 'subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n');
  ssl('req', '-x509', ...ec, '-days', '2', '-subj', '/CN=test ca', '-keyout', 'ck', '-out', 'ca');
  ssl('req', ...ec, '-subj', '/CN=127.0.0.1', '-keyout', 'k', '-out', 'r');
  ssl('x509', '-req', '-in', 'r', '-CA', 'ca', '-CAkey', 'ck', '-CAcreateserial', '-days', '2', '-extfile', 'ext', '-out', 'c');
  push = https.createServer({ key: fs.readFileSync(dir + '/k'), cert: fs.readFileSync(dir + '/c') }, take);
  llm = http.createServer(async (q, s) => {
    const c = []; for await (const d of q) c.push(d);
    const body = c.length ? JSON.parse(Buffer.concat(c)) : null;
    asked.push({ url: q.url, headers: q.headers, body });
    const text = JSON.stringify({ coach_contract: 1, nochange: true, reading: 'Continue assim.' });
    await sleep(300);
    if (q.method === 'GET') { s.writeHead(200, { 'content-type': 'application/json' }); return s.end(JSON.stringify({ data: [{ id: 'gpt-test' }] })); }
    if (body?.stream) { s.writeHead(200, { 'content-type': 'text/event-stream' }); s.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`); s.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`); return s.end('data: [DONE]\n\n'); }
    s.writeHead(200, { 'content-type': 'application/json' }); s.end(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: 'stop' }] }));
  });
  await Promise.all([rx, llm, push].map(s => new Promise(r => s.listen(0, '127.0.0.1', r))));
  P = await project();
  idp = await startMockOidc();
  const env = { OIDC_ISSUER: idp.issuer, OIDC_CLIENT_ID: idp.clientId, OIDC_CLIENT_SECRET: idp.clientSecret, OIDC_LABEL: 'Empresa', STRAVA_CLIENT_ID: '77', STRAVA_CLIENT_SECRET: 'x', INTEGRATIONS: 'webhook,strava', INTEGRATIONS_ALLOW_LAN: '1', ALLOWED_PRIVATE_IPS: '127.0.0.1', DENO_CERT: dir + '/ca' };
  [A, B] = await Promise.all([P.isolate(8111, env), P.isolate(8112, { ...env, API_PUBLIC_URL: 'http://127.0.0.1:8111/functions/v1/opengym' })]);
});
after(async () => { rx?.close(); llm?.close(); push?.close(); await idp?.close(); await P?.stop(); });

/** The app in one browser: keeps its session the way frontend/src/lib/api.js does. */
const app = (session = '') => {
  const me = {
    session,
    async call(base, method, path, body, headers = {}) {
      const r = await fetch(base + path, { method, headers: { Origin: ORIGIN, 'Sec-Fetch-Site': 'cross-site', 'X-OpenGym-Session': me.session, ...(body && !headers['Content-Type'] ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body && !(body instanceof Uint8Array) ? JSON.stringify(body) : body });
      const s = r.headers.get('x-opengym-session');
      if (s != null) me.session = s;
      const buf = Buffer.from(await r.arrayBuffer());
      let json; try { json = JSON.parse(buf); } catch { /* bytes */ }
      return { status: r.status, body: json, bytes: buf, headers: r.headers };
    },
  };
  return me;
};
const ana = app();

test('two isolates started together agree on one secret and one VAPID key', async () => {
  const { rows } = await P.pool.query("select path, version from opengym.files where path in ('secret', 'vapid.json')");
  assert.equal(rows.length, 2);
  const keys = await Promise.all([A, B].map(async b => (await ana.call(b, 'GET', '/api/push/public-key')).body));
  assert.deepEqual(keys[0], keys[1]);
});

test('a profile made in one isolate is signed in in the other, through the session header', async () => {
  const r = await ana.call(A, 'POST', '/api/register/password', { name: 'Ana', password: 'uma senha bem comprida' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(ana.session, 'the session came back as a header');
  assert.equal(r.headers.get('set-cookie'), null, 'and not as a third-party cookie');
  assert.match(r.headers.get('access-control-expose-headers'), /X-OpenGym-Session/);
  const me = await ana.call(B, 'GET', '/api/me');
  assert.equal(me.status, 200);
  assert.equal(JSON.stringify(me.body).includes('Ana'), true);
  const cfg = await ana.call(B, 'GET', '/api/config');
  assert.equal(cfg.body.default_lang, 'pt-BR');
});

test('the header works for the app alone: another site is refused, whatever it sends', async () => {
  const r = await fetch(A + '/api/logout/all', { method: 'POST', headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site', 'X-OpenGym-Session': ana.session, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 403);
  const pre = await fetch(A + '/api/data', { method: 'OPTIONS', headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'x-opengym-session' } });
  assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);
  assert.match(pre.headers.get('access-control-allow-headers'), /X-OpenGym-Session/);
  const other = await fetch(A + '/api/data', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'PUT' } });
  assert.doesNotMatch(other.headers.get('access-control-allow-headers'), /X-OpenGym-Session/i);
});

test('sync: a write in one isolate is read in the other, and an old revision is a 409', async () => {
  const w = await ana.call(A, 'PUT', '/api/data', { state: { unit: 'kg', workouts: [], routines: [], _rev: 0 }, baseRev: 0 });
  assert.equal(w.status, 200, JSON.stringify(w.body));
  const r = await ana.call(B, 'GET', '/api/data');
  assert.equal(r.body.state.unit, 'kg');
  assert.equal(r.body.state._rev, 1);
  const w2 = await ana.call(B, 'PUT', '/api/data', { state: { ...r.body.state, unit: 'lb' }, baseRev: 1 });
  assert.equal(w2.status, 200);
  const old = await ana.call(A, 'PUT', '/api/data', { state: { ...r.body.state, unit: 'kg' }, baseRev: 1 });
  assert.equal(old.status, 409, JSON.stringify(old.body));
});

test('forty changes at once in two isolates: none is lost', async () => {
  const rs = await Promise.all(Array.from({ length: 40 }, (_, i) => ana.call(i % 2 ? A : B, 'POST', '/api/admin/invites/new', { note: 'n' + i })));
  assert.deepEqual([...new Set(rs.map(r => r.status))], [200], JSON.stringify(rs.find(r => r.status !== 200)?.body));
  const list = (await ana.call(A, 'GET', '/api/admin/invites')).body.invites;
  assert.equal(new Set(list.map(i => i.note)).size, 40);
  const log = (await ana.call(B, 'GET', '/api/admin/audit?limit=200')).body;
  const ids = (log.events || log.rows || log.entries).filter(e => e.ev === 'admin.invite.create').map(e => e.id);
  assert.equal(ids.length, 40);
  assert.equal(new Set(ids).size, 40, 'every line of the activity log has its own id');
});

test('a photo goes to Storage, comes back whole from the other isolate, and leaves when removed', async () => {
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(300000)]), sha = crypto.createHash('sha256').update(jpg).digest('hex');
  const up = await ana.call(A, 'PUT', '/api/media/' + sha, jpg, { 'Content-Type': 'image/jpeg' });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.equal(P.objects.size, 1);
  const { rows } = await P.pool.query('select body, size from opengym.files where path like $1', ['uploads/%jpg']);
  assert.equal(rows[0].body, null); assert.equal(Number(rows[0].size), jpg.length);
  const down = await ana.call(B, 'GET', '/api/media/' + sha);
  assert.equal(down.status, 200); assert.ok(down.bytes.equals(jpg)); assert.equal(down.headers.get('content-type'), 'image/jpeg');
  const bo = app(); await bo.call(A, 'POST', '/api/register/password', { name: 'Bo', password: 'outra senha comprida' });
  assert.equal((await bo.call(B, 'GET', '/api/media/' + sha)).status, 404, 'nobody else gets it');
  const sw = await ana.call(B, 'POST', '/api/media/sweep', {});
  assert.equal(sw.body.removed, 1, JSON.stringify(sw.body));
  await sleep(200);
  assert.equal(P.objects.size, 0);
  assert.equal((await ana.call(A, 'GET', '/api/media/' + sha)).status, 404);
});

test('a webhook is sent once, signed, by whichever isolate is there', async () => {
  const c = await ana.call(A, 'POST', '/api/integrations/connect', { provider: 'webhook', url: `http://127.0.0.1:${rx.address().port}/hook`, label: 'n8n', events: ['workout.finished'] });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  const cur = (await ana.call(B, 'GET', '/api/data')).body.state, now = Date.now() + 1000;
  const w = { id: 'w1', d: new Date(now).toISOString().slice(0, 10), name: 'Pernas', start: now - 3e6, end: now, prs: [], entries: [{ id: '0001', sets: [{ w: 20, r: 10, done: true }] }] };
  assert.equal((await ana.call(B, 'PUT', '/api/data', { state: { ...cur, workouts: [w] }, baseRev: cur._rev })).status, 200);
  // Both isolates come for it at once, over and over.
  for (let i = 0; i < 15; i++) { P.clock({ minute: true }); await sleep(60); }
  for (let i = 0; i < 60 && !got.length; i++) await sleep(100);
  await sleep(500); await P.clock({ minute: true }); await sleep(300);
  assert.equal(got.length, 1, 'once');
  assert.equal(got[0].headers['x-opengym-event'], 'workout.finished');
  assert.ok(got[0].headers['x-opengym-signature']);
});

test('a rest timer rings on the second, encrypted, on the device that asked, once', async () => {
  got.length = 0;
  const ec = crypto.createECDH('prime256v1'); ec.generateKeys();
  const sub = { endpoint: `https://127.0.0.1:${push.address().port}/push`, keys: { p256dh: ec.getPublicKey('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
  const bad = await ana.call(A, 'POST', '/api/push/subscribe', { subscription: { ...sub, endpoint: 'https://10.0.0.8/x' }, deviceId: 'dev-1' });
  assert.equal(bad.status, 400, 'an address of a private network is refused');
  assert.equal((await ana.call(A, 'POST', '/api/push/subscribe', { subscription: sub, deviceId: 'dev-1' })).status, 200);
  const t = Date.now();
  assert.equal((await ana.call(B, 'POST', '/api/push/rest-timer', { seconds: 2, deviceId: 'dev-1', next: 'Supino' })).status, 200);
  for (let i = 0; i < 60 && !got.length; i++) await sleep(100);
  assert.equal(got.length, 1);
  assert.ok(Math.abs(got[0].at - t - 2000) < 700, `after ${got[0].at - t} ms`);
  assert.equal(got[0].headers['content-encoding'], 'aes128gcm');
  assert.match(got[0].headers.authorization, /^vapid t=/);
  await P.clock({ minute: true }); await sleep(300);
  assert.equal(got.length, 1, 'the clock does not send it again');
  // One that is cancelled stays silent, and the clock finds nothing to wake for.
  await ana.call(A, 'POST', '/api/push/rest-timer', { seconds: 1, deviceId: 'dev-1' });
  await ana.call(B, 'POST', '/api/push/rest-timer/cancel', { deviceId: 'dev-1' });
  await sleep(1500);
  assert.equal(got.length, 1);
  // A subscription its service says is gone is forgotten.
  assert.equal((await ana.call(A, 'POST', '/api/push/subscribe', { subscription: { ...sub, endpoint: sub.endpoint + '/gone' }, deviceId: 'dev-1' })).status, 200);
  const subs = async () => JSON.parse((await P.pool.query("select body from opengym.files where path = 'db.json'")).rows[0].body).subs.map(x => x.endpoint);
  assert.ok((await subs()).some(e => e.endsWith('/gone')));
  await ana.call(B, 'POST', '/api/push/test', {});
  for (let i = 0; i < 30 && (await subs()).some(e => e.endsWith('/gone')); i++) await sleep(100);
  assert.ok(!(await subs()).some(e => e.endsWith('/gone')));
});

test('the clock is not for strangers, and works through the database alone', async () => {
  assert.equal((await fetch(A + '/__tick', { method: 'POST' })).status, 404);
  assert.equal((await fetch(A + '/__tick', { method: 'POST', headers: { 'X-OpenGym-Tick': 'x' } })).status, 404);
  assert.equal(await P.clock({ minute: true }), 1);
  assert.equal(await P.clock(), 0, 'nothing owed: the function is left alone');
  await P.pool.query("update opengym.meta set wake_at = now() - interval '1 second'");
  assert.equal(await P.clock(), 1);
});

test('only secrets with the prefix are ours: the project may hold other apps\' keys', async () => {
  const C = await P.isolate(8113, { OPENGYM_PLAIN_ENV: '', OPENGYM_API_PUBLIC_URL: A, OPENGYM_DEFAULT_LANG: 'de', ORIGIN: 'https://evil.example', PASSWORD_LOGIN: '0', OPENAI_API_KEY: 'sk-of-another-app' });
  const r = await fetch(C + '/api/config', { headers: { Origin: ORIGIN, 'X-OpenGym-Session': '' } });
  const cfg = await r.json();
  assert.equal(cfg.default_lang, 'de');
  assert.ok(cfg.password_login ?? cfg.password, JSON.stringify(cfg));
  assert.equal((await fetch(C + '/api/data', { method: 'OPTIONS', headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'PUT' } })).headers.get('access-control-allow-origin'), ORIGIN);
});

test('the nightly sweep leaves other jobs of the project alone', async () => {
  await P.pool.query("insert into cron.job values (1, 'opengym-tick'), (2, 'other'); insert into cron.job_run_details values (1, now() - interval '3 days'), (2, now() - interval '3 days'), (1, now())");
  await P.pool.query('select opengym.housekeeping()');
  assert.deepEqual((await P.pool.query('select jobid::int from cron.job_run_details order by 1')).rows.map(r => r.jobid), [1, 2]);
});

test('every UPDATE and DELETE has a WHERE: Supabase refuses one without', async () => {
  const { rows } = await P.pool.query("select proname, prosrc from pg_proc p join pg_namespace n on n.oid = p.pronamespace where nspname = 'opengym' or proname like 'opengym%'");
  assert.ok(rows.length >= 5);
  for (const f of rows) for (const st of f.prosrc.replace(/--.*/g, '').split(';')) if (/^\s*(update|delete)\b/i.test(st)) assert.match(st.replace(/\([^()]*\)/g, ''), /\bwhere\b/i, f.proname + ': ' + st);
});

test('nobody but the service role reaches the data', async () => {
  for (const who of ['anon', 'authenticated']) {
    const c = await P.pool.connect();
    try {
      await c.query('set role ' + who);
      for (const q of ['select * from opengym.files', 'select public.opengym_pull(0)', "select public.opengym_commit(0, '[]')", 'select public.opengym_lease(1)', 'select opengym.tick()']) await assert.rejects(c.query(q), /permission denied/, `${who}: ${q}`);
    } finally { await c.query('reset role'); c.release(); }
  }
});

test('an API token and the MCP server read what the app wrote, and write through it', async () => {
  const made = await ana.call(A, 'POST', '/api/tokens', { name: 'Assistente', scopes: { workouts: 'view', plans: 'apply', bodyweight: 'view' }, days: 30 });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const rpc = async (base, method, params) => {
    const r = await fetch(base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + made.body.token }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return { status: r.status, body: await r.json() };
  };
  const init = await rpc(A, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.status, 200, JSON.stringify(init.body));
  const tools = (await rpc(B, 'tools/list', {})).body.result.tools.map(t => t.name);
  assert.ok(tools.length > 5, tools.join());
  const read = tools.find(t => /workout/.test(t) && /list|recent|get/.test(t));
  const out = await rpc(B, 'tools/call', { name: read, arguments: {} });
  assert.match(JSON.stringify(out.body), /Pernas/, read);
  const no = await fetch(A + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(no.status, 401);
  assert.match(no.headers.get('www-authenticate'), /\/functions\/v1\/opengym\/\.well-known\/oauth-protected-resource\/mcp/);
  assert.equal((await fetch(A + '/.well-known/oauth-protected-resource/mcp')).status, 200);
});

test('the Coach answers through an HTTP provider, from background work, and the other isolate shows it', async () => {
  const at = `http://127.0.0.1:${llm.address().port}`;
  const set = await ana.call(A, 'POST', '/api/admin/coach/config', { enabled: true, provider: 'compatible', baseUrl: at + '/v1', model: 'gpt-test' });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal((await ana.call(B, 'POST', '/api/admin/coach/connect', { provider: 'compatible', type: 'apikey', token: 'sk-segredo' })).status, 200);
  const { rows } = await P.pool.query("select body from opengym.files where path like 'coach%'");
  assert.ok(!JSON.stringify(rows).includes('sk-segredo'), 'the key is stored encrypted');
  const cur = (await ana.call(B, 'GET', '/api/data')).body.state;
  const state = { ...cur, coach: { consent: { agreedAt: new Date().toISOString(), version: 1 }, profile: { goal: 'muscle', daysPerWeek: 3, equipment: ['dumbbell'] } }, routines: [{ id: 'r1', name: 'A', emoji: '💪', prog: 'linear', ex: [{ id: '0001', sets: 3, reps: 10, mode: 'reps', weight: 20, prog: 'linear' }] }], week: { 1: 'r1' } };
  assert.equal((await ana.call(A, 'PUT', '/api/data', { state, baseRev: cur._rev })).status, 200);
  const job = await ana.call(A, 'POST', '/api/coach/review', { lang: 'pt-BR' });
  assert.ok(job.status < 300, JSON.stringify(job.body));
  const again = await ana.call(B, 'POST', '/api/coach/review', { lang: 'pt-BR' });
  assert.equal(again.status, 409, 'one at a time, across isolates');
  let st;
  for (let i = 0; i < 80; i++) { st = (await ana.call(B, 'GET', '/api/coach/status')).body; if (JSON.stringify(st).includes('Continue assim.')) break; await sleep(100); }
  assert.match(JSON.stringify(st), /Continue assim\./);
  assert.equal(asked.filter(a => a.url.endsWith('/chat/completions')).length, 1, 'asked once');
  assert.equal(asked.find(a => a.body).headers.authorization, 'Bearer sk-segredo');
});

/* What the browser does between leaving the app and coming back to it (frontend/src/lib/server.ts). */
async function trip(to, session, { origin = ORIGIN } = {}) {
  const verifier = crypto.randomBytes(32).toString('base64url'), jar = new Map();
  const keep = r => { for (const c of r.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split(/=(.*)/s); if (/Max-Age=0/.test(c)) jar.delete(k); else jar.set(k, v); } };
  const out = await fetch(A + '/__go', { method: 'POST', redirect: 'manual', headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ to, session, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') }) });
  keep(out);
  return { out, jar, verifier, back: async () => {
    const auth = await fetch(out.headers.get('location'), { redirect: 'manual' });
    const cb = await fetch(B + '/api/oidc/callback' + new URL(auth.headers.get('location')).search, { redirect: 'manual', headers: { Cookie: [...jar].map(([k, v]) => k + '=' + v).join('; ') } });
    keep(cb);
    const loc = new URL(cb.headers.get('location'));
    const redeem = v => fetch(A + '/__redeem', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify({ code: loc.searchParams.get('hop'), verifier: v }) });
    return { loc, redeem, cb };
  } };
}
test('signing in with an identity provider comes back to the app with a session, for that tab alone', async () => {
  const t1 = await trip('/api/oidc/start', '');
  assert.equal(t1.out.status, 302, await t1.out.text());
  const b1 = await t1.back();
  assert.equal(b1.loc.origin + b1.loc.pathname, ORIGIN + '/claude-opengym/');
  assert.equal(b1.loc.searchParams.get('oidc'), 'signed-in', b1.loc.href);
  assert.equal(t1.jar.size, 0, 'nothing stays behind at this address: ' + [...t1.jar.keys()]);
  assert.equal((await b1.redeem('x'.repeat(43))).status, 400, 'another tab gets nothing');
  assert.equal((await b1.redeem(t1.verifier)).status, 400, 'and a try uses the code up');
  const t2 = await trip('/api/oidc/start', ''), b2 = await t2.back(), r = await b2.redeem(t2.verifier);
  assert.equal(r.status, 200);
  const me = app(r.headers.get('x-opengym-session'));
  assert.equal((await me.call(B, 'GET', '/api/me')).status, 200);
  assert.equal((await b2.redeem(t2.verifier)).status, 400, 'once');
});
test('linking the provider to a profile keeps the profile, and another site cannot start it', async () => {
  idp.next = { ...idp.next, sub: 'user-ana', email: 'x@example.com' };
  const l = await ana.call(A, 'POST', '/api/oidc/link', { current: 'uma senha bem comprida' });
  assert.equal(l.status, 200, JSON.stringify(l.body));
  assert.equal((await trip(l.body.url, ana.session, { origin: 'https://evil.example' })).out.status, 403);
  assert.equal((await trip('/api/me', ana.session)).out.status, 400, 'only the sign-ins');
  const t = await trip(l.body.url, ana.session), b = await t.back();
  assert.equal(b.loc.searchParams.get('oidc'), 'linked', b.loc.href);
  assert.match(b.loc.hash, /settings\/account/);
  const r = await b.redeem(t.verifier);
  assert.equal(r.status, 200);
  ana.session = r.headers.get('x-opengym-session');
  assert.match(JSON.stringify((await ana.call(B, 'GET', '/api/me')).body), /Ana/);
});
test('Strava is left for with the session of the app', async () => {
  const t = await trip('/api/integrations/oauth/start?provider=strava', ana.session), to = new URL(t.out.headers.get('location'));
  assert.equal(to.hostname, 'www.strava.com', to.href);
  assert.match(to.searchParams.get('redirect_uri'), /\/functions\/v1\/opengym\/api\/integrations\/oauth\/callback$/);
});

test('a calendar address names the API, not the app\'s site', async () => {
  const src = await ana.call(A, 'GET', '/api/calendar');
  if (src.status === 200) assert.doesNotMatch(JSON.stringify(src.body), /github\.io\/claude-opengym\/api/);
});

test('signing out clears the header session', async () => {
  const bo = app();
  await bo.call(A, 'POST', '/api/login/password', { name: 'Bo', password: 'outra senha comprida' });
  assert.ok(bo.session);
  assert.equal((await bo.call(B, 'POST', '/api/logout', {})).status, 200);
  assert.equal(bo.session, '');
  assert.equal((await bo.call(A, 'GET', '/api/me')).status, 401);
});
