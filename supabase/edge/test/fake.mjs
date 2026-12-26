/* A stand-in for a Supabase project: the RPCs of the migration on a real Postgres, an object store
 * in memory, and the clock. PG_URL names a Postgres whose user may create databases; every project
 * gets a new, empty one of its own. */
import http from 'node:http';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const at = p => fileURLToPath(new URL(p, import.meta.url));
const role = name => `do $$ begin create role ${name}; exception when duplicate_object then null; end $$;`;

export async function project({ port = 5501 } = {}) {
  const admin = new pg.Client({ connectionString: process.env.PG_URL });
  await admin.connect();
  const name = `opengym_test_${Date.now()}_${port}`;
  await admin.query(`create database ${name}`);
  await admin.end();
  const url = new URL(process.env.PG_URL);
  url.pathname = '/' + name;
  const pool = new pg.Pool({ connectionString: url.href, max: 10 });
  await pool.query(`${role('anon')} ${role('authenticated')} ${role('service_role')}
    create schema cron; create table cron.job (jobid bigint, jobname text); create table cron.job_run_details (jobid bigint, end_time timestamptz);
    create function cron.schedule(text, text, text) returns bigint language sql as 'select 1::bigint';
    create schema net; create table net.q (id serial, url text, headers jsonb);
    create function net.http_post(url text, body jsonb, headers jsonb, timeout_milliseconds int) returns bigint language sql as 'insert into net.q(url, headers) values ($1, $3) returning id::bigint';
    create schema storage; create table storage.buckets (id text primary key, name text, public boolean);`);
  const dir = at('../../migrations/');
  for (const f of fs.readdirSync(dir).sort()) await pool.query(fs.readFileSync(dir + f, 'utf8').replace(/create extension[^;]*;/g, ''));
  const objects = new Map(), calls = { rpc: 0, bytes: 0 };

  const server = http.createServer(async (req, res) => {
    const parts = [];
    for await (const c of req) parts.push(c);
    const body = Buffer.concat(parts), path = new URL(req.url, 'http://x').pathname;
    const send = (s, v) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(typeof v === 'string' ? v : JSON.stringify(v)); };
    // The bundle comes from an address, not a file: that is how a Supabase loader imports it.
    if (path === '/bundle/index.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return fs.createReadStream(at('../../functions/opengym/index.js')).pipe(res); }
    if (req.headers.apikey !== 'service') return send(401, { message: 'no key' });
    const rpc = /^\/rest\/v1\/rpc\/(opengym_\w+)$/.exec(path);
    if (rpc) {
      const a = JSON.parse(body), keys = Object.keys(a);
      const c = await pool.connect();
      try {
        await c.query('begin');
        await c.query('set local role service_role');
        const r = await c.query({
          text: `select public.${rpc[1]}(${keys.map((k, i) => `${k} => $${i + 1}`)})::text v`,
          values: keys.map(k => (k === 'p_changes' ? JSON.stringify(a[k]) : a[k])),
        });
        await c.query('commit');
        calls.rpc++; calls.bytes += r.rows[0].v.length;
        send(200, r.rows[0].v);
      } catch (e) {
        await c.query('rollback');
        console.error(rpc[1], e.message);
        send(400, { message: e.message });
      } finally { c.release(); }
      return;
    }
    const o = /^\/storage\/v1\/object\/opengym\/?(.*)$/.exec(path);
    if (o && req.method === 'POST') { objects.set(o[1], body); return send(200, { Key: o[1] }); }
    if (o && req.method === 'GET') {
      const b = objects.get(o[1]);
      if (!b) return send(404, {});
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      return res.end(b);
    }
    if (o && req.method === 'DELETE') { for (const k of JSON.parse(body).prefixes) objects.delete(k); return send(200, []); }
    send(404, {});
  });
  await new Promise(r => server.listen(port, '127.0.0.1', r));

  const kids = [];
  /** One isolate of the function on port `p`; once it answers, its address. */
  async function isolate(p, env = {}) {
    const kid = spawn(process.env.DENO || 'deno', ['run', '-A', '--no-prompt', `http://127.0.0.1:${port}/bundle/index.js?${name}`], {
      stdio: ['ignore', env.QUIET === '0' ? 'inherit' : 'ignore', 'inherit'],
      env: {
        OPENGYM_PLAIN_ENV: '1', DENO_NO_UPDATE_CHECK: '1', PATH: process.env.PATH, HOME: process.env.HOME, OPENGYM_URL: `http://127.0.0.1:${port}`, SUPABASE_SERVICE_ROLE_KEY: 'service',
        OPENGYM_PORT: String(p), API_PUBLIC_URL: `http://127.0.0.1:${p}/functions/v1/opengym`, ...env,
      },
    });
    kids.push(kid);
    const base = `http://127.0.0.1:${p}/functions/v1/opengym`;
    for (let i = 0; i < 100; i++) {
      try { const r = await fetch(base + '/api/health'); await r.text(); if (r.ok) return base; } catch { /* not up yet */ }
      await new Promise(r => setTimeout(r, 200));
    }
    throw new Error('the function did not start');
  }
  let seen = 0;
  /** What pg_cron does every five seconds. `minute` pretends the last full tick is long ago. */
  async function clock({ minute = false } = {}) {
    if (minute) await pool.query("update opengym.meta set last_tick = now() - interval '2 minutes'");
    await pool.query('select opengym.tick()');
    const { rows } = await pool.query('select * from net.q where id > $1', [seen]);
    for (const q of rows) { seen = q.id; await (await fetch(q.url, { method: 'POST', headers: q.headers, body: '{}' })).text(); }
    return rows.length;
  }
  const stop = async () => { for (const k of kids) k.kill(); server.close(); server.closeAllConnections(); await pool.end(); };
  return { pool, objects, calls, isolate, clock, stop };
}
